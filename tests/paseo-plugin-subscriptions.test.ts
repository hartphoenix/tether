import { afterEach, expect, mock, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { disconnect, getState, lendOpener, setPanelOpener } from "../integrations/paseo/client/state";
import { chatEvents } from "../integrations/paseo/chat/contracts";
import { pumpEvents } from "../integrations/paseo/shared/contracts";
import { MINIMUM_PASEO_VERSION, paseoTooOld, setupPaseo } from "../src/cli/paseo-setup";
import type { HostInventory } from "../src/cli/host-discovery";
// Native platform detection is irrelevant here; mounted openers supply capability.
mock.module("../integrations/paseo/client/web", () => ({ isDesktop: () => false }));
const contribute = (await import("../integrations/paseo/index.server")).default;
const pumpModule = "../integrations/paseo/client/pump";
const { startPump } = await import(pumpModule) as { startPump: (client: unknown, timing?: { sleep?: (ms: number) => Promise<unknown> }) => () => void };

const cleanup: Array<() => unknown> = [];
// The client store is the renderer's one module state: each test starts disconnected.
afterEach(async () => { for (const step of cleanup.splice(0).reverse()) await step(); disconnect(); });
const until = async (check: () => boolean, ms = 4000) => {
  const deadline = Date.now() + ms;
  while (!check()) { if (Date.now() > deadline) throw new Error("deadline"); await Bun.sleep(5); }
};

/** Tether's service as the plugin sees it: one event stream it can push to, end, or restart as a new instance. */
function fakeTether() {
  const streams: ReadableStreamDefaultController<Uint8Array>[] = [];
  const encoder = new TextEncoder();
  const posts: string[] = [];
  let instanceId = "tether-1", folio = 1, intents: unknown[] = [];
  // A stream the plugin closed itself (a reload) is skipped.
  const write = (text: string) => { for (const stream of streams) try { stream.enqueue(encoder.encode(text)); } catch {} };
  const closeAll = () => { for (const stream of streams.splice(0)) try { stream.close(); } catch {} };
  const host = () => ({ cursor: intents.length, folio, intents, instanceId, goAgents: {}, agentChatHost: null });
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0, idleTimeout: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      if (request.method === "GET") {
        return new Response(new ReadableStream<Uint8Array>({ start: controller => {
          streams.push(controller);
          controller.enqueue(encoder.encode(`event: host\ndata: ${JSON.stringify(host())}\n\n`));
        } }), { headers: { "content-type": "text/event-stream" } });
      }
      posts.push(path);
      return Response.json(path === "/control/folio/list" ? { files: [] } : path === "/control/chat" ? { drafts: [], submission: null, revision: "r" } : {});
    },
  });
  cleanup.push(() => server.stop(true));
  return {
    origin: `http://127.0.0.1:${server.port}`, posts,
    heartbeat: () => write(": heartbeat\n\n"),
    resend: () => write(`event: host\ndata: ${JSON.stringify(host())}\n\n`),
    chat: (agent: string, revision: string) => write(`event: chat\ndata: ${JSON.stringify({ host: "h", agent, revision })}\n\n`),
    folioChanged: () => { folio += 1; write(`event: host\ndata: ${JSON.stringify(host())}\n\n`); },
    queue: (intent: unknown) => { intents = [...intents, intent]; },
    endStreams: closeAll,
    restart: () => { instanceId = `tether-${Number(instanceId.split("-")[1]) + 1}`; folio = 1; closeAll(); },
  };
}

/**
 * The plugin server, loaded as Paseo loads it, and a stand-in Paseo client that routes subscriptions and RPCs to it. `reload`
 * disposes the plugin and loads it again; `resubscribeAll` replays every open subscription, as Paseo does after its own reconnect.
 */
