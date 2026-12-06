import { watch, type FSWatcher } from "node:fs";
import { basename, dirname } from "node:path";

/** If the cmux socket can't be re-probed within this long of the event stream dropping, the bridge exits. */
export const RECONNECT_WINDOW_MS = 5 * 60_000;
const FIRST_PROBE_MS = 10_000, LONGEST_PROBE_MS = 60_000;

export type BridgeLivenessHost = {
  /** A different socket now sits at cmux's path: a new cmux process. */
  relaunched(): boolean;
  /** The cmux process this bridge was launched from still answers on its socket. */
  sameHost(): Promise<boolean>;
  /** Follow a successor Tether service, if discovery names one. */
  currentDaemon(): Promise<unknown>;
  /** Watch cmux's event stream; settles when it ends. */
  watchEvents(): Promise<void>;
  shutdown(reason: string): Promise<void>;
  now?(): number;
  setTimer?(run: () => void, ms: number): unknown;
  clearTimer?(timer: unknown): void;
};

/**
 * Keeps a cmux bridge honest without a repeating timer. Checks run when a watched file changes and when
 * cmux's event stream drops. While the stream is down, one timer at a time waits for the next probe
 * (10 s, doubling to 60 s) or the reconnect deadline, whichever is sooner. While connected, nothing ticks.
 */
export function bridgeLiveness(host: BridgeLivenessHost) {
  const now = host.now ?? Date.now;
  const setTimer = host.setTimer ?? ((run: () => void, ms: number) => setTimeout(run, ms));
  const clearTimer = host.clearTimer ?? ((timer: unknown) => clearTimeout(timer as ReturnType<typeof setTimeout>));
  let connected = false, stopped = false, checking = false, again = false;
  let disconnectedAt = 0, nextProbeAt = 0, failures = 0, timer: unknown;

  function wake(at: number): void {
    if (timer !== undefined) clearTimer(timer);
    timer = setTimer(() => { timer = undefined; void check(); }, Math.max(0, at - now()));
  }

  function connect(): void {
    if (stopped || connected) return;
    connected = true;
    void host.watchEvents().catch(() => {}).then(() => {
      connected = false;
      if (stopped) return;
      // The first probe waits a step, so a stream that ends at once can't spin.
      nextProbeAt = now() + FIRST_PROBE_MS;
      wake(nextProbeAt);
      void check();
    });
  }

  async function check(): Promise<void> {
    if (stopped) return;
    if (checking) { again = true; return; }
    checking = true;
    try {
      if (host.relaunched()) { await host.shutdown("cmux relaunched"); return; }
      if (!connected && now() < nextProbeAt) {
        if (timer === undefined) wake(nextProbeAt); // A timer that fired a moment early.
      } else if (!connected) {
        if (await host.sameHost()) {
          failures = 0; disconnectedAt = 0;
          if (timer !== undefined) { clearTimer(timer); timer = undefined; }
          connect();
        } else {
          disconnectedAt ||= now();
          if (now() - disconnectedAt >= RECONNECT_WINDOW_MS) { await host.shutdown("cmux reconnect deadline expired; fresh terminal authority required"); return; }
          // The last probe falls on the deadline itself.
          nextProbeAt = Math.min(disconnectedAt + RECONNECT_WINDOW_MS, now() + Math.min(LONGEST_PROBE_MS, FIRST_PROBE_MS * 2 ** Math.min(failures++, 3)));
          wake(nextProbeAt);
        }
      }
      await host.currentDaemon();
    } catch { /* The next event or probe tries again; service gaps keep this cmux session's authority. */ }
    finally {
      checking = false;
      if (again && !stopped) { again = false; void check(); }
    }
  }

  return {
    start: connect,
    check,
    connected: () => connected,
    stop(): void {
      stopped = true;
      if (timer !== undefined) { clearTimer(timer); timer = undefined; }
    },
  };
}

/** Calls `onChange` when any of these files is written, replaced or removed. Watches each file's directory, so a file may come and go. */
export function watchFiles(paths: string[], onChange: () => void): () => void {
  const names = new Map<string, Set<string>>();
  for (const path of paths) {
    const directory = dirname(path);
    names.set(directory, (names.get(directory) ?? new Set()).add(basename(path)));
  }
  const watchers: FSWatcher[] = [];
  for (const [directory, files] of names) {
    try {
      const watcher = watch(directory, { persistent: false }, (_event, name) => { if (!name || files.has(String(name))) onChange(); });
      watcher.on("error", () => watcher.close());
      watchers.push(watcher);
    } catch { /* A missing directory: the event stream and requests still check. */ }
  }
  return () => { for (const watcher of watchers) watcher.close(); };
}
