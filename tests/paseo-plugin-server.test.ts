import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import contribute from "../integrations/paseo/index.server";
import { Hub } from "../integrations/paseo/server/hub";
import { TetherConnection } from "../integrations/paseo/server/connection";
import { createTurnHost } from "../integrations/paseo/server/turn-sdk";
import { documentMenuRpc, folioViewRpc, themeRpc, tetherSettings } from "../integrations/paseo/shared/contracts";

const values = { tetherPath: "", profile: "preview", buttons: true };
const launch = { url: "http://127.0.0.1:1/r/view-test/" };
let start: ReturnType<typeof spyOn<Hub, "start">>;
let mint: ReturnType<typeof spyOn<Hub, "folioView">>;
const cleanups: Array<() => void> = [];
beforeEach(() => {
  start = spyOn(Hub.prototype, "start").mockImplementation(() => {});
  mint = spyOn(Hub.prototype, "folioView").mockResolvedValue(launch);
});
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); start.mockRestore(); mint.mockRestore(); });

function setup(read: () => Promise<unknown> = async () => ({ status: "ready", values })) {
  const handlers = new Map<string, (input: any, context?: any) => Promise<any>>();
  let update!: (state: any) => void;
  const hooks = new Map<string, (event: any) => Promise<any>>();
  const hookDisposers: string[] = [];
  const cleanup = contribute({
    host: { id: "paseo-host", label: "Paseo" },
    paseo: {},
    registerSettings: () => ({ read, subscribe: (listener: typeof update) => { update = listener; return () => {}; } }),
    handle: (contract: { name: string }, handler: (input: any) => Promise<unknown>) => handlers.set(contract.name, handler),
    addHook: (name: string, hook: (event: any) => Promise<any>) => { hooks.set(name, hook); return () => { hookDisposers.push(name); }; },
  } as unknown as Parameters<typeof contribute>[0]);
  cleanups.push(cleanup);
  const call = (name: string, input: any) => handlers.get(`tether.${name}`)!(input, { paseo: {} });
  /** A client's subscription, called as Paseo calls it: a context whose `push` records each event and whose `signal` ends it. */
  const subscribe = (name: string, input: any) => {
    const controller = new AbortController();
    const events: any[] = [];
    const waiters: Array<() => void> = [];
    const context = { paseo: {}, signal: controller.signal, push: async (event: unknown) => { events.push(event); for (const wake of waiters.splice(0)) wake(); } };
    const done = handlers.get(`tether.${name}`)!(input, context);
    /** Resolves with the `count`th event. */
    const event = async (count: number) => { while (events.length < count) await new Promise<void>(resolve => waiters.push(resolve)); return events[count - 1]; };
    return { events, event, done, close: () => controller.abort() };
  };
  /** The state a new client subscription receives first; the subscription then ends. */
  const pump = async () => {
    const subscription = subscribe("events", { executor: true, agentChat: false });
    const first = await subscription.event(1);
    subscription.close();
    await subscription.done;
    return first;
  };
  const sessionEnv = async (env: Record<string, string> = {}) => (await hooks.get("agent.open.before")!({ request: { env } })).env;
  return { call, subscribe, pump, cleanup, sessionEnv, hooks, hookDisposers, update: (state: unknown) => update(state) };
}

test("bootstrap waits for settings, returns a generation and accepts valid defaults", async () => {
  let resolve!: (value: unknown) => void;
  const server = setup(() => new Promise(done => { resolve = done; }));
  const pending = server.pump();
  expect(start).not.toHaveBeenCalled();
  const defaults = tetherSettings.schema.parse({});
  resolve({ status: "ready", values: defaults });
  const { connection } = await pending;
  // An empty profile follows Tether's recorded default; it is still the connection's one identity.
  expect(connection).toMatchObject({ tetherPath: "", profile: "" });
  const input = { ...defaults, generation: connection.generation, workspaceId: "w" };
  expect(folioViewRpc.input.parse(input)).toMatchObject({ profile: "" });
  expect(themeRpc.input.parse({ ...input, clientId: crypto.randomUUID(), theme: null })).toMatchObject({ profile: "" });
  expect(await server.call("folio-view", input)).toEqual(launch);
  await expect(server.call("folio-view", { ...input, profile: "preview" })).rejects.toThrow("settings changed");
});

