import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { createDaemon } from "../src/server/server";
import { resolveConfig } from "../src/server/config";
import { startSharedProfile } from "../src/server/shared-profile";
import { runCli } from "../src/cli/main";
import type { HostAdapter } from "../src/hosts/host-adapter";

async function fixture() {
  const directory = await mkdtemp("/tmp/tether-agent-go-");
  const doc = async (name: string, title = name) => { const path = join(directory, `${name}.md`); await writeFile(path, `# ${title}\n`); return path; };
  const config = resolveConfig({ profile: "test", runtimeDir: join(directory, "runtime"), configDir: join(directory, "config") });
  const daemon = createDaemon({ config, startupGraceMs: 600_000, web: () => new Response("web") }); await daemon.ready;
  const host: HostAdapter = { id: "browser", detect: async () => true, capabilities: () => ({ embeddedBrowser: false, fileNavigatorHook: false, revealFile: false }), openView: async () => {}, openExternal: async () => {} };
  const env = (session: string | null) => session === null ? {} : session.startsWith("claude:") ? { CLAUDE_CODE_SESSION_ID: session.slice(7) } : { PASEO_AGENT_ID: session, TETHER_PASEO_HOST_ID: "host" };
  const cli = async (args: string[], session: string | null = "writer") => (await runCli(args, { config, host, env: env(session) })).response as any;
  const subscriptions = () => daemon.hostTurns.subscriptions();
  return { directory, config, daemon, doc, cli, subscriptions, lease: () => daemon.hostTurns.lease("local", "host", "plugin"),
    async close() { await daemon.stop(); await rm(directory, { recursive: true, force: true }); } };
}

test("an agent's recents add registers its Go button once, named after the document", async () => {
  const f = await fixture();
  try {
    f.lease();
    const path = await f.doc("plan", "Garden plan");
    const added = await f.cli(["recents", "add", path]);
    expect(added.ok).toBe(true);
    expect(added.data.go).toMatchObject({ registered: true, changed: true, identity: { id: "paseo:writer", name: "Garden plan" } });
    expect(added.data.go.identity.icon).toBeTruthy();
    expect(added.data.go.recipientId).toBe("paseo:writer");
    expect(added.data.go.instructions).toContain('Pass agent_id "paseo:writer" on every Tether tool call.');
    expect(f.subscriptions()).toMatchObject([{ agentId: "paseo:writer", recipientId: "paseo:writer", hostId: "host" }]);
    const again = await f.cli(["recents", "add", path]);
    expect(again.data.go).toMatchObject({ registered: true, changed: false, identity: added.data.go.identity });
    expect(f.subscriptions()).toHaveLength(1);
  } finally { await f.close(); }
});

test("an existing role keeps its name and icon on newly added documents", async () => {
  const f = await fixture();
  try {
    f.lease();
    const first = await f.doc("first"), second = await f.doc("second", "Something else");
    const registered = await f.cli(["turn", "register", first, "--actor", "Builder", "--icon", "flame"]);
    expect(registered.ok).toBe(true);
    const added = await f.cli(["recents", "add", second]);
    expect(added.data.go).toMatchObject({ registered: true, identity: { name: "Builder", icon: "flame", colorSlot: registered.data.identity.colorSlot } });
    expect(f.subscriptions().map(s => s.path).sort()).toHaveLength(2);
  } finally { await f.close(); }
});

test("a human caller adds without any Go registration", async () => {
  const f = await fixture();
  try {
    f.lease();
    const added = await f.cli(["recents", "add", await f.doc("human")], null);
    expect(added.ok).toBe(true);
    expect(added.data.go).toBeUndefined();
    expect(f.subscriptions()).toHaveLength(0);
  } finally { await f.close(); }
});

test("an agent joins another agent's document alongside it, keeping both roles", async () => {
  const f = await fixture();
  try {
    f.lease();
    const path = await f.doc("shared");
    expect((await f.cli(["recents", "add", path], "owner")).data.go.registered).toBe(true);
    const owner = f.daemon.service.store.identities.find("paseo:owner");
    const other = await f.cli(["recents", "add", path], "visitor");
    expect(other.ok).toBe(true);
    expect(other.data.go).toMatchObject({ registered: true, changed: true, identity: { id: "paseo:visitor" } });
    expect(f.subscriptions().map(s => s.agentId).sort()).toEqual(["paseo:owner", "paseo:visitor"]);
    expect(f.daemon.service.store.identities.find("paseo:owner")).toEqual(owner);
  } finally { await f.close(); }
});

