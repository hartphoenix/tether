/** Shared reader and Folio reconnect lifecycle. */
export function createReconnectLoop(options: {
  run: (signal: AbortSignal) => Promise<void>;
  onError: (error: unknown) => void;
  intervalMs?: number;
  retryMs?: number;
  maxRetryMs?: number;
}) {
  const interval = options.intervalMs ?? 15_000;
  const cap = options.maxRetryMs ?? 30_000;
  let delay = options.retryMs ?? 500;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running = false;
  let controller: AbortController | undefined;
  let wakePending = false;
  let paused = false;
  let disposed = false;
  const clear = () => { clearTimeout(timer); timer = undefined; };
  const schedule = (ms: number) => {
    clear();
    if (!paused && !disposed) timer = setTimeout(() => { void tick(); }, ms);
  };
  async function tick() {
    if (paused || disposed) return;
    if (running) { if (controller?.signal.aborted) wakePending = true; return; }
    clear();
    running = true;
    let next = interval;
    try {
      controller = new AbortController();
      await options.run(controller.signal);
      delay = options.retryMs ?? 500;
    } catch (error) {
      next = Math.min(cap, delay);
      delay = Math.min(cap, delay * 2);
      if (!disposed && !controller?.signal.aborted) options.onError(error);
    } finally {
      running = false;
      schedule(wakePending ? 0 : next);
      wakePending = false;
    }
  }
  return {
    wake() { if (disposed) return; paused = false; void tick(); },
    /** A run that holds a connection open calls this once connected, so its next failure retries promptly. */
    connected() { delay = options.retryMs ?? 500; },
    refresh() { if (disposed) return; paused = false; if (running) wakePending = true; else void tick(); },
    pause() { paused = true; clear(); controller?.abort(); },
    dispose() { disposed = true; clear(); controller?.abort(); },
  };
}
