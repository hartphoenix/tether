import { expect, test } from "bun:test";
import { nameYourself } from "../src/shared/agent-identity";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createDaemon } from "../src/server/server";
import { resolveConfig } from "../src/server/config";
import { runCli } from "../src/cli/main";
import type { HostAdapter } from "../src/hosts/host-adapter";

async function fixture() {
  const directory = await realpath(await mkdtemp("/tmp/tether-agent-go-"));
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

/** A takeover handoff for a role, as the reader's Go menu copies it. */
async function takeoverHandoff(f: Awaited<ReturnType<typeof fixture>>, documentId: string, role: string): Promise<string> {
  const { prompt } = await f.daemon.turnOperation("adapter", { action: "agent-menu", hostId: "host", input: { action: "prompt", documentId, agentId: role, workspaceId: "workspace" } }) as { prompt: string };
  expect(prompt).toContain(" join ");
  return /'(handoff:[^']+)'/.exec(prompt)![1]!;
}

test("an agent's add registers its Go button once, unnamed, and asks the agent to name itself", async () => {
  const f = await fixture();
  try {
    f.lease();
    const path = await f.doc("plan", "getting started with **tether**");
    const added = await f.cli(["add", path, "--json"]);
    expect(added.ok).toBe(true);
    expect(added.data.go).toMatchObject([{ registered: true, changed: true, unnamed: true }]);
    const name = added.data.go[0].name;
    expect(name).toMatch(/^agent-[a-z0-9]{4}$/);
    expect(added.data.news).toBe(`Edit the file with your own tools; nothing in it needs preserving. ${nameYourself(name)}`);
    expect(f.subscriptions()).toMatchObject([{ agentId: "paseo:writer", recipientId: "paseo:writer", hostId: "host" }]);
    const again = await f.cli(["add", path]);
    expect(again.data.go).toMatchObject([{ registered: true, changed: false, name }]);
    expect(again.data.news).toBe(nameYourself(name));
    expect(f.subscriptions()).toHaveLength(1);
  } finally { await f.close(); }
});

test("add takes a name, and an existing role keeps its name and icon on newly added documents", async () => {
  const f = await fixture();
  try {
    f.lease();
    const first = await f.doc("first"), second = await f.doc("second", "Something else");
    const registered = await f.cli(["add", first, "--name", "Builder"]);
    expect(registered.data.go).toMatchObject([{ registered: true, name: "Builder" }]);
    const identity = f.daemon.service.store.identities.find("paseo:writer")!;
    const added = await f.cli(["add", second, "--name", "Ignored"]);
    expect(added.data.go).toMatchObject([{ registered: true, name: "Builder" }]);
    expect(f.daemon.service.store.identities.find("paseo:writer")).toEqual({ ...identity });
    expect(f.subscriptions()).toHaveLength(2);
  } finally { await f.close(); }
});

test("a human caller adds without any Go registration", async () => {
  const f = await fixture();
  try {
    f.lease();
    const added = await f.cli(["add", await f.doc("human")], null);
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
    expect((await f.cli(["add", path], "owner")).data.go[0].registered).toBe(true);
    const owner = f.daemon.service.store.identities.find("paseo:owner");
    const other = await f.cli(["add", path], "visitor");
    expect(other.data.go).toMatchObject([{ registered: true, changed: true }]);
    expect(f.subscriptions().map(s => s.agentId).sort()).toEqual(["paseo:owner", "paseo:visitor"]);
    expect(f.daemon.service.store.identities.find("paseo:owner")).toEqual(owner);
  } finally { await f.close(); }
});