test("hosts that cannot deliver Go report why; terminal sessions get pull delivery", async () => {
  const f = await fixture();
  try {
    const path = await f.doc("limits");
    expect((await f.cli(["recents", "add", path])).data.go).toMatchObject({ registered: false, reason: "turn_host_unavailable" });
    expect((await runCli(["recents", "add", path], { config: f.config, env: {} })).response).not.toHaveProperty("data.go.registered");
    f.lease();
    const claude = await f.cli(["recents", "add", path], "claude:session");
    expect(claude.data.go).toMatchObject({ registered: true, delivery: { mode: "pull", wait: ["turn", "wait", expect.stringMatching(/\/limits\.md$/), "--actor", "limits"] } });
    const codex = (await runCli(["recents", "add", path], { config: f.config, env: { CODEX_THREAD_ID: "thread" } })).response as any;
    expect(codex.data.go).toMatchObject({ registered: true, delivery: { mode: "pull" } });
    expect(f.subscriptions().map(s => [s.recipientId, s.hostId]).sort()).toEqual([["claude:session", "tether:terminal"], ["codex:thread", "tether:terminal"]]);
  } finally { await f.close(); }
});

test("folio add registers on each added document", async () => {
  const f = await fixture();
  try {
    f.lease();
    const one = await f.doc("one"), two = await f.doc("two");
    const added = await f.cli(["folio", "add", one, two]);
    expect(added.ok).toBe(true);
    expect(added.data.go).toMatchObject([{ path: one, registered: true }, { path: two, registered: true }]);
    expect(f.subscriptions()).toHaveLength(2);
  } finally { await f.close(); }
});

test("folio restore registers the restoring agent; import does not", async () => {
  const f = await fixture();
  try {
    f.lease();
    const path = await f.doc("archived");
    await f.cli(["recents", "add", path], null);
    expect((await f.cli(["folio", "archive", path, "--confirm"], null)).ok).toBe(true);
    const restored = await f.cli(["folio", "restore", path]);
    expect(restored.ok).toBe(true);
    expect(restored.data.go).toMatchObject([{ registered: true, identity: { id: "paseo:writer" } }]);
    const pkg = join(f.directory, "review.tether"), target = join(f.directory, "imported");
    await mkdir(target);
    expect((await f.cli(["folio", "export", path, "--output", pkg], null)).ok).toBe(true);
    const imported = await f.cli(["folio", "import", "--package", pkg, "--directory", target], "importer");
    expect(imported.ok).toBe(true);
    expect(JSON.stringify(imported.data)).not.toContain('"go"');
    expect(f.subscriptions().map(s => s.agentId)).toEqual(["paseo:writer"]);
  } finally { await f.close(); }
});

test("an agent's open registers its Go button", async () => {
  const f = await fixture();
  const suppress = process.env.TETHER_SUPPRESS_BROWSER; process.env.TETHER_SUPPRESS_BROWSER = "1";
  try {
    f.lease();
    const opened = await f.cli(["open", await f.doc("opened")]);
    expect(opened.ok).toBe(true);
    expect(opened.data.go).toMatchObject({ registered: true, identity: { id: "paseo:writer" } });
    expect((await f.cli(["open", await f.doc("human-open")], null)).data.go).toBeUndefined();
    expect(f.subscriptions()).toHaveLength(1);
  } finally {
    if (suppress === undefined) delete process.env.TETHER_SUPPRESS_BROWSER; else process.env.TETHER_SUPPRESS_BROWSER = suppress;
    await f.close();
  }
});

test("document create gives a terminal agent pull Go, and reports a missing session with a reason code", async () => {
  const f = await fixture();
  try {
    const source = join(f.directory, "body.txt"); await writeFile(source, "# Created\n");
    const created = await f.cli(["document", "create", join(f.directory, "created.md"), "--body-file", source], "claude:session");
    expect(created.ok).toBe(true);
    expect(created.data.go).toMatchObject({ registered: true });
    expect(created.data.delivery).toMatchObject({ mode: "pull" });
    expect(created.data.recipientId).toBe("claude:session");
    expect(created.data.instructions).toContain('Pass agent_id "claude:session" on every Tether tool call.');
    const anonymous = (await runCli(["document", "create", join(f.directory, "anonymous.md"), "--body-file", source], { config: f.config, env: {} })).response as any;
    expect(anonymous.data.go).toMatchObject({ registered: false, reason: "agent_session_required" });
  } finally { await f.close(); }
});