test("agent sessions get the plugin's profile only when the settings name one", async () => {
  const server = setup(async () => ({ status: "ready", values: tetherSettings.schema.parse({}) }));
  await server.pump();
  expect(await server.sessionEnv()).not.toHaveProperty("TETHER_PROFILE");
  expect((await server.sessionEnv({ TETHER_PROFILE: "own" })).TETHER_PROFILE).toBe("own");
  server.update({ status: "ready", values: { ...values, profile: "named" } });
  await server.pump();
  expect((await server.sessionEnv()).TETHER_PROFILE).toBe("named");
  expect((await server.sessionEnv({ TETHER_PROFILE: "own" })).TETHER_PROFILE).toBe("own");
  for (const profile of ["", "preview", "dev_1"]) expect(tetherSettings.schema.parse({ profile }).profile).toBe(profile);
  for (const profile of ["-dev", "a/b", "x".repeat(65)]) expect(tetherSettings.schema.safeParse({ profile }).success).toBe(false);
});

test("registers canonical 0.23+ lifecycle hooks via addHook and disposes all of them", async () => {
  const server = setup();
  const expected = [
    "agent.archive.after",
    "agent.create.after",
    "agent.open.before",
    "agent.permission.after",
    "agent.permission.before",
    "agent.turn.after",
    "agent.turn.before",
    "workspace.archive.after",
    "workspace.create.after",
  ];
  expect([...server.hooks.keys()].sort()).toEqual(expected);
  await server.cleanup();
  expect([...server.hookDisposers].sort()).toEqual(expected);
});

test("createTurnHost adapts server.paseo and server.host, handles nullable workspace projectId, and leaves server.paseo open on close", async () => {
  let disposed = false;
  const paseo = {
    dispose: async () => { disposed = true; },
    agents: {
      list: async () => ({
        entries: [
          { agent: { id: "a1", title: "Builder", workspaceId: "w1", provider: "codex", model: "gpt-5" } },
          { agent: { id: "a2", title: "", workspaceId: "w2", provider: "codex", model: null } },
        ],
        pageInfo: { hasMore: false, nextCursor: null },
      }),
      ref: () => { throw new Error("unused"); },
    },
    workspaces: {
      list: async () => ({
        entries: [
          { id: "w1", projectId: "proj-1" },
          { id: "w2", projectId: null },
        ],
        pageInfo: { hasMore: false, nextCursor: null },
      }),
      ref: () => { throw new Error("unused"); },
    },
  } as unknown as Parameters<typeof createTurnHost>[0];
  expect(() => createTurnHost(paseo, { id: "invalid host" })).toThrow("identity is unavailable");
  const host = createTurnHost(paseo, { id: "paseo-host" }, "/tmp/paseo-home");
  expect(host.hostId).toBe("paseo-host");
  expect(host.home).toBe("/tmp/paseo-home");
  expect(await host.inventory!()).toEqual({
    agents: [
      { id: "paseo:a1", name: "Builder", workspaceId: "w1", projectId: "proj-1", canCreate: true },
      { id: "paseo:a2", name: "a2", workspaceId: "w2", projectId: undefined, canCreate: false },
    ],
    workspaces: [{ id: "w1", projectId: "proj-1" }],
  });
  await host.close();
  expect(disposed).toBe(false);
});

test("native Folio open and pin RPCs preserve UUID identity instead of substituting the displayed path", async () => {
  const open = spyOn(Hub.prototype,"open").mockResolvedValue(), pin = spyOn(Hub.prototype,"pin").mockResolvedValue();
  try {
    const server = setup(), {connection} = await server.pump(), documentId = crypto.randomUUID();
    for (const openThreads of [undefined, false, true]) {
      await server.call("open", { generation: connection.generation, documentId, path: "/same/document.md", workspaceId: "workspace",
        ...(openThreads === undefined ? {} : { openThreads }) });
    }
    await server.call("pin",{generation:connection.generation,documentId,path:"/same/document.md",pinned:true});
    expect(open.mock.calls).toEqual([
      [`id:${documentId}`, "workspace", undefined],
      [`id:${documentId}`, "workspace", false],
      [`id:${documentId}`, "workspace", true],
    ]);
    expect(pin).toHaveBeenCalledWith(`id:${documentId}`,true);
  } finally { open.mockRestore(); pin.mockRestore(); }
});

test("failed and invalid settings publish unavailable state and reject every mutation", async () => {
  for (const read of [async () => { throw new Error("read failed"); }, async () => ({ status: "invalid" })]) {
    const server = setup(read);
    expect(await server.pump()).toMatchObject({ connection: null, folio: null, notices: {}, intents: [] });
    for (const name of ["open", "pin", "ack", "theme", "folio-view"]) await expect(server.call(name, { generation: "old" })).rejects.toThrow("settings are unavailable");
  }
  expect(start).not.toHaveBeenCalled();
  expect(mint).not.toHaveBeenCalled();
});

