import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import contribute from "../integrations/paseo/index.server";
import { Hub } from "../integrations/paseo/server/hub";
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
  const hooks = new Map<string, (event: any) => any>();
  const cleanup = contribute({
    registerSettings: () => ({ read, subscribe: (listener: typeof update) => { update = listener; return () => {}; } }),
    handle: (contract: { name: string }, handler: (input: any) => Promise<unknown>) => handlers.set(contract.name, handler),
    before: (name: string, hook: (event: any) => any) => { hooks.set(name, hook); },
    on: () => () => {},
  } as unknown as Parameters<typeof contribute>[0]);
  cleanups.push(cleanup);
  const call = (name: string, input: any) => handlers.get(`tether.${name}`)!(input, { paseo: {} });
  const pump = (generation: string | null = null, revision = -1) => call("pump", { revision, generation, executor: true });
  const sessionEnv = (env: Record<string, string> = {}) => hooks.get("agent.session_open")!({ request: { env } }).env;
  return { call, pump, cleanup, sessionEnv, update: (state: unknown) => update(state) };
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
  expect(server.sessionEnv()).not.toHaveProperty("TETHER_PROFILE");
  expect(server.sessionEnv({ TETHER_PROFILE: "own" }).TETHER_PROFILE).toBe("own");
  server.update({ status: "ready", values: { ...values, profile: "named" } });
  await server.pump();
  expect(server.sessionEnv().TETHER_PROFILE).toBe("named");
  expect(server.sessionEnv({ TETHER_PROFILE: "own" }).TETHER_PROFILE).toBe("own");
  for (const profile of ["", "preview", "dev_1"]) expect(tetherSettings.schema.parse({ profile }).profile).toBe(profile);
  for (const profile of ["-dev", "a/b", "x".repeat(65)]) expect(tetherSettings.schema.safeParse({ profile }).success).toBe(false);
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
  expect((await server.pump()).connection).toBeNull();
  expect(start).not.toHaveBeenCalled();
});

test("old generations, mismatched settings and old bundles cannot launch", async () => {
  const server = setup();
  const first = await server.pump();
  await expect(server.call("folio-view", { ...values, profile: "other", generation: first.connection.generation })).rejects.toThrow("settings changed");
  server.update({ status: "ready", values: { ...values, profile: "other" } });
  for (const name of ["open", "pin", "ack", "theme", "folio-view"]) await expect(server.call(name, { generation: first.connection.generation })).rejects.toThrow("settings changed");
  await expect(server.call("open", {})).rejects.toThrow("Reload Paseo");
  const legacyStart = Date.now();
  expect(await server.call("pump", { revision: 999, executor: true })).toMatchObject({ connection: null, intents: [], status: { error: expect.stringContaining("Reload Paseo") } });
  expect(Date.now() - legacyStart).toBeGreaterThanOrEqual(900);
  const next = await server.pump(first.connection.generation, 999999);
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

test("while settings aren't ready, a pump that already has that state waits for a settings change instead of returning at once", async () => {
  const server = setup(async () => ({ status: "invalid" }));
  const first = await server.pump();
  expect(first.connection).toBeNull();
  let answered = false;
  const waiting = server.pump(null, first.revision).then(batch => { answered = true; return batch; });
  await Bun.sleep(50);
  expect(answered).toBe(false);
  server.update({ status: "ready", values });
  expect((await waiting).connection).not.toBeNull();
  await server.cleanup();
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
