import { afterEach, expect, test } from "bun:test";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { TetherConnection } from "../integrations/paseo/server/connection";
import { TetherError } from "../integrations/paseo/server/errors";
import { createTetherRunner, type TetherRunner } from "../integrations/paseo/server/tether-cli";
import { Hub } from "../integrations/paseo/server/hub";
import { runChat } from "../integrations/paseo/chat/server";
import { PASEO_PLUGIN_RELOAD, PASEO_PLUGIN_VERSION } from "../integrations/paseo/shared/plugin-version";
import { createDaemon } from "../src/server/server";
import { readControlToken, resolveConfig } from "../src/server/config";

const cleanup: Array<() => unknown> = [];
afterEach(async () => { for (const step of cleanup.splice(0).reverse()) await step(); });
const until = async (check: () => boolean, ms = 3000) => {
  const deadline = Date.now() + ms;
  while (!check()) { if (Date.now() > deadline) throw new Error("deadline"); await Bun.sleep(5); }
};

type Seen = { method: string; path: string; port: number; body?: any };
/** A service with Tether's event route and command routes, recording each request and the client port it came from. */
function fakeService(options: { events?: () => Response; answer?: (path: string, body: any) => Promise<Response> | Response } = {}) {
  const seen: Seen[] = [];
  const streams: ReadableStreamDefaultController<Uint8Array>[] = [];
  const encoder = new TextEncoder();
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0, idleTimeout: 0,
    async fetch(request, server) {
      const url = new URL(request.url);
      const port = server.requestIP(request)!.port;
      if (request.method === "GET") {
        seen.push({ method: "GET", path: url.pathname + url.search, port });
        if (options.events) return options.events();
        return new Response(new ReadableStream<Uint8Array>({ start: controller => { streams.push(controller); controller.enqueue(encoder.encode(": open\n\n")); } }), { headers: { "content-type": "text/event-stream" } });
      }
      const body = await request.json();
      seen.push({ method: "POST", path: url.pathname, port, body });
      return options.answer ? options.answer(url.pathname, body) : Response.json({ ok: true });
    },
  });
  cleanup.push(() => server.stop(true));
  const write = (text: string) => { for (const stream of streams) stream.enqueue(encoder.encode(text)); };
  return {
    origin: `http://127.0.0.1:${server.port}`, seen, streams,
    push: (event: string, data: unknown) => write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`),
    heartbeat: () => write(": heartbeat\n\n"),
    endStreams: () => { for (const stream of streams.splice(0)) stream.close(); },
  };
}

function connection(run: TetherRunner, options: Partial<ConstructorParameters<typeof TetherConnection>[2]> = {}) {
  const lifetime = new AbortController();
  cleanup.push(() => lifetime.abort());
  return new TetherConnection(run, lifetime.signal, { hostId: async () => "host-1", ...options });
}
const batch = (instanceId = "instance-1") => ({ cursor: 0, folio: 1, intents: [], instanceId, goAgents: {}, agentChatHost: null });

test("one event stream and keep-alive POSTs carry the plugin; an idle hour starts no process", async () => {
  const service = fakeService({ answer: path => Response.json(path === "/control/folio/list" ? { files: [] } : { acknowledged: 0 }) });
  const runs: string[][] = [];
  const tether = connection(async args => { runs.push(args); return { origin: service.origin }; });
  const hub = new Hub({ tether });
  hub.start();
  await until(() => tether.current().connected);
  // The renderer's subscription stays open throughout, as it does.
  const watching = new AbortController();
  const pushed: unknown[] = [];
  const watch = hub.watch(false, false, watching.signal, value => { pushed.push(value); });
  service.push("host", batch());
  await until(() => service.seen.some(request => request.path === "/control/folio/list"));
  for (let index = 0; index < 5; index++) await tether.request("/control/hosts/paseo/ack", { ids: [] });
  // An hour of quiet: a heartbeat every 15 s and the same state re-sent.
  for (let minute = 0; minute < 60; minute++) {
    for (let beat = 0; beat < 4; beat++) service.heartbeat();
    service.push("host", batch());
    await Bun.sleep(0);
  }
  await Bun.sleep(20);
  expect(pushed.length).toBeGreaterThan(0);
  watching.abort();
  await watch;
  expect(runs).toEqual([["paseo", "turn-connection"]]);
  const streams = service.seen.filter(request => request.method === "GET");
  expect(streams).toHaveLength(1);
  expect(streams[0]!.path).toBe(`/control/hosts/paseo/events?hostId=host-1&plugin=${PASEO_PLUGIN_VERSION}&instance=${tether.instance}`);
  const posts = service.seen.filter(request => request.method === "POST");
  expect(posts.map(request => request.path)).toEqual(["/control/folio/list", ...Array(5).fill("/control/hosts/paseo/ack")]);
  // Commands share one kept-alive socket, separate from the stream's.
  expect(new Set(posts.map(request => request.port)).size).toBe(1);
  expect(posts[0]!.port).not.toBe(streams[0]!.port);
  hub.stop();
});

test("reconnects wait 0.5 s growing to 30 s, stop after five minutes, and restart on a person's action", async () => {
  let clock = 0, runs = 0;
  const sleeps: number[] = [];
  const tether = connection(async () => { runs++; throw new TetherError("daemon_unreachable", "x"); },
    { now: () => clock, sleep: async ms => { sleeps.push(ms); clock += ms; } });
  tether.start();
  await until(() => tether.current().stopped);
  expect(sleeps.slice(0, 8)).toEqual([500, 1000, 2000, 4000, 8000, 16000, 30000, 30000]);
  expect(clock).toBeGreaterThanOrEqual(300_000);
  expect(clock - sleeps.at(-1)!).toBeLessThan(300_000);
  expect(tether.current().error?.code).toBe("daemon_unreachable");
  const before = runs;
  expect(tether.reconnect()).toBe(true);
  await until(() => runs > before);
});

test("a person's action cuts a backoff short, and a dropped stream finds the service again", async () => {
  const service = fakeService();
  let runs = 0, fail = false;
  const naps: AbortSignal[] = [];
  const tether = connection(async () => { runs++; if (fail) throw new TetherError("daemon_unreachable", "x"); return { origin: service.origin }; },
    { sleep: (_ms, signal) => new Promise(resolve => { naps.push(signal); signal.addEventListener("abort", () => resolve(), { once: true }); }) });
  tether.start();
  await until(() => tether.current().connected);
  fail = true;
  service.endStreams();
  await until(() => naps.length === 1);
  expect(tether.current()).toMatchObject({ connected: false, stopped: false });
  fail = false;
  expect(tether.reconnect()).toBe(false); // Still retrying: the action only ends the wait.
  await until(() => tether.current().connected);
  expect(runs).toBe(2);
  expect(service.seen.filter(request => request.method === "GET")).toHaveLength(2);
});

test("a quit Tether, a missing command or a version mismatch stops at once, without retrying", async () => {
  for (const code of ["daemon_stopped", "profile_missing", "tether_not_found", "usage"]) {
    let runs = 0;
    const tether = connection(async () => { runs++; throw new TetherError(code, "x"); }, { sleep: async () => {} });
    tether.start();
    await until(() => tether.current().stopped);
    expect(runs).toBe(1);
    expect(tether.current().error?.code).toBe(code);
  }
});

test("every coded failure reads as the CLI's envelope read before", async () => {
  const root = await mkdtemp("/tmp/tether-connection-test-");
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const binary = join(root, "command");
  await writeFile(binary, `#!${process.execPath}\nconst [code, message] = process.argv.slice(2); console.log(JSON.stringify({ protocol: 1, ok: false, error: { code, message } })); process.exit(1);`, { mode: 0o755 });
  const cli = createTetherRunner({ binary: () => binary, profile: () => "test" });
  const codes = ["daemon_stopped", "profile_missing", "chat_state", "usage", "host_not_connected", "daemon_unreachable", "daemon_start_timeout",
    "file_not_found", "path_not_found", "permission_denied", "tether_failed", "transport_unavailable", "something_new"];
  const service = fakeService({ answer: (_path, body) => Response.json({ error: { code: body.code, message: body.message } }, { status: 409 }) });
  const tether = connection(async () => ({ origin: service.origin }));
  tether.start();
  await until(() => tether.current().connected);
  for (const [code, message] of [...codes.map(code => [code, "the service's own words"]), ["usage", PASEO_PLUGIN_RELOAD]]) {
    const before = await cli([code!, message!]).catch(error => error) as TetherError;
    const now = await tether.request("/control/anything", { code, message }).catch(error => error) as TetherError;
    expect({ code: now.code, message: now.message }).toEqual({ code: before.code, message: before.message });
  }
  // A request the service doesn't answer in time may have applied, as a CLI timing out on the service said.
  const slow = fakeService({ answer: async () => { await Bun.sleep(200); return Response.json({}); } });
  const late = connection(async () => ({ origin: slow.origin }));
  late.start();
  await until(() => late.current().connected);
  const timeout = await late.request("/control/x", {}, { timeoutMs: 20 }).catch(error => error) as TetherError;
  const cliTimeout = await cli(["transport_unavailable", "x"]).catch(error => error) as TetherError;
  expect({ code: timeout.code, message: timeout.message }).toEqual({ code: cliTimeout.code, message: cliTimeout.message });
});