test("button updates preserve generation, invalidation clears it, and recovery restarts", async () => {
  const server = setup();
  const first = await server.pump();
  server.update({ status: "ready", values: { ...values, buttons: false } });
  expect(await server.pump()).toMatchObject({ connection: first.connection, buttons: false });
  expect(start).toHaveBeenCalledTimes(1);
  server.update({ status: "invalid" });
  expect((await server.pump()).connection).toBeNull();
  server.update({ status: "ready", values });
  expect((await server.pump()).connection.generation).not.toBe(first.connection.generation);
  expect(start).toHaveBeenCalledTimes(2);
});

test("subscription wins over a late initial read without waiting for it", async () => {
  let resolve!: (value: unknown) => void;
  const server = setup(() => new Promise(done => { resolve = done; }));
  server.update({ status: "ready", values: { ...values, profile: "new" } });
  expect((await server.pump()).connection.profile).toBe("new");
  resolve({ status: "ready", values });
  await Promise.resolve();
  expect((await server.pump()).connection.profile).toBe("new");
  expect(start).toHaveBeenCalledTimes(1);
});

test("cleanup during initial read never starts a Hub", async () => {
  let resolve!: (value: unknown) => void;
  const server = setup(() => new Promise(done => { resolve = done; }));
  server.cleanup();
  resolve({ status: "ready", values });
  // A stopped plugin's subscription ends without pushing anything.
  const subscription = server.subscribe("events", { executor: true, agentChat: false });
  await subscription.done;
  expect(subscription.events).toEqual([]);
  expect(start).not.toHaveBeenCalled();
});

test("old generations, mismatched settings and old bundles cannot launch", async () => {
  const server = setup();
  const first = await server.pump();
  await expect(server.call("folio-view", { ...values, profile: "other", generation: first.connection.generation })).rejects.toThrow("settings changed");
  server.update({ status: "ready", values: { ...values, profile: "other" } });
  for (const name of ["open", "pin", "ack", "theme", "folio-view"]) await expect(server.call(name, { generation: first.connection.generation })).rejects.toThrow("settings changed");
  await expect(server.call("open", {})).rejects.toThrow("Reload Paseo");
  const next = await server.pump();
  expect(next.connection.profile).toBe("other");
  expect(mint).not.toHaveBeenCalled();
});

test("a pending launch cannot deliver an old-profile view after switching", async () => {
  let resolve!: (value: typeof launch) => void;
  mint.mockImplementation(() => new Promise(done => { resolve = done; }));
  const server = setup();
  const first = await server.pump();
  const pending = server.call("folio-view", { ...values, generation: first.connection.generation, workspaceId: "w" });
  await Promise.resolve();
  server.update({ status: "ready", values: { ...values, profile: "other" } });
  resolve(launch);
  await expect(pending).rejects.toThrow("may already have completed");
});


test("document menu RPC accepts only the retained Folio actions with UUID scope", async () => {
  const input = { generation: 'generation', workspaceId: 'workspace', documentId: crypto.randomUUID() };
  for (const action of ['copy-path', 'reveal', 'default', 'locate', 'archive', 'restore', 'remove-entry'] as const) expect(documentMenuRpc.input.parse({ ...input, action }).action).toBe(action);
  for (const action of ['pin', 'export', 'delete-conversation', 'trash', 'delete', '__proto__']) expect(documentMenuRpc.input.safeParse({ ...input, action }).success).toBe(false);
  expect(documentMenuRpc.input.safeParse({ ...input, action: 'locate', target: '/unregistered.md' }).success).toBe(false);
  expect(documentMenuRpc.input.safeParse({ ...input, action: 'archive', documentId: undefined, path: '/unregistered.md' }).success).toBe(false);
  const server = setup();
  await expect(server.call('document-menu', { ...input, action: 'trash' })).rejects.toThrow();
  await expect(server.call('document-menu', { ...input, action: 'archive' })).rejects.toThrow('settings changed');
});

test("while settings aren't ready, a subscription says so once and pushes again only when they change", async () => {
  const server = setup(async () => ({ status: "invalid" }));
  const subscription = server.subscribe("events", { executor: true, agentChat: false });
  expect((await subscription.event(1)).connection).toBeNull();
  await Bun.sleep(50);
  expect(subscription.events).toHaveLength(1);
  server.update({ status: "ready", values });
  expect((await subscription.event(2)).connection).not.toBeNull();
  subscription.close();
  await subscription.done;
  await server.cleanup();
});

