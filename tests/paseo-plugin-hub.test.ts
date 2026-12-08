import { describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { defaultProfilePath } from "../src/server/config";
import { Hub, type HubOptions, type PaseoLookup, type WaitBatch } from "../integrations/paseo/server/hub";
import { createTetherRunner, TetherError } from "../integrations/paseo/server/tether-cli";
import { readPaseoHostId } from "../integrations/paseo/server/turn-sdk";
import { localTransport } from "../integrations/paseo/server/transport";
import type { ConnectionStatus } from "../integrations/paseo/server/connection";
import { PASEO_PLUGIN_RELOAD } from "../integrations/paseo/shared/plugin-version";
import type { PumpBatch } from "../integrations/paseo/shared/contracts";

type Batch = { cursor: number; folio: number; intents: unknown[]; instanceId: string; goAgents?: Record<string, unknown> };
type Call = { path: string; body: any };
type Answer = (path: string, body: any) => unknown;

/**
 * A scripted Tether connection: records each request, answers Folio lists from `state.files`, and lets a test emit the
 * stream's `host` and `status` events. `answer` runs first; returning undefined falls through to the defaults.
 */
function fakeTether(files: Array<Record<string, unknown>> = [], answer?: Answer) {
  const calls: Call[] = [];
  const state = { files, reconnects: 0 };
  const listeners = { host: new Set<(value: unknown) => void>(), status: new Set<(value: ConnectionStatus) => void>() };
  const connection = {
    on: (name: "host" | "status", listener: (value: any) => void) => { listeners[name].add(listener); return () => { listeners[name].delete(listener); }; },
    start: () => true,
    reconnect: () => { state.reconnects += 1; return true; },
    request: async (path: string, body: unknown) => {
      calls.push({ path, body });
      const answered = await answer?.(path, body);
      if (answered !== undefined) return answered;
      if (path === "/control/folio/list") return { files: state.files };
      return {};
    },
  } as unknown as HubOptions["tether"];
  const push = (batch: Batch) => { for (const listener of [...listeners.host]) listener(batch); };
  const status = (value: ConnectionStatus) => { for (const listener of [...listeners.status]) listener(value); };
  const sent = (path: string) => calls.filter(call => call.path === path).map(call => call.body);
  return { connection, push, status, calls, sent, state };
}

const asBatch = (batch: Batch) => batch as unknown as WaitBatch;
const ACK = "/control/hosts/paseo/ack", LIST = "/control/folio/list";
/** The first batch a client's subscription receives past `after`; its watch then ends. */
function nextBatch(hub: Hub, after: number, executor = false, agentChat = false): Promise<PumpBatch> {
  const controller = new AbortController();
  return new Promise<PumpBatch>((resolve, reject) => {
    hub.watch(executor, agentChat, controller.signal, batch => {
      if (batch.revision > after || executor && batch.intents.length) { controller.abort(); resolve(batch); }
    }).catch(reject);
  });
}
const settle = () => new Promise(resolve => setTimeout(resolve, 5));
const entry = (path: string, openedAt: number) => ({ path, name: path.split("/").pop(), directory: "/w", repository: null, pinned: false, missing: false, attentionCount: 0, openedAt });
const intent = (id: string, seq: number, extra: Record<string, unknown> = {}) => ({ id, seq, url: `http://127.0.0.1:1/s/view-${id}/`, path: "/w/a/doc.md", kind: "document", origin: "user", target: { host: "paseo", workspaceId: "ws-a" }, expiresAt: Date.now() + 30_000, ...extra });
const lookup: PaseoLookup = { terminalWorkspace: async id => id === "t1" ? "ws-t" : null };

describe("plugin hub", () => {
  test("hands a user intent to one executor at a time and re-offers it after its lease", async () => {
    let now = 1_000;
    const tether = fakeTether();
    const hub = new Hub({ tether: tether.connection, now: () => now, leaseMs: 10_000 });
    hub.start();
    tether.push({ cursor: 1, folio: 0, intents: [intent("i1", 1)], instanceId: "d1" });
    await settle();
    const viewer = await hub.batch(false);
    expect(viewer.intents).toEqual([]);
    const first = await hub.batch(true);
    expect(first.intents).toEqual([{ id: "i1", url: "http://127.0.0.1:1/s/view-i1/", workspaceId: "ws-a", path: "/w/a/doc.md" }]);
    expect((await hub.batch(true)).intents).toEqual([]);
    now += 10_001;
    expect((await hub.batch(true)).intents.map(item => item.id)).toEqual(["i1"]);
    expect(await hub.ack(["i1"])).toBe(1);
    expect(tether.sent(ACK)).toContainEqual({ ids: ["i1"] });
    now += 10_001;
    expect((await hub.batch(true)).intents).toEqual([]);
    hub.stop();
  });

  test("an agent's open becomes a notice for its workspace, never a tab", async () => {
    const tether = fakeTether();
    const hub = new Hub({ tether: tether.connection });
    hub.start();
    tether.push({ cursor: 1, folio: 0, intents: [intent("a1", 1, { origin: "agent", target: { host: "paseo", workspaceId: "ws-b" } })], instanceId: "d1" });
    await settle();
    const batch = await hub.batch(true);
    expect(batch.intents).toEqual([]);
    expect(batch.notices).toEqual({ "ws-b": { path: "/w/a/doc.md", name: "doc" } });
    expect(tether.sent(ACK)).toContainEqual({ ids: ["a1"] });
    hub.stop();
  });

  test("native Folio preserves machine-qualified document IDs when local and remote paths match", async () => {
    const local = crypto.randomUUID(), remote = crypto.randomUUID(), path = "/same/document.md";
    const tether = fakeTether([{ ...entry(path, 1), id: local, machineId: "local" }, { ...entry(path, 2), id: remote, machineId: "remote" }]);
    const hub = new Hub({ readerHost: async () => "test-host", tether: tether.connection });
    await hub.absorb(asBatch({ cursor: 0, folio: 1, intents: [], instanceId: "d1" }));
    expect((await hub.batch(false)).folio?.map(file => ({ documentId: file.documentId, machineId: file.machineId }))).toEqual([{ documentId: local, machineId: "local" }, { documentId: remote, machineId: "remote" }]);
    await hub.open(`id:${remote}`, "ws-a"); await hub.pin(`id:${remote}`, true);
    expect(tether.sent("/control/hosts/paseo/launch")).toEqual([{ documentId: remote, target: { host: "paseo", hostId: "test-host", workspaceId: "ws-a" } }]);
    expect(tether.sent("/control/folio/pin")).toEqual([{ documentIds: [remote], pinned: true }]);
    hub.stop();
  });

  test("terminal targets resolve through Paseo", async () => {
    const tether = fakeTether();
    const hub = new Hub({ tether: tether.connection });
    hub.attach(lookup);
    hub.start();
    tether.push({ cursor: 1, folio: 0, intents: [intent("t", 1, { target: { host: "paseo", terminalId: "t1" } })], instanceId: "d1" });
    await settle();
    expect((await hub.batch(true)).intents[0]?.workspaceId).toBe("ws-t");
    hub.stop();
  });

  test("a notice lasts until its document is opened anywhere", async () => {
    let now = 50_000;
    const tether = fakeTether([entry("/w/a/doc.md", 49_000)]);
    const hub = new Hub({ tether: tether.connection, now: () => now });
    hub.start();
    tether.push({ cursor: 1, folio: 1, intents: [intent("a1", 1, { origin: "agent", url: undefined, target: { host: "paseo", workspaceId: "ws-a" } })], instanceId: "d1" });
    await settle();
    expect((await hub.batch(false)).notices).toEqual({ "ws-a": { path: "/w/a/doc.md", name: "doc.md" } }); // Folio title

    // A later Folio refresh that predates the notice keeps it.
    tether.push({ cursor: 1, folio: 2, intents: [], instanceId: "d1" });
    await settle();
    expect(Object.keys((await hub.batch(false)).notices)).toEqual(["ws-a"]);

    // Opening the document anywhere, e.g. from a reader link, records a newer open and clears it.
    tether.state.files = [entry("/w/a/doc.md", 50_500)];
    tether.push({ cursor: 1, folio: 3, intents: [], instanceId: "d1" });
    await settle();
    expect((await hub.batch(false)).notices).toEqual({});
    hub.stop();
  });

  test("opening an announced document clears its notice only after the tab acknowledgement", async () => {
    const tether = fakeTether();
    const hub = new Hub({ readerHost: async () => "test-host", tether: tether.connection });
    hub.start();
    tether.push({ cursor: 1, folio: 0, intents: [intent("a1", 1, { origin: "agent", url: undefined })], instanceId: "d1" });
    await settle();
    expect(Object.keys((await hub.batch(false)).notices)).toEqual(["ws-a"]);
    await hub.open("/w/a/doc.md", "ws-a");
    expect(tether.calls.at(-1)).toEqual({ path: "/control/hosts/paseo/launch", body: { path: "/w/a/doc.md", target: { host: "paseo", hostId: "test-host", workspaceId: "ws-a" } } });
    expect(Object.keys((await hub.batch(false)).notices)).toEqual(["ws-a"]);
    tether.push({ cursor: 2, folio: 0, intents: [intent("u1", 2)], instanceId: "d1" });
    await settle();
    await hub.ack(["u1"]);
    expect((await hub.batch(false)).notices).toEqual({});
    hub.stop();
  });

  test("a Folio launch acknowledgement clears matching notices without a Folio refresh", async () => {
    const tether = fakeTether();
    const hub = new Hub({ tether: tether.connection });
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
    const offered = await hub.batch(true);
    expect(Object.keys(offered.notices)).toHaveLength(3);
    const updates = nextBatch(hub, offered.revision);
    const reads = tether.sent(LIST).length;
    await hub.ack(["u1"]);
    expect((await updates).notices).toEqual({ "ws-c": { path: "/other.md", name: "other" } });
    expect(tether.sent(LIST)).toHaveLength(reads);
    expect(await hub.ack(["u1"])).toBe(0);
    hub.stop();
  });

  test("a delayed launch acknowledgement preserves a newer announcement of the same document", async () => {
    const tether = fakeTether();
    const hub = new Hub({ tether: tether.connection });
    hub.start();
    tether.push({ cursor: 2, folio: 0, intents: [intent("a1", 1, { origin: "agent" }), intent("u1", 2)], instanceId: "d1" });
    await settle();
    tether.push({ cursor: 3, folio: 0, intents: [intent("a2", 3, { origin: "agent" })], instanceId: "d1" });
    await settle();
    await hub.ack(["u1"]);
    expect((await hub.batch(false)).notices["ws-a"]?.path).toBe("/w/a/doc.md");
    hub.stop();
  });

  test("launch acknowledgement does not clear a different document ID at the same path", async () => {
    const tether = fakeTether(), hub = new Hub({ tether: tether.connection });
    const documentId = crypto.randomUUID();
    await hub.absorb(asBatch({ cursor: 2, folio: 0, intents: [
      intent("a1", 1, { origin: "agent", documentId }),
      intent("u1", 2, { documentId: crypto.randomUUID() }),
    ], instanceId: "d1" }));
    await hub.ack(["u1"]);
    expect((await hub.batch(false)).notices["ws-a"]?.documentId).toBe(documentId);
    hub.stop();
  });

  test("notices are withheld when buttons are off", async () => {
    const tether = fakeTether();
    const hub = new Hub({ tether: tether.connection, buttons: () => false });
    hub.start();
    tether.push({ cursor: 1, folio: 0, intents: [intent("a1", 1, { origin: "agent" })], instanceId: "d1" });
    await settle();
    expect((await hub.batch(false)).notices).toEqual({});
    hub.stop();
  });

  test("the reader-panel setting is read on every pump", async () => {
    let panels = false;
    const tether = fakeTether();
    const hub = new Hub({ tether: tether.connection, readerPanels: () => panels });
    expect((await hub.batch(false)).readerPanels).toBe(false);
    panels = true;
    expect((await hub.batch(false)).readerPanels).toBe(true);
    hub.stop();
  });

  test("a watch pushes the state at once, again on each change, and nothing once its signal ends", async () => {
    const tether = fakeTether();
    const hub = new Hub({ tether: tether.connection });
    hub.start();
    const pushed: PumpBatch[] = [];
    const controller = new AbortController();
    const watching = hub.watch(true, false, controller.signal, batch => { pushed.push(batch); });
    await settle();
    expect(pushed).toHaveLength(1);
    expect(pushed[0]!.intents).toEqual([]);
    // Nothing changed: nothing more is pushed.
    await settle();
    expect(pushed).toHaveLength(1);
    tether.push({ cursor: 1, folio: 0, intents: [intent("i2", 1)], instanceId: "d1" });
    await settle();
    // Offered once, in whichever push follows the change; it stays leased to this watch.
    expect(pushed.flatMap(batch => batch.intents.map(item => item.id))).toEqual(["i2"]);
    controller.abort();
    await watching;
    const count = pushed.length;
    tether.push({ cursor: 2, folio: 0, intents: [intent("i3", 2)], instanceId: "d1" });
    await settle();
    expect(pushed).toHaveLength(count);
    hub.stop();
  });

  test("a request no window carried out in time is dropped, and a restarted daemon resets the cursor", async () => {
    let now = 1_000;
    const tether = fakeTether();
    const hub = new Hub({ tether: tether.connection, now: () => now });
    hub.start();
    // Neither carries a ticket: a view URL and an agent chat. They wait while no client can open them.
    const chat = intent("chat", 5, { kind: "agent-chat", url: undefined, roleId: "paseo:role", documentId: crypto.randomUUID(), expiresAt: 2_000 });
    tether.push({ cursor: 5, folio: 0, intents: [intent("old", 4, { expiresAt: 2_000 }), chat], instanceId: "d1" });
    await settle();
    expect((await hub.batch(false)).intents).toEqual([]);
    now = 1_999;
    expect((await hub.batch(true, true)).intents.map(item => item.id)).toEqual(["old", "chat"]);
    // Leased but never opened: after the bound, a window that arrives later opens neither.
    now = 12_000;
    expect((await hub.batch(true, true)).intents).toEqual([]);
    // A restarted daemon numbers from 1 again: its first intent is taken, though d1 had reached 5.
    tether.push({ cursor: 1, folio: 0, intents: [intent("fresh", 1)], instanceId: "d2" });
    await settle();
    expect((await hub.batch(true)).intents.map(item => item.id)).toEqual(["fresh"]);
    hub.stop();
  });

  test("an outdated Tether is named plainly, and a stopped connection shows as stopped", async () => {
    const tether = fakeTether();
    const hub = new Hub({ tether: tether.connection });
    hub.start();
    tether.status({ connected: false, error: new TetherError("usage", "Unknown command."), stopped: true });
    expect((await hub.batch(false)).status).toMatchObject({ connected: false, stopped: true, error: expect.stringContaining("doesn't support Paseo") });
    hub.stop();
  });

  test("a plugin-reload usage error is shown as Tether said it", async () => {
    const tether = fakeTether();
    const hub = new Hub({ tether: tether.connection });
    hub.start();
    tether.status({ connected: false, error: new TetherError("usage", PASEO_PLUGIN_RELOAD), stopped: true });
    expect((await hub.batch(false)).status.error).toBe(PASEO_PLUGIN_RELOAD);
    hub.stop();
  });

  test("a failing Tether is reported in status", async () => {
    const tether = fakeTether();
    const hub = new Hub({ tether: tether.connection });
    hub.start();
    tether.status({ connected: false, error: new TetherError("tether_not_found", "Tether was not found."), stopped: false });
    expect((await hub.batch(false)).status).toEqual({ connected: false, tether: null, error: "Tether was not found." });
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
      await expect(run(["fail"])).rejects.toMatchObject({ code: "host_not_connected" });
      await expect(run(["garbage"])).rejects.toMatchObject({ code: "tether_output_invalid", message: expect.not.stringContaining("boom") });
    } finally {
      delete process.env.PASEO_TERMINAL_ID;
      await rm(root, { recursive: true, force: true });
    }
  });
});