test("an older plugin is told to reload, and an older Tether to update", async () => {
  const cases = [
    { status: 409, error: { code: "usage", message: PASEO_PLUGIN_RELOAD }, shown: PASEO_PLUGIN_RELOAD },
    // An older service has no event route.
    { status: 404, error: { code: "not_found", message: "Not found." }, shown: "This Tether version doesn't support Paseo. Update Tether, or set a newer tether command in settings." },
  ];
  for (const { status, error, shown } of cases) {
    const service = fakeService({ events: () => Response.json({ error }, { status }) });
    const tether = connection(async () => ({ origin: service.origin }), { sleep: async () => {} });
    const hub = new Hub({ tether });
    hub.start();
    await until(() => tether.current().stopped);
    expect(hub.batch(false).status).toMatchObject({ connected: false, error: shown, stopped: true });
    hub.stop();
  }
  // An older Tether's CLI has no `paseo turn-connection`; it answers `usage` before any stream.
  const tether = connection(async () => { throw new TetherError("usage", "This Tether command is unsupported. Update Tether and reload the plugin."); });
  const hub = new Hub({ tether });
  hub.start();
  await until(() => tether.current().stopped);
  expect(hub.batch(false).status.error).toBe(cases[1]!.shown);
  hub.stop();
});

test("the stream's chat changes reach `chat` listeners, and each new stream announces null, so composers read again", async () => {
  const service = fakeService();
  const tether = connection(async () => ({ origin: service.origin }), { sleep: async () => {} });
  const changes: unknown[] = [];
  tether.on("chat", change => changes.push(change));
  tether.start();
  await until(() => tether.current().connected);
  expect(changes).toEqual([null]);
  service.push("chat", { host: "h", agent: "other", revision: "x2" });
  service.push("chat", { host: "h", agent: "a", revision: "r2" });
  await until(() => changes.length === 3);
  expect(changes.slice(1)).toEqual([{ host: "h", agent: "other", revision: "x2" }, { host: "h", agent: "a", revision: "r2" }]);
  // A listener that joins later hears no replay of an earlier change.
  const late: unknown[] = [];
  tether.on("chat", change => late.push(change));
  expect(late).toEqual([]);
  service.endStreams();
  await until(() => changes.length === 4);
  expect(changes[3]).toBeNull();
  expect(late).toEqual([null]);
  // Hearing of a change asks Tether nothing; the composer reads.
  expect(service.seen.filter(request => request.method === "POST")).toEqual([]);
});