test("a remote agent's document registration on a shared hub registers through its receiver", async () => {
  const f = await fixture();
  let shared: Awaited<ReturnType<typeof startSharedProfile>> | undefined;
  try {
    shared = await startSharedProfile(f.daemon, { origin: "https://hub.example.test", port: 0, owner: "Owner", active: true });
    const status = await shared.localControl("status", {}) as { localPort: number };
    const machineId = f.daemon.service.store.localMachineId, token = "b".repeat(43), receiverToken = "c".repeat(43);
    const enroll = (id: string, secret: string) => f.daemon.service.store.db.query("INSERT INTO shared_clients(id,name,kind,machine_id,token_hash,created_at,expires_at) VALUES(?,?,'agent',?,?,?,?)")
      .run(id, id, machineId, createHash("sha256").update(secret).digest("hex"), Date.now(), Date.now() + 60_000);
    const agentClient = crypto.randomUUID(), receiver = crypto.randomUUID();
    enroll(agentClient, token); enroll(receiver, receiverToken);
    f.daemon.hostTurns.lease(receiver, "host", "plugin");
    const call = async (operation: string, body: object) => (await fetch(`http://127.0.0.1:${status.localPort}/api/shared/${operation}`, { method: "POST", headers: { host: "hub.example.test", authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) })).json() as Promise<any>;
    const path = await f.doc("remote");
    const result = await call("document.register", { path, machineId, agentId: "paseo:remote", hostId: "host", receiver });
    expect(result.go).toMatchObject({ registered: true, identity: { id: "paseo:remote" } });
    expect(f.subscriptions()).toMatchObject([{ agentId: "paseo:remote", owner: receiver }]);
    const human = await call("document.register", { path: await f.doc("remote-human"), machineId });
    expect(human.go).toBeUndefined();
  } finally { await shared?.stop(); await f.close(); }
});

test("Codex inside Paseo registers the Paseo recipient and loses readiness on adapter disconnect", async () => {
  const f = await fixture();
  try {
    const lease = f.lease();
    const path = await f.doc("codex-paseo");
    const result = (await runCli(["recents", "add", path], { config: f.config, env: { PASEO_AGENT_ID: "codex-agent", CODEX_THREAD_ID: "provider-thread", TETHER_PASEO_HOST_ID: "host" } })).response as any;
    expect(result.data.go.delivery.mode).toBe("paseo");
    expect(result.data.go.recipientId).toBe("paseo:codex-agent");
    expect(result.data.go.instructions).toContain('Pass agent_id "paseo:codex-agent" on every Tether tool call.');
    const documentId = f.subscriptions()[0]!.documentId;
    expect(f.subscriptions()[0]).toMatchObject({ recipientId: "paseo:codex-agent", hostId: "host" });
    expect(f.daemon.hostTurns.agents(documentId)[0]?.state).toBe("ready");
    f.daemon.hostTurns.release("local", "host", lease.token);
    expect(f.daemon.hostTurns.agents(documentId)[0]).toMatchObject({ state: "unavailable", reason: expect.stringContaining("disconnected") });
    f.lease();
    expect(f.daemon.hostTurns.agents(documentId)[0]?.state).toBe("ready");
  } finally { await f.close(); }
});

test("recents add after takeover reports the current recipient, not the original role ID", async () => {
  const f = await fixture();
  try {
    f.lease();
    const first = await f.doc("first"), second = await f.doc("second");
    const original = await f.cli(["recents", "add", first], "old");
    const role = original.data.go.identity.id;
    const taken = await f.cli(["turn", "takeover", first, "--role-id", role, "--expected-recipient", "paseo:old"], "replacement");
    expect(taken.ok).toBe(true);
    const added = await f.cli(["recents", "add", second], "replacement");
    expect(added.data.go.identity.id).toBe(role);
    expect(added.data.go.recipientId).toBe("paseo:replacement");
    expect(added.data.go.instructions).toContain('Pass agent_id "paseo:replacement" on every Tether tool call.');
  } finally { await f.close(); }
});