test("Folio launch uses explicit workspace/user context and validates its result", async () => {
  const launch = { url: "http://127.0.0.1:1234/r/view-folio/" };
  const tether = fakeTether([], () => launch);
  const hub = new Hub({ readerHost: async () => "test-host", tether: tether.connection });
  expect(await hub.folioView("workspace-a")).toEqual(launch);
  expect(tether.calls).toEqual([{ path: "/control/recents/launch", body: { target: { host: "paseo", hostId: "test-host", workspaceId: "workspace-a" } } }]);
  const invalid = new Hub({ readerHost: async () => "test-host", tether: fakeTether([], () => ({ url: "invalid" })).connection });
  await expect(invalid.folioView("workspace-a")).rejects.toThrow();
  const unavailable = new Hub({ readerHost: async () => "test-host", tether: fakeTether([], () => { throw new Error("Tether unavailable"); }).connection });
  await expect(unavailable.folioView("workspace-a")).rejects.toThrow("Tether unavailable");
});

test("daemon identity changes clear held launches and notices even with equal Folio versions", async () => {
  const tether = fakeTether([entry("/old.md", 1)]);
  const hub = new Hub({ tether: tether.connection });
  await hub.absorb(asBatch({ cursor: 2, folio: 1, intents: [intent("old-user", 1), intent("old-agent", 2, { origin: "agent" })], instanceId: "old" }));
  expect((await hub.batch(true)).intents).toHaveLength(1);
  tether.state.files = [entry("/new.md", 1)];
  await hub.absorb(asBatch({ cursor: 0, folio: 1, intents: [], instanceId: "new" }));
  expect(await hub.batch(true)).toMatchObject({ folio: [{ path: "/new.md" }], notices: {}, intents: [], status: { tether: "new" } });
  hub.stop();
});

