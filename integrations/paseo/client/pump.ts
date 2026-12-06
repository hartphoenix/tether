import type { PluginClientContext } from "@getpaseo/plugin/client";
import { ackRpc, pumpRpc, reconnectRpc } from "../shared/contracts";
import { RECONNECT_GIVE_UP_MS, reconnectDelay } from "../shared/retry";
import { acceptBatch, disconnect, getState, hasOpener, hasAgentOpener, runOrHold, sourceKey, type Delivery } from "./state";
import { isDesktop } from "./web";

export const FOLIO_PANEL = "folio";

let reconnectNow: () => void = () => {};
/** Reconnect, as a person asks it: restart whatever stopped retrying, here and in the plugin server. */
export function reconnect(): void { reconnectNow(); }

/**
 * The installation's one connection to the plugin server. It mirrors hub
 * state into the client store and carries out reader intents. With no Folio
 * panel mounted, it reveals the intent's workspace Folio, which then opens
 * the tab; the hub's lease covers that delay. It reconnects on phase B's terms:
 * growing waits, then after five minutes of failure it stops until Reconnect,
 * focus, a visible page or the network returning. Returns cleanup.
 */
export function startPump(client: PluginClientContext, timing: { now?: () => number; sleep?: (ms: number) => Promise<unknown> } = {}): () => void {
  const now = timing.now ?? Date.now, sleep = timing.sleep ?? ((ms: number) => new Promise(resolve => setTimeout(resolve, ms)));
  let disposed = false, running = false;
  const acknowledge = (intent: Delivery) => {
    void client.rpc(ackRpc, { ids: [intent.id], generation: intent.generation }).catch(() => {});
  };
  const loop = async () => {
    let revision = -1, attempt = 0, failingSince = 0;
    while (!disposed) {
      try {
        const batch = await client.rpc(pumpRpc, { revision, generation: getState().connection?.generation ?? null, executor: hasOpener() || hasAgentOpener() || isDesktop(), agentChat: hasAgentOpener() });
        if (disposed) break;
        revision = batch.revision;
        acceptBatch(batch);
        attempt = 0; failingSince = 0;
        if (!batch.connection) { await new Promise(resolve => setTimeout(resolve, 1000)); continue; }
        for (const intent of batch.intents) {
          if (!runOrHold({ ...intent, generation: batch.connection.generation, source: sourceKey() }, acknowledge)) client.openPanel(FOLIO_PANEL, { workspaceId: intent.workspaceId, location: "explorer" });
        }
      } catch {
        if (disposed) break;
        revision = -1;
        failingSince ||= now();
        if (now() - failingSince >= RECONNECT_GIVE_UP_MS) { disconnect(true); break; }
        disconnect();
        await sleep(reconnectDelay(attempt++));
      }
    }
    running = false;
  };
  const start = () => { if (running || disposed) return; running = true; void loop(); };
  // Only a connection that stopped retrying asks anything here; a healthy one costs nothing on focus.
  reconnectNow = () => {
    if (disposed) return;
    if (!running) { start(); return; }
    if (getState().status.stopped) void client.rpc(reconnectRpc, {}).catch(() => {});
  };
  const acted = () => { if (typeof document === "undefined" || !document.hidden) reconnectNow(); };
  const win = typeof window === "undefined" ? undefined : window;
  win?.addEventListener("focus", acted);
  win?.addEventListener("online", acted);
  win?.document.addEventListener("visibilitychange", acted);
  start();
  return () => {
    disposed = true;
    win?.removeEventListener("focus", acted);
    win?.removeEventListener("online", acted);
    win?.document.removeEventListener("visibilitychange", acted);
  };
}
