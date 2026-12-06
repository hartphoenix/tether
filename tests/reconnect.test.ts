import { expect, test } from "bun:test";
import { createReconnectLoop, type RetryTerms } from "../src/web/reconnect";
import { UNREACHABLE_CODE } from "../src/shared/errors";

const unreachable = () => Object.assign(new Error("Tether can't be reached."), { code: UNREACHABLE_CODE });
/** The decided terms, scaled down: request waits 0.5, 1, 2, 4 → 5, 10, 20, 40 ms; connections 5 ms growing to 40, stopping after 1000 ms. */
const terms: RetryTerms = { requestMs: [5, 10, 20, 40], connectionFirstMs: 5, connectionMaxMs: 40, connectionLimitMs: 1_000 };

test("a one-shot request retries four times with growing waits, then stops and says so", async () => {
  const starts: number[] = [];
  const retrying: unknown[] = [], stopped: unknown[] = [];
  const loop = createReconnectLoop({ kind: () => "request", terms, run: async () => { starts.push(performance.now()); throw unreachable(); }, onRetrying: error => retrying.push(error), onError: error => stopped.push(error) });
  try {
    loop.wake();
    await Bun.sleep(200);
    expect(starts).toHaveLength(5);
    expect(retrying).toHaveLength(4);
    expect(stopped).toHaveLength(1);
    const waits = starts.slice(1).map((start, index) => start - starts[index]!);
    waits.forEach((wait, index) => expect(wait).toBeGreaterThanOrEqual(terms.requestMs[index]! - 1));
    expect(waits[3]!).toBeGreaterThan(waits[0]!);
    // Stopped: nothing more runs until the user asks, and then the bound starts afresh.
    await Bun.sleep(100);
    expect(starts).toHaveLength(5);
    loop.wake();
    await Bun.sleep(200);
    expect(starts).toHaveLength(10);
    expect(stopped).toHaveLength(2);
  } finally { loop.dispose(); }
});

test("a refusal is not retried", async () => {
  let runs = 0;
  const stopped: unknown[] = [];
  const loop = createReconnectLoop({ kind: () => "request", terms, run: async () => { runs++; throw Object.assign(new Error("No access"), { status: 401 }); }, onRetrying: () => { throw new Error("A refusal must not retry"); }, onError: error => stopped.push(error) });
  try {
    loop.wake();
    await Bun.sleep(100);
    expect(runs).toBe(1);
    expect(stopped).toHaveLength(1);
  } finally { loop.dispose(); }
});

test("a live connection retries with waits growing to the cap, and stops after failing for the limit", async () => {
  let clock = 0;
  const starts: number[] = [];
  const stopped: unknown[] = [];
  const loop = createReconnectLoop({ terms, now: () => clock, run: async () => { starts.push(performance.now()); throw unreachable(); }, onError: error => stopped.push(error) });
  try {
    loop.wake();
    await Bun.sleep(150);
    const waits = starts.slice(1).map((start, index) => start - starts[index]!);
    expect(waits.length).toBeGreaterThan(3);
    expect(Math.max(...waits)).toBeLessThan(terms.connectionMaxMs + 25);
    expect(waits.at(-1)!).toBeGreaterThanOrEqual(terms.connectionMaxMs - 1);
    expect(stopped).toHaveLength(0);
    clock = terms.connectionLimitMs;
    await Bun.sleep(60);
    expect(stopped).toHaveLength(1);
    const count = starts.length;
    await Bun.sleep(100);
    expect(starts.length).toBe(count);
  } finally { loop.dispose(); }
});

test("a connection that opened starts its next failure with a fresh bound", async () => {
  let clock = 0, runs = 0;
  const stopped: unknown[] = [];
  const loop = createReconnectLoop({ terms, now: () => clock, run: async () => {
    runs++;
    if (runs === 3) { loop.connected(); clock += terms.connectionLimitMs; }
    throw unreachable();
  }, onError: error => stopped.push(error) });
  try {
    loop.wake();
    await Bun.sleep(80);
    expect(runs).toBeGreaterThan(4);
    expect(stopped).toHaveLength(0);
  } finally { loop.dispose(); }
});

test("one run at a time: requests made during a run join one follow-up", async () => {
  let calls = 0, active = 0, maximum = 0, release!: () => void;
  const loop = createReconnectLoop({ terms, run: async () => {
    maximum = Math.max(maximum, ++active);
    if (++calls === 1) await new Promise<void>(resolve => { release = resolve; });
    active--;
  }, onError: () => {} });
  try {
    loop.wake(); loop.wake(); loop.refresh(); loop.refresh();
    release(); await Bun.sleep(15);
    expect(calls).toBe(2);
    expect(maximum).toBe(1);
  } finally { loop.dispose(); }
});

test("pause keeps the lifecycle reusable; disposal prevents wake and in-flight rescheduling", async () => {
  let count = 0;
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const loop = createReconnectLoop({ terms, run: async () => { count++; await pending; }, onError: () => {} });
  loop.wake(); loop.pause(); release(); await Bun.sleep(15);
  expect(count).toBe(1);
  loop.wake(); await Bun.sleep(1); expect(count).toBe(2);
  loop.dispose(); loop.wake(); await Bun.sleep(15); expect(count).toBe(2);
});

test("resume runs at once after cancellation, without overlapping, and a cancelled run is not a failure", async () => {
  let calls = 0;
  const loop = createReconnectLoop({ terms, run: async signal => {
    calls++;
    if (calls === 1) await new Promise<void>((_resolve, reject) => signal.addEventListener("abort", () => reject(new Error("cancelled")), { once: true }));
  }, onRetrying: () => { throw new Error("Cancellation is not a disconnection"); }, onError: () => { throw new Error("Cancellation is not a disconnection"); } });
  try {
    loop.wake(); loop.pause(); loop.wake();
    await Bun.sleep(15);
    expect(calls).toBe(2);
  } finally { loop.dispose(); }
});

test("a run that ends without failing is not repeated", async () => {
  let calls = 0;
  const loop = createReconnectLoop({ terms, run: async () => { calls++; }, onError: () => {} });
  try {
    loop.wake();
    await Bun.sleep(100);
    expect(calls).toBe(1);
  } finally { loop.dispose(); }
});