test("failed Folio refresh is retried at the same version", async () => {
  let fails = true;
  const tether = fakeTether([entry("/new.md", 1)], path => {
    if (path === LIST && fails) { fails = false; throw new Error("temporary failure"); }
  });
  const hub = new Hub({ tether: tether.connection });
  await expect(hub.absorb(asBatch({ cursor: 0, folio: 1, intents: [], instanceId: "daemon" }))).rejects.toThrow("temporary failure");
  await hub.absorb(asBatch({ cursor: 0, folio: 1, intents: [], instanceId: "daemon" }));
  expect((await hub.batch(false)).folio?.[0]?.path).toBe("/new.md");
  hub.stop();
});

test("failed acknowledgement retains the intent for deduplicated redelivery", async () => {
  let fails = true;
  const tether = fakeTether([], path => {
    if (path === ACK && fails) { fails = false; throw new Error("temporary failure"); }
  });
  const hub = new Hub({ tether: tether.connection });
  await hub.absorb(asBatch({ cursor: 1, folio: 1, intents: [intent("retry", 1)], instanceId: "daemon" }));
  await expect(hub.ack(["retry"])).rejects.toThrow("temporary failure");
  expect((await hub.batch(true)).intents.map(item => item.id)).toEqual(["retry"]);
  expect(await hub.ack(["retry"])).toBe(1);
  expect((await hub.batch(true)).intents).toEqual([]);
  hub.stop();
});