test("hosts that cannot deliver Go say why; terminal sessions are told how to wait", async () => {
  const f = await fixture();
  try {
    const path = await f.doc("limits");
    const unreachable = await f.cli(["add", path]);
    expect(unreachable.data.go).toMatchObject([{ registered: false, message: "Paseo's Tether plugin isn't connected. Reload it, then add the document again." }]);
    expect(unreachable.data.news).toContain(`No Go button on ${path}: Paseo's Tether plugin isn't connected.`);
    expect((await runCli(["add", path], { config: f.config, env: {} })).response).not.toHaveProperty("data.go");
    f.lease();
    const claude = await f.cli(["add", path], "claude:session");
    expect(claude.data.go).toMatchObject([{ registered: true, wait: `Go reaches you through \`tether wait ${path}\`: keep it running in the background. When it returns a turn, take it, then run it again with --after and the returned cursor.` }]);
    const codex = (await runCli(["add", path], { config: f.config, env: { CODEX_THREAD_ID: "thread" } })).response as any;
    expect(codex.data.go).toMatchObject([{ registered: true, wait: expect.stringContaining("tether wait") }]);
    expect(f.subscriptions().map(s => [s.recipientId, s.hostId]).sort()).toEqual([["claude:session", "tether:terminal"], ["codex:thread", "tether:terminal"]]);
  } finally { await f.close(); }
});

test("add registers on each document it is given", async () => {
  const f = await fixture();
  try {
    f.lease();
    const one = await f.doc("one"), two = await f.doc("two");
    const added = await f.cli(["add", one, two]);
    expect(added.ok).toBe(true);
    expect(added.data.go).toMatchObject([{ path: one, registered: true }, { path: two, registered: true }]);
    expect(f.subscriptions()).toHaveLength(2);
  } finally { await f.close(); }
});

test("add restores an archived document and registers the agent; import does not", async () => {
  const f = await fixture();
  try {
    f.lease();
    const path = await f.doc("archived");
    await f.cli(["add", path], null);
    expect((await f.cli(["folio", "archive", path, "--confirm"], null)).ok).toBe(true);
    const restored = await f.cli(["add", path]);
    expect(restored.ok).toBe(true);
    expect(restored.data.go).toMatchObject([{ registered: true }]);
    expect(f.daemon.service.store.documentForPath(path)!.active).toBe(1);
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
    expect(opened.data.go).toMatchObject({ registered: true });
    expect((await f.cli(["open", await f.doc("human-open")], null)).data.go).toBeUndefined();
    expect(f.subscriptions()).toHaveLength(1);
  } finally {
    if (suppress === undefined) delete process.env.TETHER_SUPPRESS_BROWSER; else process.env.TETHER_SUPPRESS_BROWSER = suppress;
    await f.close();
  }
});

test("Codex inside Paseo registers the Paseo recipient and loses readiness on adapter disconnect", async () => {
  const f = await fixture();
  try {
    const lease = f.lease();
    const path = await f.doc("codex-paseo");
    const result = (await runCli(["add", path], { config: f.config, env: { PASEO_AGENT_ID: "codex-agent", CODEX_THREAD_ID: "provider-thread", TETHER_PASEO_HOST_ID: "host" } })).response as any;
    expect(result.data.go).toMatchObject([{ registered: true }]);
    expect(result.data.go[0]).not.toHaveProperty("wait");
    const documentId = f.subscriptions()[0]!.documentId;
    expect(f.subscriptions()[0]).toMatchObject({ recipientId: "paseo:codex-agent", hostId: "host" });
    expect(f.daemon.hostTurns.agents(documentId)[0]?.state).toBe("ready");
    f.daemon.hostTurns.release("local", "host", lease.token);
    expect(f.daemon.hostTurns.agents(documentId)[0]).toMatchObject({ state: "unavailable", reason: expect.stringContaining("disconnected") });
    f.lease();
    expect(f.daemon.hostTurns.agents(documentId)[0]?.state).toBe("ready");
  } finally { await f.close(); }
});

test("add after a takeover registers the role the session now holds", async () => {
  const f = await fixture();
  try {
    f.lease();
    const first = await f.doc("first"), second = await f.doc("second");
    await f.cli(["add", first, "--name", "Original"], "old");
    const documentId = f.subscriptions()[0]!.documentId;
    const joined = await f.cli(["join", await takeoverHandoff(f, documentId, "paseo:old")], "replacement");
    expect(joined.ok).toBe(true);
    expect(joined.data.news).toStartWith('You took over "Original" with its Go buttons;');
    expect((await f.cli(["add", second], "replacement")).data.go).toMatchObject([{ registered: true, name: "Original" }]);
    expect(f.subscriptions().map(s => [s.agentId, s.recipientId])).toEqual([["paseo:old", "paseo:replacement"], ["paseo:old", "paseo:replacement"]]);
  } finally { await f.close(); }
});
