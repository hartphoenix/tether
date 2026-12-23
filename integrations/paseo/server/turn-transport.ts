import type { TetherConnection } from "./connection";
import type { HostSignal, HostSubscription } from "../shared/turns";

export type TurnSnapshot = { revision: number; subscriptions: HostSubscription[]; signals: HostSignal[] };
export type TurnTransport = {
  /** With `detached`, only that signal ends the command, so it can still be sent while the plugin stops. */
  command(input: Record<string, unknown>, detached?: AbortSignal): Promise<any>;
  events(hostId: string, receive: (snapshot: TurnSnapshot) => void): Promise<void>;
};

/**
 * The Go adapter's commands and snapshots, over the plugin's one connection (ONECONN): it waits for that connection
 * without restarting it, and its events end when the connection's stream does.
 */
export async function connectTurnTransport(connection: TetherConnection, signal: AbortSignal): Promise<TurnTransport> {
  const endpoint = await connection.ready({ signal });
  return {
    command: (input, detached) => detached ? connection.post(endpoint, "/control/turn/adapter", input, detached)
      : connection.request("/control/turn/adapter", input, { timeoutMs: 15_000, signal }),
    events: async (_hostId, receive) => {
      let failure: Error | undefined;
      const off = connection.on("turns", value => {
        const snapshot = value as TurnSnapshot;
        if (!Array.isArray(snapshot?.subscriptions) || !Array.isArray(snapshot.signals)) failure ??= new Error("Invalid turn snapshot.");
        else receive(snapshot);
      });
      try {
        await Promise.race([connection.closed(), new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }))]);
        if (failure) throw failure;
      } finally { off(); }
    },
  };
}