async function paseo(tether: ReturnType<typeof fakeTether>) {
  const home = await mkdtemp("/tmp/tether-pushsub-");
  cleanup.push(() => rm(home, { recursive: true, force: true }));
  await writeFile(join(home, "server-id"), "paseo-host");
  const command = join(home, "tether");
  await writeFile(command, `#!/bin/sh\nprintf '{"protocol":1,"ok":true,"data":{"origin":"${tether.origin}"}}'\n`, { mode: 0o755 });
  const before = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  cleanup.push(() => { if (before === undefined) delete process.env.PASEO_HOME; else process.env.PASEO_HOME = before; });
  let handlers = new Map<string, (input: any, context: any) => unknown>();
  let dispose: () => unknown = () => {};
  const load = () => {
    const mine = new Map<string, (input: any, context: any) => unknown>();
    const values = { tetherPath: command, profile: "pushsub", buttons: true, readerPanels: true };
    const stop = contribute({
      host: { id: "paseo-host", label: "Paseo" },
      paseo: {},
      registerSettings: () => ({ read: async () => ({ status: "ready", revision: "1", values }), subscribe: () => () => {} }),
      handle: (contract: { name: string }, handler: (input: any, context: any) => unknown) => { mine.set(contract.name, handler); },
      addHook: () => () => {},
    } as never);
    handlers = mine;
    dispose = stop as () => unknown;
  };
  load();
  cleanup.push(() => dispose());
  const rpcs: string[] = [];
  type Open = { contract: { name: string; event: { parse(value: unknown): unknown } }; input: unknown; onEvent: (event: any) => void; onClosed?: (closed: object) => void; controller: AbortController; released: boolean };
  const open = new Set<Open>();
  const run = (entry: Open) => {
    entry.controller = new AbortController();
    const context = { paseo: {}, signal: entry.controller.signal, push: async (event: unknown) => { if (!entry.controller.signal.aborted) entry.onEvent(entry.contract.event.parse(event)); } };
    void Promise.resolve().then(() => handlers.get(entry.contract.name)!(entry.input, context)).then(() => {}, () => {}).finally(() => {
      // The plugin ended it, not the client or Paseo: the client is told.
      if (!entry.released && !entry.controller.signal.aborted) { open.delete(entry); entry.onClosed?.({}); }
    });
  };
  const client = {
    rpc: async (contract: { name: string }, input: unknown) => { rpcs.push(contract.name); return handlers.get(contract.name)!(input, { paseo: {} }); },
    subscribe: (contract: Open["contract"], input: unknown, onEvent: Open["onEvent"], options: { onClosed?: Open["onClosed"] } = {}) => {
      const entry: Open = { contract, input, onEvent, onClosed: options.onClosed, controller: new AbortController(), released: false };
      open.add(entry);
      run(entry);
      const release = () => { entry.released = true; open.delete(entry); entry.controller.abort(); };
      return Object.assign(release, { ready: Promise.resolve(), release: async () => release() });
    },
    openPanel: () => {},
  };
  return {
    client, rpcs, open,
    /** Paseo disposes the plugin, closing its subscriptions, then loads it again. */
    reload: async () => {
      const closing = [...open];
      for (const entry of closing) { open.delete(entry); entry.controller.abort(); }
      await dispose();
      load();
      for (const entry of closing) entry.onClosed?.({ error: new Error("plugin stopped") });
    },
    /** Paseo's daemon restarted: Paseo subscribes again with the same input, without telling the client. */
    resubscribeAll: () => { for (const entry of open) { entry.controller.abort(); run(entry); } },
  };
}

