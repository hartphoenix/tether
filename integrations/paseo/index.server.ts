import { startTurnAdapter } from "./server/turn-adapter";
import { registerChat, runChat } from "./chat/server";
import { chatEvents } from "./chat/contracts";
import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import { Hub } from "./server/hub";
import { paseoLookup } from "./server/paseo-lookup";
import { TetherConnection } from "./server/connection";
import { createTetherRunner, resolveTether } from "./server/tether-cli";
import { documentMenuRpc, agentDocumentsRpc, agentMenuRpc, agentChatRpc, turnStatusRpc, ackRpc, folioViewRpc, openRpc, pinRpc, pumpEvents, reconnectRpc, serviceRpc, themeRpc, tetherSettings, type Connection, type PumpBatch } from "./shared/contracts";
import { serviceAction, serviceCause } from "./server/service";
import { platformRevealsFiles } from "../../src/shared/reveal";

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(tetherSettings);
  type Session = { connection: Connection; controller: AbortController; tether: TetherConnection; hub: Hub; turns: ReturnType<typeof startTurnAdapter> };
  let current: Session | null = null;
  let disposed = false, subscribed = false, buttons = true, readerPanels = false;
  /** Pumps waiting while settings aren't ready; any settings change wakes them. */
  const settingsWaiters = new Set<() => void>();
  /** Counts settings changes; an unavailable batch carries it, so a pump that already has that state waits for the next. */
  let settingsRevision = 0;
  const clear = () => {
    const previous = current;
    current = null;
    previous?.hub.stop();
    previous?.controller.abort();
    return previous?.turns.done;
  };
  const apply = (state: Awaited<ReturnType<typeof settings.read>>) => {
    if (disposed) return;
    settingsRevision++;
    for (const wake of [...settingsWaiters]) wake();
    if (state.status !== "ready") { clear(); return; }
    const values = state.values;
    buttons = values.buttons;
    readerPanels = values.readerPanels;
    if (current?.connection.tetherPath === values.tetherPath && current.connection.profile === values.profile) {
      current.hub.presentationChanged();
      return;
    }
    clear();
    const connection = { generation: crypto.randomUUID(), tetherPath: values.tetherPath, profile: values.profile };
    const controller = new AbortController();
    // The configured command runs only to find the service and for Start, Restart and the cause check (ONECONN).
    const run = createTetherRunner({ binary: () => resolveTether(connection.tetherPath), profile: () => connection.profile, signal: controller.signal });
    const hostId = async () => server.host.id;
    const tether = new TetherConnection(run, controller.signal, { hostId });
    let turns: ReturnType<typeof startTurnAdapter> | undefined;
    const hub: Hub = new Hub({
      connection,
      tether,
      readerHost: hostId,
      goStopped: () => turns?.stopped() ?? false,
      buttons: () => buttons,
      readerPanels: () => readerPanels,
      agentChatHost: () => current?.turns.status().hostId,
    });
    hub.start();
    // Start after hub.start() so tether.start() marks the connection running before synchronous createTurnHost reaches tether.ready().
    turns = startTurnAdapter(tether, controller.signal, { paseo: server.paseo, host: server.host, changed: () => hub.presentationChanged() });
    current = { connection, controller, tether, hub, turns };
  };
  let initialized!: () => void;
  const loaded = new Promise<void>(resolve => { initialized = resolve; });
  const unsubscribe = settings.subscribe(state => { subscribed = true; apply(state); initialized(); });
  void settings.read().then(state => { if (!subscribed) apply(state); initialized(); }, () => { initialized(); });
  const unavailable = (error = "Tether connection settings are unavailable. Check plugin settings."): PumpBatch => ({
    connection: null, revision: settingsRevision, folio: null, intents: [], notices: {}, buttons, readerPanels,
    status: { connected: false, tether: null, error },
  });
  const attach = (session: Session, { paseo }: PluginHandlerContext) => session.hub.attach(paseoLookup(paseo));
  const requireSession = (generation?: string) => {
    if (!generation) throw new Error("Tether plugin changed. Reload Paseo to update this view.");
    if (!current) throw new Error("Tether connection settings are unavailable.");
    if (generation !== current.connection.generation) throw new Error("Tether connection settings changed. Retry from the current view.");
    return current;
  };
  const operate = async <T>(input: { generation?: string; tetherPath?: string; profile?: string }, run: (session: Session) => Promise<T>) => {
    await loaded;
    const session = requireSession(input.generation);
    if ((input.tetherPath !== undefined && input.tetherPath !== session.connection.tetherPath) || (input.profile !== undefined && input.profile !== session.connection.profile)) throw new Error("Tether connection settings changed. Retry from the current view.");
    const result = await run(session);
    if (current !== session) throw new Error("Tether connection changed. The command may already have completed; check before retrying.");
    return result;
  };

  /** Resolves when settings change, the plugin stops, or `signal` ends. */
  const settingsChange = (signal: AbortSignal) => new Promise<void>(resolve => {
    const wake = () => { settingsWaiters.delete(wake); signal.removeEventListener("abort", wake); resolve(); };
    settingsWaiters.add(wake);
    signal.addEventListener("abort", wake, { once: true });
  });
  // Each client's live state: pushed at once and on each change, from whichever session the current settings make.
  server.handle(pumpEvents, async (input, context) => {
    await loaded;
    const { signal } = context;
    let told = -1;
    while (!signal.aborted && !disposed) {
      const session = current;
      if (!session) {
        // Settings aren't ready: say so once for each settings change, then wait for the next.
        if (told !== settingsRevision) { told = settingsRevision; await context.push(unavailable()); }
        await settingsChange(signal);
        continue;
      }
      told = -1;
      attach(session, context);
      // A stopped Hub ends the watch; never forward its state or launch leases.
      await session.hub.watch(input.executor, input.agentChat, signal, batch => current === session ? context.push(batch) : undefined);
    }
  });
  // A composer's chat: an event at once (a subscription, or Paseo's own resubscribe, may have missed changes), then when it
  // changes or a new stream to Tether opened. A change of settings ends it.
  server.handle(chatEvents, async (input, context) => {
    await loaded;
    const session = current;
    if (!session || input.generation !== session.connection.generation) throw new Error("Tether connection changed. Reload Paseo before editing annotations.");
    const off = session.tether.on("chat", change => {
      if (change === null || change.host === input.host && change.agent === input.agent) void context.push({ revision: change?.revision ?? null });
    });
    try {
      void context.push({ revision: null });
      await new Promise<void>(resolve => {
        const signal = AbortSignal.any([context.signal, session.controller.signal]);
        if (signal.aborted) resolve(); else signal.addEventListener("abort", () => resolve(), { once: true });
      });
    } finally { off(); }
  });
  // Tether runs on this machine, and its Paseo host reveals files by the same rule, so the menu offers what the Folio's does.
  server.handle(agentDocumentsRpc, input => operate(input, async ({ hub }) => ({ rows: await hub.agentDocuments(input.agentId), revealFiles: platformRevealsFiles() })));
  server.handle(documentMenuRpc, async raw => {
    const input = documentMenuRpc.input.parse(raw);
    return operate(input, async ({ turns }) => {
      return documentMenuRpc.output.parse(await turns.documentMenu(input));
    });
  });
  server.handle(agentMenuRpc, input => operate(input, ({ hub, turns }) => { hub.reconnect(); return turns.menu(input); }));
  // A person acted: connections that stopped retrying start again.
  server.handle(reconnectRpc, async () => {
    await loaded;
    const session = current;
    if (!session) return { restarted: false };
    const hub = session.hub.reconnect(), turns = session.turns.reconnect();
    return { restarted: hub || turns };
  });
  server.handle(turnStatusRpc, async () => { await loaded; return current?.turns.status() ?? { connected: false }; });
  server.handle(agentChatRpc, input => operate(input, ({ hub }) => hub.agentChat(input.documentId, input.roleId)));
  server.handle(ackRpc, input => operate(input, async ({ hub }) => ({ acknowledged: await hub.ack(input.ids) })));
  server.handle(openRpc, (input, context) => operate(input, async session => { attach(session, context); await session.hub.open(input.documentId ? `id:${input.documentId}` : input.path!, input.workspaceId, input.openThreads); return { queued: true }; }));
  server.handle(pinRpc, input => operate(input, async ({ hub }) => { await hub.pin(input.documentId ? `id:${input.documentId}` : input.path!, input.pinned); return { pinned: input.pinned }; }));
  server.handle(themeRpc, input => operate(input, ({ hub }) => hub.theme(input.clientId, input.theme)));
  server.handle(folioViewRpc, input => operate(input, ({ hub }) => hub.folioView(input.workspaceId)));
  server.handle(serviceRpc, input => operate(input, async session => {
    const run = createTetherRunner({ binary: () => resolveTether(session.connection.tetherPath), profile: () => session.connection.profile, signal: session.controller.signal, timeoutMs: 60_000 });
    const cause = input.action === "status" ? await serviceCause(run) : await serviceAction(run, input.action);
    // A started or restarted Tether: connections that stopped retrying start again.
    if (cause === "running" && input.action !== "status") { session.hub.reconnect(); session.turns.reconnect(); }
    return { cause };
  }));

  registerChat(server, async input => {
    await loaded;
    const session = current;
    if (!session) throw new Error("Tether connection settings are unavailable.");
    if (input.generation !== session.connection.generation) throw new Error("Tether connection changed. Reload Paseo before editing annotations.");
    const result = await runChat(session.tether, input);
    if (current !== session) throw new Error("Tether connection changed; refresh before retrying.");
    return result;
  });

  const stopHooks = [
    server.addHook("agent.turn.before", async event => { current?.turns.wake(event.agent.id); }),
    server.addHook("agent.turn.after", async event => { current?.turns.wake(event.agent.id); }),
    server.addHook("agent.permission.before", async event => { current?.turns.wake(event.agent.id); }),
    server.addHook("agent.permission.after", async event => { current?.turns.wake(event.agent.id); }),
    // What Tether knows of Paseo's agents and workspaces changes only when Paseo creates or archives one.
    server.addHook("agent.create.after", async () => { current?.turns.inventoryChanged(); }),
    server.addHook("agent.archive.after", async event => {
      current?.turns.wake(event.agent.id);
      void current?.turns.archived(event.agent.id);
      current?.turns.inventoryChanged();
    }),
    server.addHook("workspace.create.after", async () => { current?.turns.inventoryChanged(); }),
    server.addHook("workspace.archive.after", async () => { current?.turns.inventoryChanged(); }),
    server.addHook("agent.open.before", async ({ request }) => ({
      ...request,
      env: {
        ...request.env,
        ...(request.workspaceId ? { TETHER_PASEO_WORKSPACE_ID: request.workspaceId } : {}),
        // An empty profile setting leaves agents on the recorded default, as bare `tether` resolves it.
        ...(current ? {
          ...(current.connection.profile && request.env.TETHER_PROFILE === undefined ? { TETHER_PROFILE: current.connection.profile } : {}),
          ...(current.turns.status().hostId ? { TETHER_PASEO_HOST_ID: current.turns.status().hostId! } : {}),
        } : {}),
      },
    })),
  ];
  return async () => { disposed = true; const stopping = clear(); initialized(); unsubscribe(); for (const wake of [...settingsWaiters]) wake(); for (const stop of stopHooks) stop(); await stopping; };
}
