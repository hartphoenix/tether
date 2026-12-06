/**
 * Retry terms for every surface of the plugin (spec phase B, "Retries"). A one-shot request retries a failure that may pass by
 * itself up to four times, then stops and says what is wrong. A live connection reconnects with growing waits, and stops after
 * five minutes of continuous failure until a person acts.
 */
export const RETRY_DELAYS_MS = [500, 1_000, 2_000, 4_000] as const;
export const RECONNECT_GIVE_UP_MS = 5 * 60_000;

/** The wait before reconnect attempt `attempt` (0-based): 0.5 s, doubling, at most 30 s. */
export function reconnectDelay(attempt: number): number {
  return Math.min(500 * 2 ** Math.min(attempt, 6), 30_000);
}

/** Runs `operation`, retrying a transient failure on the one-shot schedule; any other failure, or the last, is thrown. */
export async function withRetries<T>(operation: () => Promise<T>, transient: (error: unknown) => boolean,
  sleep: (ms: number) => Promise<void> = ms => new Promise(resolve => setTimeout(resolve, ms))): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try { return await operation(); }
    catch (error) {
      const delay = RETRY_DELAYS_MS[attempt];
      if (delay === undefined || !transient(error)) throw error;
      await sleep(delay);
    }
  }
}