test("an idle renderer with a Folio panel, a reader panel and a composer makes no plugin request for an hour, and changes still arrive", async () => {
  const tether = fakeTether();
  const host = await paseo(tether);
  cleanup.push(startPump(host.client, { sleep: () => Bun.sleep(1) }));
  cleanup.push(lendOpener(() => {}, () => {}));
  cleanup.push(setPanelOpener(() => {}, () => {}));
  await until(() => getState().status.connected);
  const generation = getState().connection!.generation;
  const chatChanges: unknown[] = [];
  const composer = host.client.subscribe(chatEvents as never, { generation, host: "h", agent: "a" }, event => chatChanges.push(event));
  cleanup.push(composer);
  await until(() => chatChanges.length === 1); // Its first read.
  const rpcs = host.rpcs.length, posts = tether.posts.length, folioRevision = getState().folioRevision;
  // An hour: a heartbeat every 15 s, Tether's state re-sent each minute, and another composer's chat changing.
  for (let minute = 0; minute < 60; minute++) {
    for (let beat = 0; beat < 4; beat++) tether.heartbeat();
    tether.resend();
    tether.chat("someone-else", `x${minute}`);
  }
  await Bun.sleep(100);
  expect(host.rpcs.length).toBe(rpcs);
  expect(tether.posts.length).toBe(posts);
  expect(chatChanges).toHaveLength(1);
  expect(getState().folioRevision).toBe(folioRevision);
  // What does change arrives, pushed.
  tether.folioChanged();
  await until(() => getState().folioRevision !== folioRevision);
  tether.chat("a", "r2");
  await until(() => chatChanges.length === 2);
  expect(chatChanges[1]).toEqual({ revision: "r2" });
  expect(host.rpcs.length).toBe(rpcs);
  // Everything this renderer listens to is a subscription.
  expect([...host.open].map(entry => entry.contract.name).sort()).toEqual([chatEvents.name, pumpEvents.name]);
});

test("after a plugin reload, a Paseo daemon restart or a Tether restart the renderer is subscribed again and has what changed meanwhile", async () => {
  const tether = fakeTether();
  const host = await paseo(tether);
  cleanup.push(startPump(host.client, { sleep: () => Bun.sleep(1) }));
  const opened: string[] = [];
  cleanup.push(lendOpener(intent => { opened.push(intent.id); }, () => {}));
  await until(() => getState().status.connected);
  const composer = (generation: string) => {
    const changes: unknown[] = [];
    cleanup.push(host.client.subscribe(chatEvents as never, { generation, host: "h", agent: "a" }, event => changes.push(event)));
    return changes;
  };
  let chat = composer(getState().connection!.generation);
  await until(() => chat.length === 1);

  // Plugin reload: the pump subscribes again by itself; a composer subscribes again for the new generation.
  const before = getState().connection!.generation;
  await host.reload();
  // While the plugin was away, a person asked to open a document.
  tether.queue({ id: "open-1", seq: 1, kind: "document", origin: "user", url: `${tether.origin}/s/view/`, path: "/doc.md", target: { workspaceId: "w1" }, expiresAt: Date.now() + 60_000 });
  tether.folioChanged();

  await until(() => getState().connection?.generation !== undefined && getState().connection!.generation !== before && getState().status.connected);
  await until(() => opened.includes("open-1"));
  chat = composer(getState().connection!.generation);
  await until(() => chat.length === 1);

  // Paseo's daemon restarts: Paseo subscribes again; each subscription gets the current state at once.
  const pushes = { pump: 0 };
  const pump = [...host.open].find(entry => entry.contract.name === pumpEvents.name)!;
  const onEvent = pump.onEvent;
  pump.onEvent = event => { pushes.pump++; onEvent(event); };
  host.resubscribeAll();
  await until(() => pushes.pump >= 1 && chat.length === 2);
  expect(chat[1]).toEqual({ revision: null }); // The composer reads again.

  // Tether restarts: the plugin reconnects, the hub resets, and composers are told to read.
  tether.restart();
  await until(() => getState().status.tether === "tether-2" && getState().status.connected);
  await until(() => chat.length === 3);
  expect(chat[2]).toEqual({ revision: null });
});

test("Paseo below 0.23 is refused with the fix", async () => {
  expect(MINIMUM_PASEO_VERSION).toBe("0.23.0");
  const host = (version: string): HostInventory => ({ id: "paseo", cli: "/fake/paseo", version, installed: true, active: false, connected: false } as HostInventory);
  for (const version of ["0.11.2", "0.16.0", "0.22.4"]) {
    expect(paseoTooOld(host(version))).toStartWith(`The Tether plugin requires Paseo 0.23.0 or later; detected ${version}. Update Paseo, then run `);
    await expect(setupPaseo(host(version), { root: "/nowhere" })).rejects.toThrow("Update Paseo, then run");
  }
  for (const version of ["0.23.0", "0.23.3", "1.0.0-beta.1"]) expect(paseoTooOld(host(version))).toBeNull();
});
