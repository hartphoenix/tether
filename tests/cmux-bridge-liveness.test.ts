import { expect, test } from "bun:test";
import { mkdtemp, realpath, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { bridgeLiveness, RECONNECT_WINDOW_MS, watchFiles } from "../src/hosts/cmux-bridge-liveness";

/** A bridge's host with a hand-driven clock and timers. */
function fixture(options: { alive?: boolean; relaunched?: boolean } = {}) {
  let clock = 1_000_000, nextId = 0;
  const timers = new Map<number, { at: number; run: () => void }>();
  const calls = { relaunched: 0, sameHost: 0, currentDaemon: 0, watchEvents: 0 };
  const shutdowns: string[] = [];
  let endStream!: () => void;
  const liveness = bridgeLiveness({
    relaunched: () => { calls.relaunched++; return options.relaunched ?? false; },
    sameHost: async () => { calls.sameHost++; return options.alive ?? true; },
    currentDaemon: async () => { calls.currentDaemon++; return true; },
    watchEvents: () => { calls.watchEvents++; return new Promise<void>((_, reject) => { endStream = () => reject(new Error("Host event stream ended.")); }); },
    shutdown: async reason => { shutdowns.push(reason); liveness.stop(); },
    now: () => clock,
    setTimer: (run, ms) => { timers.set(++nextId, { at: clock + ms, run }); return nextId; },
    clearTimer: id => { timers.delete(id as number); },
  });
  const settle = () => Bun.sleep(5);
  return {
    liveness, calls, shutdowns, timers, settle,
    set: (value: Partial<typeof options>) => Object.assign(options, value),
    endStream: async () => { endStream(); await settle(); },
    /** Moves the clock to the next timer and runs it. */
    async fire() {
      expect(timers.size).toBe(1);
      const [id, timer] = [...timers][0]!;
      timers.delete(id); clock = timer.at; timer.run(); await settle();
      return clock;
    },
    clock: () => clock,
  };
}

test("a connected bridge sets no timer; a watched file's change checks discovery and the socket once", async () => {
  const f = fixture();
  f.liveness.start();
  await f.settle();
  expect(f.calls.watchEvents).toBe(1);
  expect(f.timers.size).toBe(0);
  await f.liveness.check();
  expect(f.calls).toEqual({ relaunched: 1, sameHost: 0, currentDaemon: 1, watchEvents: 1 });
  expect(f.timers.size).toBe(0);
});

test("a dropped stream checks at once, probes after 10 s, and re-watches without a timer once cmux answers", async () => {
  const f = fixture();
  f.liveness.start();
  await f.endStream();
  expect(f.calls).toMatchObject({ relaunched: 1, currentDaemon: 1, sameHost: 0 });
  const dropped = f.clock();
  expect(f.liveness.connected()).toBe(false);
  expect((await f.fire()) - dropped).toBe(10_000);
  expect(f.calls.sameHost).toBe(1);
  expect(f.calls.watchEvents).toBe(2);
  expect(f.liveness.connected()).toBe(true);
  expect(f.timers.size).toBe(0);
});

test("an unanswering cmux is probed with backoff, one timer at a time, and the bridge exits at the reconnect deadline", async () => {
  const f = fixture({ alive: false });
  f.liveness.start();
  await f.endStream();
  const firstProbe = await f.fire();
  const gaps: number[] = [];
  let last = firstProbe;
  while (!f.shutdowns.length) {
    // A file event between probes doesn't probe early.
    const probes = f.calls.sameHost;
    await f.liveness.check();
    expect(f.calls.sameHost).toBe(probes);
    const at = await f.fire();
    gaps.push(at - last); last = at;
  }
  expect(gaps).toEqual([10_000, 20_000, 40_000, 60_000, 60_000, 60_000, 50_000]);
  expect(last - firstProbe).toBe(RECONNECT_WINDOW_MS);
  expect(f.shutdowns).toEqual(["cmux reconnect deadline expired; fresh terminal authority required"]);
  expect(f.timers.size).toBe(0);
});

test("a relaunched cmux found by a file event shuts the bridge down", async () => {
  const f = fixture();
  f.liveness.start();
  f.set({ relaunched: true });
  await f.liveness.check();
  expect(f.shutdowns).toEqual(["cmux relaunched"]);
  expect(f.timers.size).toBe(0);
});

test("watchFiles reports writes, atomic replacements and removals of the named files only", async () => {
  const directory = await realpath(await mkdtemp("/tmp/tether-bridge-watch-"));
  let changes = 0;
  const target = join(directory, "discovery.json");
  const stop = watchFiles([target, join(directory, "cmux.sock")], () => { changes++; });
  const until = async (check: () => boolean) => { const end = Date.now() + 2000; while (!check()) { if (Date.now() > end) throw new Error("condition not reached"); await Bun.sleep(10); } };
  try {
    await writeFile(join(directory, "cmux-bridge.log"), "unrelated\n");
    await Bun.sleep(150);
    expect(changes).toBe(0);
    await writeFile(`${target}.tmp`, "{}"); await rename(`${target}.tmp`, target);
    await until(() => changes > 0);
    const seen = changes;
    await writeFile(join(directory, "cmux.sock"), "");
    await until(() => changes > seen);
  } finally { stop(); await rm(directory, { recursive: true, force: true }); }
});
