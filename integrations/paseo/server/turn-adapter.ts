import type { TetherRunner } from "./tether-cli";
import { connectTurnHost } from "./turn-sdk";
import { connectTurnTransport } from "./turn-transport";
import { TurnDispatcher, waitForTurnConnection } from "./turn-dispatcher";

/** One host-owned connection, restarted automatically without agent turns. */
export function startTurnAdapter(run: TetherRunner, lifetime: AbortSignal) {
  const instance = crypto.randomUUID();
  let stage = "host", connections = 0, reported: string | undefined;
  let connected: { hostId: string; transport: Awaited<ReturnType<typeof connectTurnTransport>>; token: () => string } | undefined;
  let dispatcher: TurnDispatcher | undefined;
  const done = (async () => {
    let backoff = 500;
    while (!lifetime.aborted) {
      const controller = new AbortController();
      const signal = AbortSignal.any([lifetime, controller.signal]);
      let timer: ReturnType<typeof setInterval> | undefined;
      let host: Awaited<ReturnType<typeof connectTurnHost>> | undefined;
      let off = () => {};
      let release = async () => {};
      try {
        stage = "host"; host = await connectTurnHost();
        signal.throwIfAborted();
        stage = "tether";
        const transport = await connectTurnTransport(run, signal);
        stage = "lease";
        let lease = await transport.command({ action: "lease", hostId: host.hostId, instance });
        connections++; reported = undefined;
        connected = { hostId: host.hostId, transport, token: () => lease.token };
        release = async () => { await transport.command({ action: "release", hostId: host!.hostId, token: lease.token }, AbortSignal.timeout(1500)).catch(() => {}); };
        dispatcher = new TurnDispatcher(host, transport, () => lease.token, signal, undefined, () => controller.abort());
        off = host.disconnected(() => controller.abort());
        let renewing = false;
        timer = setInterval(() => {
          if (renewing || signal.aborted) return;
          renewing = true;
          void transport.command({ action: "lease", hostId: host!.hostId, instance }).then(value => { lease = value; }, () => controller.abort()).finally(() => { renewing = false; });
        }, 15_000);
        const reportInventory = async () => {
          if (host?.inventory) await transport.command({ action: "inventory", hostId: host.hostId, token: lease.token, inventory: await host.inventory() });
        };
        await reportInventory();
        const inventoryTimer = setInterval(() => { void reportInventory().catch(() => {}); }, 15_000);
        signal.addEventListener("abort", () => clearInterval(inventoryTimer), { once: true });
        backoff = 500; stage = "events";
        await transport.events(host.hostId, snapshot => dispatcher?.update(snapshot));
      } catch {
        // One fixed line per change of failing stage; never a raw error, which may carry credentials.
        if (!lifetime.aborted && stage !== reported) { reported = stage; console.error(`[tether] Go adapter cannot connect (stage: ${stage}).`); }
      }
      finally {
        connected = undefined; controller.abort(); clearInterval(timer); off(); dispatcher?.stop(); dispatcher = undefined;
        await release();
        await host?.close().catch(() => {});
      }
      if (!lifetime.aborted) await waitForTurnConnection(backoff, lifetime);
      backoff = Math.min(backoff * 2, 30_000);
    }
  })();
  return { done, status: () => ({ connected: !!connected, stage, connections, ...(connected ? { hostId: connected.hostId } : {}) }), menu: async (input: Record<string, unknown>) => {
    if (!connected) throw new Error("Paseo turn adapter is reconnecting.");
    return connected.transport.command({ action: "agent-menu", hostId: connected.hostId, input });
  }, documentMenu: async (input: Record<string, unknown>) => {
    if (!connected) throw new Error("Paseo turn adapter is reconnecting.");
    return connected.transport.command({ action: "document-menu", hostId: connected.hostId, input });
  }, wake: (agentId: string) => dispatcher?.wake(`paseo:${agentId}`),
  /** Free an archived agent's name in Tether. Missed while reconnecting, it frees 24 hours after the agent's last call. */
  archived: async (agentId: string) => {
    if (!connected) return;
    await connected.transport.command({ action: "archived", hostId: connected.hostId, token: connected.token(), agentId: `paseo:${agentId}` }).catch(() => {});
  } };
}