test("stop during workspace lookup prevents late intents and follow-up requests", async () => {
  const tether = fakeTether();
  let release!: (value: string) => void;
  const hub = new Hub({ tether: tether.connection });
  hub.attach({ terminalWorkspace: () => new Promise(resolve => { release = resolve; }) });
  const pending = hub.absorb(asBatch({ cursor: 1, folio: 1, intents: [intent("late", 1, { target: { terminalId: "t" } })], instanceId: "daemon" }));
  await settle();
  hub.stop();
  release("ws");
  await expect(pending).rejects.toThrow("connection changed");
  expect(tether.calls).toHaveLength(0);
  expect((await hub.batch(true)).intents).toEqual([]);
});


test("plugin launches carry the current Paseo host identity", async () => {
  let hostId = "first-host";
  const tether = fakeTether([], () => ({ url: "http://127.0.0.1:1234/r/view-folio/" }));
  const hub = new Hub({ readerHost: async () => hostId, agentChatHost: () => undefined, tether: tether.connection });
  try {
    await hub.folioView("workspace");
    hostId = "replacement-host";
    await hub.folioView("workspace");
    expect(tether.calls.map(call => call.body.target.hostId)).toEqual(["first-host", "replacement-host"]);
  } finally { hub.stop(); }
});

test("reader launch waits for verified identity and never caches a missing or invalid binding", async () => {
  const home = await mkdtemp("/tmp/tether-reader-host-");
  const tether = fakeTether();
  const transport = localTransport(tether.connection, () => readPaseoHostId(home));
  try {
    await expect(transport.open("/document.md", "workspace")).rejects.toThrow("identity is unavailable");
    await writeFile(join(home, "server-id"), "invalid host");
    await expect(transport.folio("workspace")).rejects.toThrow("identity is unavailable");
    expect(tether.calls).toEqual([]);
    await writeFile(join(home, "server-id"), "verified-host\n");
    await transport.open("/document.md", "workspace");
    expect(tether.calls).toEqual([{ path: "/control/hosts/paseo/launch", body: { path: "/document.md", target: { host: "paseo", hostId: "verified-host", workspaceId: "workspace" } } }]);
  } finally { await rm(home, { recursive: true, force: true }); }
});