test("a composer's chat subscription is told at once, on each change of its own chat, and with null on a new stream", async () => {
  // The plugin's connection, as its stream would tell it: `emit` stands for the stream's chat events.
  let emit: (change: unknown) => void = () => {};
  const original = TetherConnection.prototype.on;
  const on = spyOn(TetherConnection.prototype, "on").mockImplementation(function (this: TetherConnection, name: string, listener: (value: any) => void) {
    if (name !== "chat") return original.call(this, name as any, listener);
    emit = listener;
    return () => { emit = () => {}; };
  } as any);
  try {
    const server = setup();
    const { connection } = await server.pump();
    await expect(server.subscribe("chat-events", { generation: "old", host: "h", agent: "a" }).done).rejects.toThrow("Reload Paseo");
    const chat = server.subscribe("chat-events", { generation: connection.generation, host: "h", agent: "a" });
    expect(await chat.event(1)).toEqual({ revision: null });
    emit({ host: "h", agent: "other", revision: "x1" });
    emit({ host: "h", agent: "a", revision: "r2" });
    expect(await chat.event(2)).toEqual({ revision: "r2" });
    emit(null);
    expect(await chat.event(3)).toEqual({ revision: null });
    expect(chat.events).toHaveLength(3);
    chat.close();
    await chat.done;
    // Closed, it hears nothing more.
    emit({ host: "h", agent: "a", revision: "r3" });
    expect(chat.events).toHaveLength(3);
  } finally { on.mockRestore(); }
});

test("the service RPC names each cause from a stand-in tether, and Start and Restart run their commands", async () => {
  const { mkdtemp, writeFile, readFile, rm, chmod } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const directory = await mkdtemp("/tmp/tether-service-rpc-");
  try {
    const tether = join(directory, "tether");
    // `daemon status` answers from the state file; `daemon start` and `restart` leave it running.
    await writeFile(tether, `#!/bin/sh
dir=$(dirname "$0"); echo "$*" >> "$dir/calls"
answer() { echo "{\\"protocol\\":1,\\"ok\\":true,\\"command\\":\\"daemon.$1\\",\\"data\\":$2}"; }
case "$2" in start|restart) echo running > "$dir/state"; answer "$2" '{"running":true}'; exit 0;; esac
case "$(cat "$dir/state")" in
  quit) answer status '{"running":false,"quit":true}';;
  stopped) answer status '{"running":false,"quit":false}';;
  busy) answer status '{"running":true,"controlIssue":{"code":"control_failed"}}';;
  hung) echo '{"protocol":1,"ok":false,"command":"daemon.status","error":{"code":"daemon_unreachable","message":"x"}}'; exit 1;;
  running) answer status '{"running":true}';;
  *) echo 'not json';;
esac
`);
    await chmod(tether, 0o755);
    const server = setup(async () => ({ status: "ready", values: { ...values, tetherPath: tether } }));
    const { connection } = await server.pump();
    const cause = async (state: string, action = "status") => {
      await writeFile(join(directory, "state"), state);
      return (await server.call("service", { action, generation: connection.generation })).cause;
    };
    expect(await cause("quit")).toBe("quit");
    expect(await cause("hung")).toBe("unresponsive");
    expect(await cause("busy")).toBe("unresponsive");
    expect(await cause("running")).toBe("running");
    // A stopped service that wasn't quit, or an answer that can't be read, can't be told from a passing outage.
    expect(await cause("stopped")).toBe("unknown");
    expect(await cause("broken")).toBe("unknown");
    await writeFile(join(directory, "calls"), "");
    expect(await cause("quit", "start")).toBe("running");
    expect(await cause("hung", "restart")).toBe("running");
    // Start and Restart each run their command, then say how Tether is. A started Tether also wakes the plugin's connection,
    // whose `paseo turn-connection` may land anywhere among these; it isn't what this checks.
    const calls = (await readFile(join(directory, "calls"), "utf8")).trim().split("\n");
    expect(calls.filter(call => call.startsWith("daemon "))).toEqual(["daemon start", "daemon status", "daemon restart", "daemon status"]);
    expect(calls.filter(call => !call.startsWith("daemon ")).every(call => call.startsWith("paseo turn-connection"))).toBe(true);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
