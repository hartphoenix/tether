import { describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { defaultProfilePath } from "../src/server/config";
import { Hub, type PaseoLookup } from "../integrations/paseo/server/hub";
import { createTetherRunner, TetherError } from "../integrations/paseo/server/tether-cli";
import { readPaseoHostId } from "../integrations/paseo/server/turn-sdk";
import { localTransport } from "../integrations/paseo/server/transport";

type Batch = { cursor: number; folio: number; intents: unknown[]; instanceId: string; goAgents?: Record<string, unknown> };

/** A scripted Tether: `paseo wait` yields queued batches in order and otherwise blocks. */
function fakeTether(files: Array<Record<string, unknown>> = []) {
  const batches: Batch[] = [];
  let release: (() => void) | undefined;
  const calls: string[][] = [];
  const envs: Array<Record<string, string> | undefined> = [];
  const state = { files };
  const run = async (args: string[], env?: Record<string, string>) => {
    calls.push(args);
    envs.push(env);
    if (args[0] === "paseo" && args[1] === "wait") {
      while (!batches.length) await new Promise<void>(resolve => { release = resolve; });
      return batches.shift();
    }
    if (args[0] === "folio" && args[1] === "list") return { files: state.files };
    return {};
  };
  const push = (batch: Batch) => { batches.push(batch); release?.(); };
  return { run, push, calls, envs, state };
}

const settle = () => new Promise(resolve => setTimeout(resolve, 5));
const entry = (path: string, openedAt: number) => ({ path, name: path.split("/").pop(), directory: "/w", repository: null, pinned: false, missing: false, attentionCount: 0, openedAt });
const intent = (id: string, seq: number, extra: Record<string, unknown> = {}) => ({ id, seq, url: `http://127.0.0.1:1/s/view-${id}/`, path: "/w/a/doc.md", kind: "document", origin: "user", target: { host: "paseo", workspaceId: "ws-a" }, expiresAt: Date.now() + 30_000, ...extra });
const lookup: PaseoLookup = { terminalWorkspace: async id => id === "t1" ? "ws-t" : null };

describe("plugin hub", () => {
  test("hands a user intent to one executor at a time and re-offers it after its lease", async () => {
    let now = 1_000;
    const tether = fakeTether();
    const hub = new Hub({ run: tether.run, now: () => now, leaseMs: 10_000, pumpMs: 50 });
    hub.start();
    tether.push({ cursor: 1, folio: 0, intents: [intent("i1", 1)], instanceId: "d1" });
    await settle();
    const viewer = await hub.pump(0, false);
    expect(viewer.intents).toEqual([]);
    const first = await hub.pump(0, true);
    expect(first.intents).toEqual([{ id: "i1", url: "http://127.0.0.1:1/s/view-i1/", workspaceId: "ws-a", path: "/w/a/doc.md" }]);
    expect((await hub.pump(first.revision, true)).intents).toEqual([]);
    now += 10_001;
    expect((await hub.pump(first.revision, true)).intents.map(item => item.id)).toEqual(["i1"]);
    expect(await hub.ack(["i1"])).toBe(1);
    expect(tether.calls).toContainEqual(["paseo", "ack", "i1"]);
    now += 10_001;
    expect((await hub.pump(first.revision, true)).intents).toEqual([]);
    hub.stop();
  });

  test("an agent's open becomes a notice for its workspace, never a tab", async () => {
    const tether = fakeTether();
    const hub = new Hub({ run: tether.run, pumpMs: 20 });
    hub.start();
    tether.push({ cursor: 1, folio: 0, intents: [intent("a1", 1, { origin: "agent", target: { host: "paseo", workspaceId: "ws-b" } })], instanceId: "d1" });
    await settle();
    const batch = await hub.pump(0, true);
    expect(batch.intents).toEqual([]);
    expect(batch.notices).toEqual({ "ws-b": { path: "/w/a/doc.md", name: "doc" } });
    expect(tether.calls).toContainEqual(["paseo", "ack", "a1"]);
    hub.stop();
  });

  test("native Folio preserves machine-qualified document IDs when local and remote paths match", async () => {
    const local = crypto.randomUUID(), remote = crypto.randomUUID(), path = "/same/document.md";
    const tether = fakeTether([{ ...entry(path, 1), id: local, machineId: "local" }, { ...entry(path, 2), id: remote, machineId: "remote" }]);
    const hub = new Hub({ readerHost: async () => "test-host", run: tether.run });
    tether.push({ cursor: 0, folio: 1, intents: [], instanceId: "d1" }); await hub.pullOnce();
    expect((await hub.pump(-1, false)).folio?.map(file => ({ documentId: file.documentId, machineId: file.machineId }))).toEqual([{ documentId: local, machineId: "local" }, { documentId: remote, machineId: "remote" }]);
    await hub.open(`id:${remote}`, "ws-a"); await hub.pin(`id:${remote}`, true);
    expect(tether.calls).toContainEqual(["open", `id:${remote}`, "--host", "paseo"]);
    expect(tether.calls).toContainEqual(["folio", "pin", `id:${remote}`]);
    hub.stop();
  });

  test("terminal targets resolve through Paseo", async () => {
    const tether = fakeTether();
    const hub = new Hub({ run: tether.run, pumpMs: 20 });
    hub.attach(lookup);
    hub.start();
    tether.push({ cursor: 1, folio: 0, intents: [intent("t", 1, { target: { host: "paseo", terminalId: "t1" } })], instanceId: "d1" });
    await settle();
    expect((await hub.pump(0, true)).intents[0]?.workspaceId).toBe("ws-t");
    hub.stop();
  });

  test("a notice lasts until its document is opened anywhere", async () => {
    let now = 50_000;
    const tether = fakeTether([entry("/w/a/doc.md", 49_000)]);
    const hub = new Hub({ run: tether.run, now: () => now, pumpMs: 20 });
    hub.start();
    tether.push({ cursor: 1, folio: 1, intents: [intent("a1", 1, { origin: "agent", url: undefined, target: { host: "paseo", workspaceId: "ws-a" } })], instanceId: "d1" });
    await settle();
    expect((await hub.pump(0, false)).notices).toEqual({ "ws-a": { path: "/w/a/doc.md", name: "doc.md" } }); // Folio title

    // A later Folio refresh that predates the notice keeps it.
    tether.push({ cursor: 1, folio: 2, intents: [], instanceId: "d1" });
    await settle();
    expect(Object.keys((await hub.pump(0, false)).notices)).toEqual(["ws-a"]);

    // Opening the document anywhere, e.g. from a reader link, records a newer open and clears it.
    tether.state.files = [entry("/w/a/doc.md", 50_500)];
    tether.push({ cursor: 1, folio: 3, intents: [], instanceId: "d1" });
    await settle();
    expect((await hub.pump(0, false)).notices).toEqual({});
    hub.stop();
  });

  test("opening an announced document clears its notice only after the tab acknowledgement", async () => {
    const tether = fakeTether();
    const hub = new Hub({ readerHost: async () => "test-host", run: tether.run, pumpMs: 20 });
    hub.start();
    tether.push({ cursor: 1, folio: 0, intents: [intent("a1", 1, { origin: "agent", url: undefined })], instanceId: "d1" });
    await settle();
    expect(Object.keys((await hub.pump(0, false)).notices)).toEqual(["ws-a"]);
    await hub.open("/w/a/doc.md", "ws-a");
    expect(tether.envs.at(-1)).toEqual({ TETHER_PASEO_WORKSPACE_ID: "ws-a", TETHER_PASEO_ORIGIN: "user", TETHER_PASEO_HOST_ID: "test-host" });
    expect(Object.keys((await hub.pump(0, false)).notices)).toEqual(["ws-a"]);
    tether.push({ cursor: 2, folio: 0, intents: [intent("u1", 2)], instanceId: "d1" });
    await settle();
    await hub.ack(["u1"]);
    expect((await hub.pump(0, false)).notices).toEqual({});
    hub.stop();
  });

  test("a Folio launch acknowledgement clears matching notices without a Folio refresh", async () => {
    const tether = fakeTether();
    const hub = new Hub({ run: tether.run, pumpMs: 20 });
    hub.start();
    tether.push({ cursor: 3, folio: 0, intents: [
      intent("a1", 1, { origin: "agent" }),
      intent("a2", 2, { origin: "agent", target: { workspaceId: "ws-b" } }),
      intent("a3", 3, { origin: "agent", path: "/other.md", target: { workspaceId: "ws-c" } }),
    ], instanceId: "d1" });
    await settle();
    // CLI launches carry an ID even when recents-add announcements only carry a path.
    // Reusing a mounted reader need not produce another Folio refresh.
    tether.push({ cursor: 4, folio: 0, intents: [intent("u1", 4, { documentId: crypto.randomUUID() })], instanceId: "d1" });
    await settle();
    const offered = await hub.pump(-1, true);
    expect(Object.keys(offered.notices)).toHaveLength(3);
    const updates = hub.pump(offered.revision, false);
    const reads = tether.calls.filter(call => call[0] === "folio").length;
    await hub.ack(["u1"]);
    expect((await updates).notices).toEqual({ "ws-c": { path: "/other.md", name: "other" } });
    expect(tether.calls.filter(call => call[0] === "folio")).toHaveLength(reads);
    expect(await hub.ack(["u1"])).toBe(0);
    hub.stop();
  });

  test("a delayed launch acknowledgement preserves a newer announcement of the same document", async () => {
    const tether = fakeTether();
    const hub = new Hub({ run: tether.run, pumpMs: 20 });
    hub.start();
    tether.push({ cursor: 2, folio: 0, intents: [intent("a1", 1, { origin: "agent" }), intent("u1", 2)], instanceId: "d1" });
    await settle();
    tether.push({ cursor: 3, folio: 0, intents: [intent("a2", 3, { origin: "agent" })], instanceId: "d1" });
    await settle();
    await hub.ack(["u1"]);
    expect((await hub.pump(-1, false)).notices["ws-a"]?.path).toBe("/w/a/doc.md");
    hub.stop();
  });

  test("launch acknowledgement does not clear a different document ID at the same path", async () => {
    const tether = fakeTether(), hub = new Hub({ run: tether.run });
    const documentId = crypto.randomUUID();
    tether.push({ cursor: 2, folio: 0, intents: [
      intent("a1", 1, { origin: "agent", documentId }),
      intent("u1", 2, { documentId: crypto.randomUUID() }),
    ], instanceId: "d1" });
    await hub.pullOnce();
    await hub.ack(["u1"]);
    expect((await hub.pump(-1, false)).notices["ws-a"]?.documentId).toBe(documentId);
    hub.stop();
  });

  test("notices are withheld when buttons are off", async () => {
    const tether = fakeTether();
    const hub = new Hub({ run: tether.run, pumpMs: 20, buttons: () => false });
    hub.start();
    tether.push({ cursor: 1, folio: 0, intents: [intent("a1", 1, { origin: "agent" })], instanceId: "d1" });
    await settle();
    expect((await hub.pump(0, false)).notices).toEqual({});
    hub.stop();
  });

  test("the reader-panel setting is read on every pump", async () => {
    let panels = false;
    const tether = fakeTether();
    const hub = new Hub({ run: tether.run, pumpMs: 20, readerPanels: () => panels });
    expect((await hub.pump(0, false)).readerPanels).toBe(false);
    panels = true;
    expect((await hub.pump(0, false)).readerPanels).toBe(true);
    hub.stop();
  });

  test("a pump resolves at its deadline and wakes early on change", async () => {
    const tether = fakeTether();
    const hub = new Hub({ run: tether.run, pumpMs: 60 });
    hub.start();
    const started = Date.now();
    const idle = await hub.pump(0, false);
    expect(Date.now() - started).toBeGreaterThanOrEqual(55);
    const early = hub.pump(idle.revision, true);
    tether.push({ cursor: 1, folio: 0, intents: [intent("i2", 1)], instanceId: "d1" });
    expect((await early).intents.map(item => item.id)).toEqual(["i2"]);
    hub.stop();
  });

  test("a request no window carried out in time is dropped, and a restarted daemon resets the cursor", async () => {
    let now = 1_000;
    const tether = fakeTether();
    const hub = new Hub({ run: tether.run, now: () => now, pumpMs: 20 });
    hub.start();
    // Neither carries a ticket: a view URL and an agent chat. They wait while no client can open them.
    const chat = intent("chat", 5, { kind: "agent-chat", url: undefined, roleId: "paseo:role", documentId: crypto.randomUUID(), expiresAt: 2_000 });
    tether.push({ cursor: 5, folio: 0, intents: [intent("old", 4, { expiresAt: 2_000 }), chat], instanceId: "d1" });
    await settle();
    expect((await hub.pump(0, false)).intents).toEqual([]);
    now = 1_999;
    expect((await hub.pump(0, true, true)).intents.map(item => item.id)).toEqual(["old", "chat"]);
    // Leased but never opened: after the bound, a window that arrives later opens neither.
    now = 12_000;
    expect((await hub.pump(0, true, true)).intents).toEqual([]);
    tether.push({ cursor: 1, folio: 0, intents: [], instanceId: "d2" });
    await settle();
    await settle();
    const lastWait = tether.calls.filter(call => call[1] === "wait").at(-1)!;
    expect(lastWait.slice(2, 4)).toEqual(["--after", "1"]);
    hub.stop();
  });

  test("an outdated Tether is named plainly", async () => {
    const hub = new Hub({ pumpMs: 20, sleep: () => new Promise(resolve => setTimeout(resolve, 1)), run: async () => { throw new TetherError("usage", "Unknown command."); } });
    hub.start();
    await settle();
    expect((await hub.pump(0, false)).status.error).toContain("doesn't support Paseo");
    hub.stop();
  });

  test("a failing Tether is reported in status and retried", async () => {
    let attempts = 0;
    const hub = new Hub({
      pumpMs: 20,
      sleep: () => new Promise(resolve => setTimeout(resolve, 1)),
      run: async () => { attempts += 1; throw new TetherError("tether_not_found", "Tether was not found."); },
    });
    hub.start();
    await settle();
    const batch = await hub.pump(0, false);
    expect(batch.status).toEqual({ connected: false, tether: null, error: "Tether was not found." });
    expect(attempts).toBeGreaterThan(1);
    hub.stop();
  });
});

describe("tether runner", () => {
  test("an empty profile sets no TETHER_PROFILE, so Tether resolves its recorded default", async () => {
    const home = await mkdtemp("/tmp/tether-paseo-default-profile-");
    try {
      const recorded = defaultProfilePath(home, {});
      await mkdir(dirname(recorded), { recursive: true });
      await writeFile(recorded, JSON.stringify({ profile: "h2-recorded" }));
      // Tether's own resolution, run as the plugin runs Tether.
      const binary = join(home, "tether");
      const config = resolve(import.meta.dir, "../src/server/config.ts");
      await writeFile(binary, `#!/bin/sh\nexec '${process.execPath}' -e 'const { resolveConfig } = await import(${JSON.stringify(config)}); console.log(JSON.stringify({ protocol: 1, ok: true, data: { profile: resolveConfig().profile, env: process.env.TETHER_PROFILE ?? null } }))'\n`);
      await chmod(binary, 0o755);
      const run = (profile: string) => createTetherRunner({ binary: () => binary, profile: () => profile, env: { HOME: home } })(["status"]);
      expect(await run("")).toEqual({ profile: "h2-recorded", env: null });
      expect(await run("named")).toEqual({ profile: "named", env: "named" });
    } finally { await rm(home, { recursive: true, force: true }); }
  });

  test("returns envelope data, raises coded errors, and strips inherited launch context", async () => {
    const root = await mkdtemp("/tmp/tether-paseo-runner-");
    try {
      const binary = join(root, "tether");
      await writeFile(binary, `#!/bin/sh
if [ "$1" = fail ]; then echo '{"protocol":1,"ok":false,"error":{"code":"host_not_connected","message":"No paseo consumer"}}'; exit 1; fi
if [ "$1" = garbage ]; then echo nope; echo boom >&2; exit 3; fi
printf '{"protocol":1,"ok":true,"data":{"profile":"%s","workspace":"%s","terminal":"%s"}}' "$TETHER_PROFILE" "$TETHER_PASEO_WORKSPACE_ID" "$PASEO_TERMINAL_ID"
`);
      await chmod(binary, 0o755);
      process.env.PASEO_TERMINAL_ID = "leaked";
      const run = createTetherRunner({ binary: () => binary, profile: () => "paseo-dev" });
      expect(await run(["status"])).toEqual({ profile: "paseo-dev", workspace: "", terminal: "" });
      expect(await run(["open"], { TETHER_PASEO_WORKSPACE_ID: "w1" })).toEqual({ profile: "paseo-dev", workspace: "w1", terminal: "" });
      await expect(run(["fail"])).rejects.toMatchObject({ code: "host_not_connected" });
      await expect(run(["garbage"])).rejects.toMatchObject({ code: "tether_output_invalid", message: expect.not.stringContaining("boom") });
    } finally {
      delete process.env.PASEO_TERMINAL_ID;
      await rm(root, { recursive: true, force: true });
    }
  });
});

test("Folio launch uses explicit workspace/user context and validates its result", async () => {
  const calls: Array<{ args: string[]; env: Record<string, string> | undefined }> = [];
  const launch = { url: "http://127.0.0.1:1234/r/view-folio/" };
  const hub = new Hub({ readerHost: async () => "test-host", run: async (args, env) => { calls.push({ args, env }); return launch; } });
  expect(await hub.folioView("workspace-a")).toEqual(launch);
  expect(calls).toEqual([{ args: ["folio", "--url", "--host", "paseo"], env: { TETHER_PASEO_WORKSPACE_ID: "workspace-a", TETHER_PASEO_ORIGIN: "user", TETHER_PASEO_HOST_ID: "test-host" } }]);
  const invalid = new Hub({ readerHost: async () => "test-host", run: async () => ({ url: "invalid" }) });
  await expect(invalid.folioView("workspace-a")).rejects.toThrow();
  const unavailable = new Hub({ readerHost: async () => "test-host", run: async () => { throw new Error("Tether unavailable"); } });
  await expect(unavailable.folioView("workspace-a")).rejects.toThrow("Tether unavailable");
});

test("daemon identity changes clear held launches and notices even with equal Folio versions", async () => {
  const tether = fakeTether([entry("/old.md", 1)]);
  const hub = new Hub({ run: tether.run });
  tether.push({ cursor: 2, folio: 1, intents: [intent("old-user", 1), intent("old-agent", 2, { origin: "agent" })], instanceId: "old" });
  await hub.pullOnce();
  expect((await hub.pump(-1, true)).intents).toHaveLength(1);
  tether.state.files = [entry("/new.md", 1)];
  tether.push({ cursor: 0, folio: 1, intents: [], instanceId: "new" });
  await hub.pullOnce();
  expect(await hub.pump(-1, true)).toMatchObject({ folio: [{ path: "/new.md" }], notices: {}, intents: [], status: { tether: "new" } });
  hub.stop();
});

test("failed Folio refresh is retried at the same version", async () => {
  const tether = fakeTether([entry("/new.md", 1)]);
  let fails = true;
  const hub = new Hub({ run: (args, env) => {
    if (args[0] === "folio" && fails) { fails = false; throw new Error("temporary failure"); }
    return tether.run(args, env);
  } });
  tether.push({ cursor: 0, folio: 1, intents: [], instanceId: "daemon" });
  await expect(hub.pullOnce()).rejects.toThrow("temporary failure");
  tether.push({ cursor: 0, folio: 1, intents: [], instanceId: "daemon" });
  await hub.pullOnce();
  expect((await hub.pump(-1, false)).folio?.[0]?.path).toBe("/new.md");
  hub.stop();
});

test("failed acknowledgement retains the intent for deduplicated redelivery", async () => {
  const tether = fakeTether();
  let fails = true;
  const hub = new Hub({ run: (args, env) => {
    if (args[1] === "ack" && fails) { fails = false; throw new Error("temporary failure"); }
    return tether.run(args, env);
  } });
  tether.push({ cursor: 1, folio: 1, intents: [intent("retry", 1)], instanceId: "daemon" });
  await hub.pullOnce();
  await expect(hub.ack(["retry"])).rejects.toThrow("temporary failure");
  expect((await hub.pump(-1, true)).intents.map(item => item.id)).toEqual(["retry"]);
  expect(await hub.ack(["retry"])).toBe(1);
  expect((await hub.pump(-1, true)).intents).toEqual([]);
  hub.stop();
});

test("stop during workspace lookup prevents late intents and follow-up CLI calls", async () => {
  const tether = fakeTether();
  let release!: (value: string) => void;
  const hub = new Hub({ run: tether.run });
  hub.attach({ terminalWorkspace: () => new Promise(resolve => { release = resolve; }) });
  tether.push({ cursor: 1, folio: 1, intents: [intent("late", 1, { target: { terminalId: "t" } })], instanceId: "daemon" });
  const pending = hub.pullOnce();
  await settle();
  hub.stop();
  release("ws");
  await expect(pending).rejects.toThrow("connection changed");
  expect(tether.calls).toHaveLength(1);
  expect((await hub.pump(-1, true)).intents).toEqual([]);
});


test("plugin launches carry the current Paseo host identity", async () => {
  const calls: Array<Record<string, string> | undefined> = [];
  let hostId = "first-host";
  const hub = new Hub({ readerHost: async () => hostId, agentChatHost: () => undefined, run: async (_args, env) => {
    calls.push(env); return { url: "http://127.0.0.1:1234/r/view-folio/" };
  } });
  try {
    await hub.folioView("workspace");
    hostId = "replacement-host";
    await hub.folioView("workspace");
    expect(calls.map(env => env?.TETHER_PASEO_HOST_ID)).toEqual(["first-host", "replacement-host"]);
  } finally { hub.stop(); }
});

test("reader launch waits for verified identity and never caches a missing or invalid binding", async () => {
  const home = await mkdtemp("/tmp/tether-reader-host-");
  const calls: Array<Record<string, string> | undefined> = [];
  const transport = localTransport(async (_args, env) => { calls.push(env); }, () => readPaseoHostId(home));
  try {
    await expect(transport.open("/document.md", "workspace")).rejects.toThrow("identity is unavailable");
    await writeFile(join(home, "server-id"), "invalid host");
    await expect(transport.folio("workspace")).rejects.toThrow("identity is unavailable");
    expect(calls).toEqual([]);
    await writeFile(join(home, "server-id"), "verified-host\n");
    await transport.open("/document.md", "workspace");
    expect(calls).toEqual([{ TETHER_PASEO_WORKSPACE_ID: "workspace", TETHER_PASEO_ORIGIN: "user", TETHER_PASEO_HOST_ID: "verified-host" }]);
  } finally { await rm(home, { recursive: true, force: true }); }
});

test('agent documents come from a query for that agent alone, never the whole Folio', async () => {
  const role = { agentId: 'role', receiverId: 'paseo:current', name: 'Builder', icon: 'flame', colorSlot: 1, state: 'ready' };
  const tether = fakeTether([{ ...entry('/w/a.md', 1), id: 'doc-a', view: 'archive', hasConversation: true, agents: [role] }]);
  const hub = new Hub({ run: tether.run, pumpMs: 10 });
  try {
    expect((await hub.agentDocuments('current'))[0]).toMatchObject({ path: '/w/a.md', view: 'archive', hasConversation: true, agents: [{ agentId: 'role' }] });
    expect(tether.calls.filter(args => args[0] === 'folio')).toEqual([['folio', 'list', '--view', 'all', '--sort', 'opened', '--agent-id', 'paseo:current']]);
    // A Folio change lists nothing for agents: the Go menu asks again only when it is open.
    hub.start(); tether.push({ cursor: 0, folio: 1, intents: [], instanceId: 'daemon' }); await settle();
    expect(tether.calls.filter(args => args[0] === 'folio' && args.includes('all'))).toHaveLength(1);
  } finally { hub.stop(); }
});

test('which agents have documents comes from the wait, and only a change wakes clients', async () => {
  const tether = fakeTether();
  const hub = new Hub({ run: tether.run, pumpMs: 10 });
  const builder = { agentId: 'role', receiverId: 'paseo:a', name: 'Builder', icon: 'flame', colorSlot: 1 };
  try {
    hub.start();
    tether.push({ cursor: 0, folio: 0, intents: [], instanceId: 'daemon', goAgents: { 'paseo:a': builder } } as Batch); await settle();
    const first = await hub.pump(-1, false);
    expect(first.goAgents).toEqual({ 'paseo:a': builder });
    tether.push({ cursor: 0, folio: 0, intents: [], instanceId: 'daemon', goAgents: { 'paseo:a': { ...builder } } } as Batch); await settle();
    expect((await hub.pump(first.revision, false)).revision).toBe(first.revision);
    tether.push({ cursor: 0, folio: 0, intents: [], instanceId: 'daemon', goAgents: {} } as Batch); await settle();
    const changed = await hub.pump(first.revision, false);
    expect(changed.revision).toBeGreaterThan(first.revision);
    expect(changed.goAgents).toEqual({});
  } finally { hub.stop(); }
});

test('a theme reaches Tether only when it changes, and again after Tether restarts', async () => {
  const tether = fakeTether();
  const hub = new Hub({ run: tether.run, pumpMs: 10 });
  const sent = () => tether.calls.filter(args => args[1] === 'theme').map(args => args.slice(2));
  try {
    const revision = (await hub.pump(-1, false)).folioRevision;
    await hub.theme('client', 'paseo-dark');
    await hub.theme('client', 'paseo-dark');
    expect(sent()).toEqual([['client', 'paseo-dark']]);
    await hub.theme('client', 'paseo-light');
    await hub.theme('other-client', null);
    await hub.theme('other-client', null);
    expect(sent()).toEqual([['client', 'paseo-dark'], ['client', 'paseo-light'], ['other-client', 'unknown']]);
    // A theme never re-lists anything.
    expect((await hub.pump(-1, false)).folioRevision).toBe(revision);
    hub.start();
    tether.push({ cursor: 0, folio: 0, intents: [], instanceId: 'first' }); await settle();
    expect(sent()).toHaveLength(3);
    tether.push({ cursor: 0, folio: 0, intents: [], instanceId: 'restarted' }); await settle();
    expect(sent().slice(3)).toEqual([['client', 'paseo-light'], ['other-client', 'unknown']]);
  } finally { hub.stop(); }
});

test('asks for one agent share a list; a list that times out retries four times with growing waits, then says what to do', async () => {
  const waits: number[] = [];
  let lists = 0, release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const run = async (args: string[]) => {
    if (args[0] !== 'folio') return {};
    lists++;
    if (args.includes('paseo:slow')) { await gate; throw new TetherError('transport_unavailable', 'timed out'); }
    if (args.includes('paseo:refused')) throw new TetherError('permission_denied', 'Tether cannot access this document. Check file permissions.');
    return { files: [entry('/w/a.md', 1)] };
  };
  const hub = new Hub({ run, pumpMs: 10, sleep: async ms => { waits.push(ms); } });
  try {
    const asks = [hub.agentDocuments('slow'), hub.agentDocuments('slow')].map(ask => ask.catch((error: Error) => error));
    await settle();
    expect(lists).toBe(1);
    release();
    const errors = await Promise.all(asks);
    expect(lists).toBe(5);
    expect(waits).toEqual([500, 1000, 2000, 4000]);
    expect(errors[0]).toBe(errors[1]);
    expect((errors[0] as Error).message).toBe("Tether didn't answer in time. Try again; if it keeps happening, restart Tether.");
    // A refusal is not retried.
    await expect(hub.agentDocuments('refused')).rejects.toThrow('Check file permissions');
    expect(lists).toBe(6);
    expect(await hub.agentDocuments('fine')).toHaveLength(1);
  } finally { hub.stop(); }
});

test('the wait reconnects with growing waits, stops after five minutes of failure, and restarts on reconnect', async () => {
  let clock = 0, failing = true;
  const waits: number[] = [];
  const tether = fakeTether();
  const run = async (args: string[], env?: Record<string, string>) => {
    if (failing && args[1] === 'wait') throw new TetherError('daemon_unreachable', 'Tether could not be reached. Check the connection in plugin settings.');
    return tether.run(args, env);
  };
  const hub = new Hub({ run, pumpMs: 10, now: () => clock, sleep: async ms => { waits.push(ms); clock += ms; } });
  try {
    hub.start();
    await settle();
    expect(waits.slice(0, 8)).toEqual([500, 1000, 2000, 4000, 8000, 16000, 30000, 30000]);
    expect(clock).toBeGreaterThanOrEqual(5 * 60_000);
    const stopped = await hub.pump(-1, false);
    expect(stopped.status).toMatchObject({ connected: false, stopped: true, error: 'Tether could not be reached. Check the connection in plugin settings.' });
    const attempts = waits.length;
    await settle();
    expect(waits.length).toBe(attempts);
    failing = false;
    expect(hub.reconnect()).toBe(true);
    expect(hub.reconnect()).toBe(false);
    tether.push({ cursor: 0, folio: 0, intents: [], instanceId: 'daemon' }); await settle();
    expect((await hub.pump(-1, false)).status).toEqual({ connected: true, tether: 'daemon', error: null });
  } finally { hub.stop(); }
});

test('threads badge keeps workspace routing and requests the reader threads target', async () => {
  const calls: string[][] = [];
  const transport = localTransport(async args => { calls.push(args); }, async () => 'host');
  await transport.open('id:document', 'workspace', true);
  expect(calls).toEqual([['open', 'id:document', '--host', 'paseo', '--open-threads']]);
});

test('a stopped Go connection shows as stopped, so clients offer Reconnect even while the wait is healthy', async () => {
  let goStopped = false;
  const hub = new Hub({ run: fakeTether().run, pumpMs: 10, goStopped: () => goStopped });
  try {
    expect((await hub.pump(-1, false)).status.stopped).toBeUndefined();
    goStopped = true;
    expect((await hub.pump(-1, false)).status).toMatchObject({ stopped: true, error: expect.stringContaining('Reconnect') });
  } finally { hub.stop(); }
});