test('agent documents come from a query for that agent alone, never the whole Folio', async () => {
  const role = { agentId: 'role', receiverId: 'paseo:current', name: 'Builder', icon: 'flame', colorSlot: 1, state: 'ready' };
  const tether = fakeTether([{ ...entry('/w/a.md', 1), id: 'doc-a', view: 'archive', hasConversation: true, agents: [role] }]);
  const hub = new Hub({ tether: tether.connection });
  try {
    expect((await hub.agentDocuments('current'))[0]).toMatchObject({ path: '/w/a.md', view: 'archive', hasConversation: true, agents: [{ agentId: 'role' }] });
    expect(tether.sent(LIST)).toEqual([{ view: 'all', sort: 'opened', agentId: 'paseo:current' }]);
    // A Folio change lists nothing for agents: the Go menu asks again only when it is open.
    hub.start(); tether.push({ cursor: 0, folio: 1, intents: [], instanceId: 'daemon' }); await settle();
    expect(tether.sent(LIST).filter(body => body.view === 'all')).toHaveLength(1);
  } finally { hub.stop(); }
});

test('which agents have documents comes from the stream, and only a change wakes clients', async () => {
  const tether = fakeTether();
  const hub = new Hub({ tether: tether.connection });
  const builder = { agentId: 'role', receiverId: 'paseo:a', name: 'Builder', icon: 'flame', colorSlot: 1 };
  try {
    hub.start();
    tether.push({ cursor: 0, folio: 0, intents: [], instanceId: 'daemon', goAgents: { 'paseo:a': builder } }); await settle();
    const first = await hub.batch(false);
    expect(first.goAgents).toEqual({ 'paseo:a': builder });
    tether.push({ cursor: 0, folio: 0, intents: [], instanceId: 'daemon', goAgents: { 'paseo:a': { ...builder } } }); await settle();
    expect((await hub.batch(false)).revision).toBe(first.revision);
    tether.push({ cursor: 0, folio: 0, intents: [], instanceId: 'daemon', goAgents: {} }); await settle();
    const changed = await hub.batch(false);
    expect(changed.revision).toBeGreaterThan(first.revision);
    expect(changed.goAgents).toEqual({});
  } finally { hub.stop(); }
});

