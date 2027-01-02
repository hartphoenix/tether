import type { PaseoApi } from "@getpaseo/client";
import type { PluginServerHost } from "@getpaseo/plugin/server";
import type { TetherConnection } from "./connection";
import { createTurnHost, type TurnHost } from "./turn-sdk";
import { connectTurnTransport } from "./turn-transport";
import { TurnDispatcher, waitForTurnConnection } from "./turn-dispatcher";
import { RECONNECT_GIVE_UP_MS, reconnectDelay } from "../shared/retry";

/** How long a person's action waits for a stopped or reconnecting adapter before saying it can't connect. */
const ACTION_WAIT_MS = 10_000;
const DISCONNECTED = "Tether's Go connection to Paseo is down. Check that Tether is running, then try again.";

/**
 * One host-owned connection, restarted automatically without agent turns. The plugin's open event stream holds the lease taken
 * under the same instance, so nothing renews it. Paseo's agents and workspaces are reported on connect, when Paseo creates or archives one, and before a menu lists
 * agents to reach. After five minutes of failing it stops, until `reconnect` or a person's action restarts it.
 */
export function startTurnAdapter(
  tether: TetherConnection,
  lifetime: AbortSignal,
  options: { paseo: PaseoApi; host: Pick<PluginServerHost, "id">; now?: () => number; changed?: () => void },
) {
  const now = options.now ?? Date.now;
  let stage = "host", connections = 0, reported: string | undefined, running = false;
  let connected: { hostId: string; transport: Awaited<ReturnType<typeof connectTurnTransport>>; token: () => string; inventory: () => Promise<void> } | undefined;
  let dispatcher: TurnDispatcher | undefined;
  const waiters = new Set<() => void>();
  let done: Promise<void> = Promise.resolve();
  /** Cuts a backoff wait short when a person acts. */
  let wakeBackoff = () => {};

  /** Reports run one at a time; asks during a report share one more after it. */
  const coalesced = (report: () => Promise<void>) => {
    let current: Promise<void> | undefined, next: Promise<void> | undefined;
    const go = (): Promise<void> => {
      if (!current) { current = report().finally(() => { current = undefined; }); return current; }
      return next ??= current.catch(() => {}).then(() => { next = undefined; return go(); });
    };
    return go;
  };

  const loop = async () => {
    let attempt = 0, failingSince = 0;
    while (!lifetime.aborted) {
      const controller = new AbortController();
      const signal = AbortSignal.any([lifetime, controller.signal]);
      let host: TurnHost | undefined;
      let off = () => {};
      let release = async () => {};
      try {
        stage = "host"; host = createTurnHost(options.paseo, options.host);
        signal.throwIfAborted();
        stage = "tether";
        const transport = await connectTurnTransport(tether, signal);
        stage = "lease";
        const lease = await transport.command({ action: "lease", hostId: host.hostId, instance: tether.instance });
        connections++; reported = undefined;
        const inventory = coalesced(async () => {
          if (host?.inventory && !signal.aborted) await transport.command({ action: "inventory", hostId: host.hostId, token: lease.token, inventory: await host.inventory() });
        });
        release = async () => { await transport.command({ action: "release", hostId: host!.hostId, token: lease.token }, AbortSignal.timeout(1500)).catch(() => {}); };
        dispatcher = new TurnDispatcher(host, transport, () => lease.token, signal, undefined, () => controller.abort());
        off = host.disconnected(() => controller.abort());
        await inventory();
        connected = { hostId: host.hostId, transport, token: () => lease.token, inventory };
        for (const wake of [...waiters]) wake();
        attempt = 0; failingSince = 0; stage = "events";
        await transport.events(host.hostId, snapshot => dispatcher?.update(snapshot));
      } catch {
        // One fixed line per change of failing stage; never a raw error, which may carry credentials.
        if (!lifetime.aborted && stage !== reported) { reported = stage; console.error(`[tether] Go adapter cannot connect (stage: ${stage}).`); }
      }
      finally {
        connected = undefined; controller.abort(); off(); dispatcher?.stop(); dispatcher = undefined;
        await release();
        await host?.close().catch(() => {});
      }
      if (lifetime.aborted) break;
      failingSince ||= now();
      if (now() - failingSince >= RECONNECT_GIVE_UP_MS) break;
      const nap = new AbortController();
      wakeBackoff = () => nap.abort();
      await waitForTurnConnection(reconnectDelay(attempt++), AbortSignal.any([lifetime, nap.signal]));
      wakeBackoff = () => {};
    }
    running = false;
    for (const wake of [...waiters]) wake();
    options.changed?.();
  };
  const start = (): boolean => {
    if (running || lifetime.aborted) return false;
    running = true;
    done = loop();
    options.changed?.();
    return true;
  };
  /** The connection, restarting a stopped adapter and waiting briefly for one that is reconnecting. */
  const connection = async () => {
    if (!start()) wakeBackoff();
    if (!connected && running) {
      await new Promise<void>(resolve => {
        const wake = () => { if (connected || !running) finish(); };
        const timer = setTimeout(() => finish(), ACTION_WAIT_MS);
        const finish = () => { clearTimeout(timer); waiters.delete(wake); lifetime.removeEventListener("abort", finish); resolve(); };
        waiters.add(wake);
        lifetime.addEventListener("abort", finish, { once: true });
      });
    }
    if (!connected) throw new Error(DISCONNECTED);
    return connected;
  };
  start();
  return {
    get done() { return done; },
    status: () => ({ connected: !!connected, stage: running ? stage : "stopped", connections, ...(connected ? { hostId: connected.hostId } : {}) }),
    /** Whether it stopped retrying and waits for a person's action. */
    stopped: () => !running && !lifetime.aborted,
    /** A person acted: restart the adapter if it stopped retrying. */
    reconnect: start,
    menu: async (input: Record<string, unknown>) => {
      const current = await connection();
      // Listing agents to reach is the one action that needs Paseo's current agents and their names.
      if (input.action === "reach") await current.inventory().catch(() => {});
      return current.transport.command({ action: "agent-menu", hostId: current.hostId, input });
    },
    documentMenu: async (input: Record<string, unknown>) => {
      const current = await connection();
      return current.transport.command({ action: "document-menu", hostId: current.hostId, input });
    },
    wake: (agentId: string) => dispatcher?.wake(`paseo:${agentId}`),
    /** Paseo created or archived an agent or workspace. */
    inventoryChanged: () => { void connected?.inventory().catch(() => {}); },
    /** Free an archived agent's name in Tether. Missed while reconnecting, it frees 24 hours after the agent's last call. */
    archived: async (agentId: string) => {
      if (!connected) return;
      await connected.transport.command({ action: "archived", hostId: connected.hostId, token: connected.token(), agentId: `paseo:${agentId}` }).catch(() => {});
    },
  };
}