test("the service's stream refuses another plugin version, pushes opens and the agent-chat host, and forgets that host when it closes", async () => {
  const root = await realpath(await mkdtemp("/tmp/tether-connection-daemon-"));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "one.md");
  await writeFile(path, "# One\n");
  const config = resolveConfig({ profile: "test", runtimeDir: join(root, "runtime"), configDir: join(root, "config") });
  const daemon = createDaemon({ config, startupGraceMs: 600_000 });
  cleanup.push(() => daemon.stop());
  await daemon.ready;
  const credential = process.platform === "linux" ? { credentialPath: config.controlPath } : {};
  // Where the service checks no account (Linux), every control request carries its token, as the plugin's does.
  const token = await readControlToken(config);
  const authorization: Record<string, string> = token ? { authorization: `Bearer ${token}` } : {};
  const old = await fetch(`${daemon.origin}/control/hosts/paseo/events?hostId=host&plugin=2`, { headers: authorization });
  expect(old.status).toBe(409);
  expect((await old.json() as any).error).toMatchObject({ code: "usage", message: PASEO_PLUGIN_RELOAD });

  const lifetime = new AbortController();
  const tether = new TetherConnection(async () => ({ origin: daemon.origin, ...credential }), lifetime.signal, { hostId: async () => "host" });
  const batches: any[] = [];
  tether.on("host", value => batches.push(value));
  tether.start();
  await until(() => batches.length > 0);
  expect(batches.at(-1)).toMatchObject({ intents: [], agentChatHost: null });
  await tether.request("/control/hosts/paseo/launch", { path, target: { host: "paseo", hostId: "host", workspaceId: "w1" }, openThreads: true });
  await until(() => batches.at(-1).intents.length === 1);
  expect(batches.at(-1).intents[0]).toMatchObject({ kind: "document", origin: "user", path, target: { workspaceId: "w1" } });
  expect(batches.at(-1).intents[0].url).toEndWith("#tether-threads");
  await tether.request("/control/hosts/paseo/agent-chat-host", { instance: tether.instance, agentChatHost: "host" });
  await until(() => batches.at(-1).agentChatHost === "host");
  lifetime.abort();
  await until(() => !tether.current().connected);
  // The next connection starts with no agent-chat host.
  const next = new AbortController();
  cleanup.push(() => next.abort());
  const again = new TetherConnection(async () => ({ origin: daemon.origin, ...credential }), next.signal, { hostId: async () => "host" });
  const fresh: any[] = [];
  again.on("host", value => fresh.push(value));
  again.start();
  await until(() => fresh.length > 0);
  expect(fresh[0].agentChatHost).toBeNull();
}, 20_000);