test('a theme reaches Tether only when it changes, and again after Tether restarts', async () => {
  const tether = fakeTether();
  const hub = new Hub({ tether: tether.connection });
  const sent = () => tether.sent('/control/hosts/paseo/theme').map(body => [body.clientId, body.theme]);
  try {
    const revision = (await hub.batch(false)).folioRevision;
    await hub.theme('client', 'paseo-dark');
    await hub.theme('client', 'paseo-dark');
    expect(sent()).toEqual([['client', 'paseo-dark']]);
    await hub.theme('client', 'paseo-light');
    await hub.theme('other-client', null);
    await hub.theme('other-client', null);
    expect(sent()).toEqual([['client', 'paseo-dark'], ['client', 'paseo-light'], ['other-client', null]]);
    // A theme never re-lists anything.
    expect((await hub.batch(false)).folioRevision).toBe(revision);
    hub.start();
    tether.push({ cursor: 0, folio: 0, intents: [], instanceId: 'first' }); await settle();
    expect(sent()).toHaveLength(3);
    tether.push({ cursor: 0, folio: 0, intents: [], instanceId: 'restarted' }); await settle();
    expect(sent().slice(3)).toEqual([['client', 'paseo-light'], ['other-client', null]]);
  } finally { hub.stop(); }
});

