import { errorCategory, type Failure } from "../shared/errors";

/**
 * Retry terms (spec, phase B, "Retries"). Only a failure that may pass by itself is retried: the service
 * can't be reached or didn't answer in time. A one-shot request retries four times; a live connection
 * retries with growing waits until it has failed for five minutes. Then the loop stops and says so.
 */
export const RETRY_TERMS = { requestMs: [500, 1_000, 2_000, 4_000], connectionFirstMs: 500, connectionMaxMs: 30_000, connectionLimitMs: 300_000 };
export type RetryTerms = typeof RETRY_TERMS;
/** A one-shot request, or a live connection (socket, stream or long-poll). */
export type RetryKind = "request" | "connection";

export function retriable(error: unknown): boolean {
  return errorCategory((error ?? {}) as Failure) === "connection";
}

/**
 * Shared reader and Folio lifecycle for loading and staying connected. One run at a time: a request made
 * while a run is under way joins it. `wake` is the user's action (a click, focus, return to view, the
 * network coming back): it runs at once and starts the retry bound afresh.
 */
export function createReconnectLoop(options: {
  run: (signal: AbortSignal) => Promise<void>;
  /** What a failed run was. Defaults to a live connection. */
  kind?: () => RetryKind;
  /** A failure that will be retried; the page shows that work is under way. */
  onRetrying?: (error: unknown) => void;
  /** The loop stopped: a refusal, or retries that kept failing. It waits for `wake`. */
  onError: (error: unknown) => void;
  terms?: RetryTerms;
  now?: () => number;
}) {
  const terms = options.terms ?? RETRY_TERMS;
  const now = options.now ?? Date.now;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running = false;
  let controller: AbortController | undefined;
  let followUp = false;
  let paused = false;
  let disposed = false;
  let failures = 0;
  let failingSince: number | undefined;
  const reset = () => { failures = 0; failingSince = undefined; };
  const clear = () => { clearTimeout(timer); timer = undefined; };
  /** The wait before the next try, or undefined when the bound is reached. */
  const nextWait = (): number | undefined => {
    if ((options.kind?.() ?? "connection") === "request") return terms.requestMs[failures];
    failingSince ??= now();
    if (now() - failingSince >= terms.connectionLimitMs) return undefined;
    return Math.min(terms.connectionMaxMs, terms.connectionFirstMs * 2 ** failures);
  };
  async function tick() {
    if (paused || disposed) return;
    if (running) { if (controller?.signal.aborted) followUp = true; return; }
    clear();
    running = true;
    let wait: number | undefined;
    try {
      controller = new AbortController();
      await options.run(controller.signal);
      reset();
    } catch (error) {
      if (!disposed && !controller?.signal.aborted) {
        wait = retriable(error) ? nextWait() : undefined;
        if (wait === undefined) { reset(); options.onError(error); }
        else { failures++; options.onRetrying?.(error); }
      }
    } finally {
      running = false;
      if (followUp) { followUp = false; wait = 0; }
      if (wait !== undefined && !paused && !disposed) timer = setTimeout(() => { void tick(); }, wait);
    }
  }
  return {
    /** Run now, as the user asked: a stopped loop starts again with a fresh bound. */
    wake() { if (disposed) return; paused = false; reset(); void tick(); },
    /** A run that holds a connection open calls this once connected; its next failure starts a fresh bound. */
    connected() { reset(); },
    /** Run again once the current run ends, or now. */
    refresh() { if (disposed) return; paused = false; reset(); if (running) followUp = true; else void tick(); },
    pause() { paused = true; clear(); controller?.abort(); },
    dispose() { disposed = true; clear(); controller?.abort(); },
  };
}