test("a composer's wait from an older view is refused without asking Tether", async () => {
  const service = fakeService();
  const tether = connection(async () => ({ origin: service.origin }));
  tether.start();
  await until(() => tether.current().connected);
  await expect(runChat(tether, { generation: "g", host: "h", agent: "a", operation: { kind: "wait", after: "r1" } } as any)).rejects.toThrow("Reload Paseo");
  expect(service.seen.filter(request => request.method === "POST")).toEqual([]);
});

test("a request learns at once that Tether is quit; only a person's action starts it, and automatic requests don't restart the connection", async () => {
  let quit = true;
  const runs: string[][] = [];
  const service = fakeService();
  const tether = connection(async args => {
    runs.push(args);
    if (args.includes("--start")) quit = false;
    if (quit) throw new TetherError("daemon_stopped", "x");
    return { origin: service.origin };
  }, { sleep: async () => {} });
  tether.start();
  await until(() => tether.current().stopped);
  const began = Date.now();
  expect(await tether.request("/control/hosts/paseo/ack", { ids: [] }).catch(error => error.code)).toBe("daemon_stopped");
  expect(Date.now() - began).toBeLessThan(1000);
  expect(runs).toEqual([["paseo", "turn-connection"]]);
  await tether.request("/control/hosts/paseo/launch", {}, { person: true });
  expect(runs).toEqual([["paseo", "turn-connection"], ["paseo", "turn-connection", "--start"]]);
  // A caller that gives up stops waiting for a connection under way.
  const pending = connection(() => new Promise(() => {}));
  pending.start();
  const waited = Date.now();
  expect(await pending.request("/control/x", {}, { signal: AbortSignal.timeout(50) }).catch(error => error.code)).toBe("tether_cancelled");
  expect(Date.now() - waited).toBeLessThan(1000);
});

test("two plugin instances on one service each keep their own agent-chat host, without contending", async () => {
  const root = await realpath(await mkdtemp("/tmp/tether-connection-two-"));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const config = resolveConfig({ profile: "test", runtimeDir: join(root, "runtime"), configDir: join(root, "config") });
  const daemon = createDaemon({ config, startupGraceMs: 600_000 });
  cleanup.push(() => daemon.stop());
  await daemon.ready;
  const credential = process.platform === "linux" ? { credentialPath: config.controlPath } : {};
  const pair = (hostId: string) => {
    const lifetime = new AbortController();
    cleanup.push(() => lifetime.abort());
    const tether = new TetherConnection(async () => ({ origin: daemon.origin, ...credential }), lifetime.signal, { hostId: async () => hostId });
    const announced: unknown[] = [], batches: any[] = [];
    const request = tether.request.bind(tether);
    tether.request = ((path: string, body: any, options?: any) => { if (path.endsWith("/agent-chat-host")) announced.push(body.agentChatHost); return request(path, body, options); }) as typeof tether.request;
    tether.on("host", value => batches.push(value));
    const hub = new Hub({ tether, agentChatHost: () => hostId });
    hub.start();
    cleanup.push(() => hub.stop());
    /** A client's subscription that shows an agent chat, open until the test ends. */
    const showChat = () => { const watching = new AbortController(); cleanup.push(() => watching.abort()); void hub.watch(false, true, watching.signal, () => {}); };
    return { tether, hub, announced, batches, showChat };
  };
  const a = pair("host-a"), b = pair("host-b");
  await until(() => a.batches.length > 0 && b.batches.length > 0);
  a.showChat();
  await until(() => a.batches.at(-1).agentChatHost === "host-a");
  b.showChat();
  await until(() => b.batches.at(-1).agentChatHost === "host-b");
  await Bun.sleep(300);
  expect(a.batches.at(-1).agentChatHost).toBe("host-a");
  expect(a.announced).toEqual(["host-a"]);
  expect(b.announced).toEqual(["host-b"]);
  // Opening the stream from a page is refused.
  // With the token where the service needs one (Linux), so the refusals below are the page checks, not the token gate.
  const token = await readControlToken(config);
  const stream = (headers: Record<string, string>) => fetch(`${daemon.origin}/control/hosts/paseo/events?hostId=x&plugin=${PASEO_PLUGIN_VERSION}&instance=page`, { headers: { ...headers, ...(token ? { authorization: `Bearer ${token}` } : {}) } });
  for (const headers of [{ origin: "https://example.com" }, { origin: daemon.origin }, { "sec-fetch-site": "same-site" }, { "sec-fetch-site": "cross-site" }] as Record<string, string>[]) expect((await stream(headers)).status).toBe(403);
  for (const headers of [{ "sec-fetch-site": "none" }, { "sec-fetch-site": "same-origin" }]) {
    const allowed = await stream(headers);
    expect(allowed.status).toBe(200);
    await allowed.body?.cancel();
  }
}, 20_000);