test('asks for one agent share a list; a list that times out retries four times with growing waits, then says what to do', async () => {
  const waits: number[] = [];
  let lists = 0, release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const tether = fakeTether([entry('/w/a.md', 1)], async (path, body) => {
    if (path !== LIST) return;
    lists++;
    if (body.agentId === 'paseo:slow') { await gate; throw new TetherError('transport_unavailable', 'timed out'); }
    if (body.agentId === 'paseo:refused') throw new TetherError('permission_denied', 'Tether cannot access this document. Check file permissions.');
  });
  const hub = new Hub({ tether: tether.connection, sleep: async ms => { waits.push(ms); } });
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

test('a batch that fails is retried with growing waits, stops after five minutes of failure, and Reconnect starts it again', async () => {
  let clock = 0, failing = true;
  const waits: number[] = [];
  const unreachable = 'Tether could not be reached. Check the connection in plugin settings.';
  const tether = fakeTether([], path => { if (failing && path === LIST) throw new TetherError('daemon_unreachable', unreachable); });
  const hub = new Hub({ tether: tether.connection, now: () => clock, sleep: async ms => { waits.push(ms); clock += ms; } });
  try {
    hub.start();
    tether.push({ cursor: 0, folio: 1, intents: [], instanceId: 'daemon' }); await settle();
    expect(waits.slice(0, 8)).toEqual([500, 1000, 2000, 4000, 8000, 16000, 30000, 30000]);
    expect(clock).toBeGreaterThanOrEqual(5 * 60_000);
    expect(tether.sent(LIST)).toHaveLength(waits.length + 1);
    const stopped = await hub.batch(false);
    expect(stopped.status).toMatchObject({ connected: false, stopped: true, error: unreachable });
    const attempts = tether.calls.length;
    await settle();
    expect(tether.calls.length).toBe(attempts);
    // A person's Reconnect carries out the abandoned batch again, and restarts the connection too.
    failing = false;
    expect(hub.reconnect()).toBe(true);
    await settle();
    expect(tether.state.reconnects).toBe(1);
    expect((await hub.batch(false)).status).toEqual({ connected: true, tether: 'daemon', error: null });
    hub.reconnect();
    expect(tether.state.reconnects).toBe(2);
    hub.stop();
    expect(hub.reconnect()).toBe(false);
    expect(tether.state.reconnects).toBe(2);
  } finally { hub.stop(); }
});

test('a retry carries out only the newest batch', async () => {
  let fails = 1;
  const tether = fakeTether([], path => { if (path === LIST && fails-- > 0) throw new Error('temporary failure'); });
  let wake!: () => void;
  const hub = new Hub({ tether: tether.connection, sleep: () => new Promise(resolve => { wake = resolve; }) });
  try {
    hub.start();
    tether.push({ cursor: 1, folio: 1, intents: [intent('first', 1)], instanceId: 'daemon' }); await settle();
    expect((await hub.batch(false)).status.error).toBe('temporary failure');
    tether.push({ cursor: 2, folio: 2, intents: [intent('first', 1), intent('second', 2)], instanceId: 'daemon' });
    wake(); await settle();
    expect((await hub.batch(true)).intents.map(item => item.id)).toEqual(['first', 'second']);
    expect(tether.sent(LIST)).toHaveLength(2);
  } finally { hub.stop(); }
});

test('threads badge keeps workspace routing and requests the reader threads target', async () => {
  const tether = fakeTether();
  const transport = localTransport(tether.connection, async () => 'host');
  await transport.open('id:document', 'workspace', true);
  expect(tether.calls).toEqual([{ path: '/control/hosts/paseo/launch', body: { documentId: 'document', target: { host: 'paseo', hostId: 'host', workspaceId: 'workspace' }, openThreads: true } }]);
});

test('a stopped Go connection shows as stopped, so clients offer Reconnect even while the wait is healthy', async () => {
  let goStopped = false;
  const hub = new Hub({ tether: fakeTether().connection, goStopped: () => goStopped });
  try {
    expect((await hub.batch(false)).status.stopped).toBeUndefined();
    goStopped = true;
    expect((await hub.batch(false)).status).toMatchObject({ stopped: true, error: expect.stringContaining('Reconnect') });
  } finally { hub.stop(); }
});
