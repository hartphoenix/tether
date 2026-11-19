/**
 * Hosts whose Go presses the daemon delivers itself. Paseo sessions keep the plugin's push;
 * these IDs never reach the Paseo adapter, whose snapshots are scoped to its own daemon ID.
 */
export const LOCAL_HOSTS = { cmux: "tether:cmux", terminal: "tether:terminal" } as const;
// Preserve existing registrations as ordinary pull-only terminal sessions.
export const LOCAL_HOST_IDS = [...Object.values(LOCAL_HOSTS), "tether:wave"] as const;
export type LocalHostId = typeof LOCAL_HOST_IDS[number];
export type Delivery = "paseo" | "cmux" | "pull";
export const isLocalHost = (hostId: unknown): hostId is LocalHostId => LOCAL_HOST_IDS.includes(hostId as LocalHostId);
export const deliveryOf = (hostId: string): Delivery => hostId === LOCAL_HOSTS.cmux ? "cmux" : isLocalHost(hostId) ? "pull" : "paseo";

/**
 * The only line Tether sends to a cmux agent: built from IDs, never paths or names, and inert
 * anywhere (no quoting, expansion, redirection, globbing or control characters).
 */
export const cmuxTurnLine = (documentId: string, signalId: string) => `tether-turn: take your next turn on document id:${documentId} signal ${signalId}`;

/** The reason a host's process refused a Go's text when started with it, or undefined. */
export function refusedText(cause: unknown, host: string): string | undefined {
  const code = (cause as { code?: unknown } | undefined)?.code;
  if (code === "E2BIG") return `The Go is too large for ${host} to take.`;
  if (code === "ERR_INVALID_ARG_VALUE") return `The Go holds a character ${host} can't take.`;
}
