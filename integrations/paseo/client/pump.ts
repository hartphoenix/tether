import type { PluginClientContext } from "@getpaseo/plugin/client";
import { ackRpc, pumpEvents, reconnectRpc, type PumpBatch } from "../shared/contracts";
import { RECONNECT_GIVE_UP_MS, reconnectDelay } from "../shared/retry";
import { acceptBatch, disconnect, getState, hasOpener, hasAgentOpener, runOrHold, sourceKey, subscribeOpeners, type Delivery } from "./state";
import { isDesktop } from "./web";

export const FOLIO_PANEL = "folio";

let reconnectNow: () => void = () => {};
/** Reconnect, as a person asks it: restart whatever stopped retrying, here and in the plugin server. */
export function reconnect(): void { reconnectNow(); }

/**
 * The installation's one subscription to the plugin server (Paseo's plugin subscriptions, from 0.16.0). It mirrors hub state
 * into the client store and carries out reader intents; the plugin server pushes each change, so nothing here polls. With no
 * Folio panel mounted, it reveals the intent's workspace Folio, which then opens the tab; the hub's lease covers that delay.
 * It subscribes again when what this client can carry out changes. When the plugin closes it (a reload, or the plugin
 * stopping), it subscribes again on phase B's terms: growing waits, then after five minutes of failure it stops until
 * Reconnect, focus, a visible page or the network returning. Paseo itself resubscribes after its own reconnects. Returns cleanup.
 */
export function startPump(client: PluginClientContext, timing: { now?: () => number; sleep?: (ms: number) => Promise<unknown> } = {}): () => void {
  const now = timing.now ?? Date.now, sleep = timing.sleep ?? ((ms: number) => new Promise(resolve => setTimeout(resolve, ms)));
  let disposed = false, running = false;
  let release = () => {};
  let role = "";
  const acknowledge = (intent: Delivery) => {
    void client.rpc(ackRpc, { ids: [intent.id], generation: intent.generation }).catch(() => {});
  };
  const receive = (batch: PumpBatch) => {
    if (disposed) return;
    acceptBatch(batch);
    if (!batch.connection) return;
    for (const intent of batch.intents) {
      if (!runOrHold({ ...intent, generation: batch.connection.generation, source: sourceKey() }, acknowledge)) client.openPanel(FOLIO_PANEL, { workspaceId: intent.workspaceId, location: "explorer" });
    }
  };
  /** One subscription until the plugin closes it or this client's role changes; resolves whether it was refused or closed. */
  const subscribeOnce = (input: { executor: boolean; agentChat: boolean }) => new Promise<"closed" | "replaced">(resolve => {
    let settled = false;
    const finish = (how: "closed" | "replaced") => { if (!settled) { settled = true; resolve(how); } };
    const handle = client.subscribe(pumpEvents, input, receive, { onClosed: () => finish("closed") });
    handle.ready.catch(() => finish("closed"));
    release = () => { handle(); finish("replaced"); };
  });
  const loop = async () => {
    let attempt = 0, failingSince = 0;
    while (!disposed) {
      const input = { executor: hasOpener() || hasAgentOpener() || isDesktop(), agentChat: hasAgentOpener() };
      role = JSON.stringify(input);
      const opened = now();
      const how = await subscribeOnce(input);
      if (disposed) break;
      if (how === "replaced") { attempt = 0; failingSince = 0; continue; }
      // A subscription that stayed open a while was a working connection; its closing starts a fresh retry.
      if (now() - opened > reconnectDelay(attempt)) { attempt = 0; failingSince = 0; }
      failingSince ||= now();
      if (now() - failingSince >= RECONNECT_GIVE_UP_MS) { disconnect(true); break; }
      disconnect();
      await sleep(reconnectDelay(attempt++));
    }
    running = false;
  };
  const start = () => { if (running || disposed) return; running = true; void loop(); };
  const stopOpeners = subscribeOpeners(() => {
    if (!running) return;
    const next = JSON.stringify({ executor: hasOpener() || hasAgentOpener() || isDesktop(), agentChat: hasAgentOpener() });
    if (next !== role) release();
  });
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
    release();
    stopOpeners();
    win?.removeEventListener("focus", acted);
    win?.removeEventListener("online", acted);
    win?.document.removeEventListener("visibilitychange", acted);
  };
}