test("a refused stream stops at once, and a new stream drops the last one's Go snapshot", async () => {
  let runs = 0;
  const refused = fakeService({ events: () => Response.json({ error: { code: "forbidden", message: "No." } }, { status: 403 }) });
  const stopped = connection(async () => { runs++; return { origin: refused.origin }; }, { sleep: async () => {} });
  stopped.start();
  await until(() => stopped.current().stopped);
  expect(runs).toBe(1);

  const service = fakeService();
  const tether = connection(async () => ({ origin: service.origin }), { sleep: async () => {} });
  tether.start();
  await until(() => tether.current().connected);
  service.push("turns", { revision: 1, subscriptions: [], signals: [] });
  const seen: unknown[] = [];
  tether.on("turns", value => seen.push(value));
  await until(() => seen.length === 1);
  service.endStreams();
  await until(() => service.seen.filter(request => request.method === "GET").length === 2);
  await until(() => tether.current().connected);
  const fresh: unknown[] = [];
  tether.on("turns", value => fresh.push(value));
  expect(fresh).toEqual([]);
});

test("a person's action creates a missing profile, waits out a slow start without reading as stopped, and a chat write reconnects", async () => {
  for (const code of ["daemon_stopped", "profile_missing"]) {
    const service = fakeService();
    const runs: string[][] = [];
    const statuses: Array<string | null> = [];
    const tether = connection(async args => {
      runs.push(args);
      if (!args.includes("--start")) throw new TetherError(code, "x");
      await Bun.sleep(120); // Longer than the action's wait below.
      return { origin: service.origin };
    }, { sleep: async () => {}, actionWaitMs: 30 });
    tether.on("status", status => statuses.push(status.error?.code ?? null));
    tether.start();
    await until(() => tether.current().stopped);
    // Automatic requests never start it.
    expect(await tether.request("/control/hosts/paseo/ack", { ids: [] }).catch(error => error.code)).toBe(code);
    expect(await tether.request("/control/hosts/paseo/launch", {}, { person: true })).toEqual({ ok: true });
    expect(runs).toEqual([["paseo", "turn-connection"], ["paseo", "turn-connection", "--start"]]);
    // While it started, the connection said nothing of the stop.
    expect(statuses.slice(statuses.indexOf(code) + 1)).not.toContain(code);
  }
  // A connection that gave up after an outage: a chat write restarts it without starting a quit Tether.
  const service = fakeService({ answer: () => Response.json({ drafts: [], submission: null, revision: "r2" }) });
  let down = true, clock = 0;
  const runs: string[][] = [];
  const tether = connection(async args => { runs.push(args); if (down) throw new TetherError("daemon_unreachable", "x"); return { origin: service.origin }; },
    { now: () => clock, sleep: async ms => { clock += ms; } });
  tether.start();
  await until(() => tether.current().stopped);
  down = false;
  expect(await runChat(tether, { generation: "g", host: "h", agent: "a", operation: { kind: "remove", id: "d1" } } as any)).toMatchObject({ revision: "r2" });
  expect(runs.some(args => args.includes("--start"))).toBe(false);
});
