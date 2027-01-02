import { expect, mock, test } from "bun:test";
import type { TetherConnection } from "../integrations/paseo/server/connection";

// The adapter's host and Tether connection, faked. `hostReachable` decides whether Paseo can be reached.
const commands: Array<Record<string, unknown>> = [];
let inventories = 0, hostReachable = true, hostAttempts = 0;
let endStream = () => {};
mock.module("../integrations/paseo/server/turn-sdk", () => ({
  createTurnHost: () => {
    hostAttempts++;
    if (!hostReachable) throw new Error("Paseo is not running");
    return { hostId: "paseo-host", home: "/tmp", agent: () => { throw new Error("unused"); }, disconnected: () => () => {}, close: async () => {},
      inventory: async () => { inventories++; return { agents: [{ id: "paseo:a", name: `Agent ${inventories}` }], workspaces: [] }; } };
  },
}));
mock.module("../integrations/paseo/server/turn-transport", () => ({
  connectTurnTransport: async () => ({
    command: async (input: Record<string, unknown>) => { commands.push(input); return input.action === "lease" ? { token: "lease-1", until: Date.now() + 45_000 } : {}; },
    events: () => new Promise<void>(resolve => { endStream = resolve; }),
  }),
}));
const waits: number[] = [];
let blockWaits = false;
let clock = 0;
mock.module("../integrations/paseo/server/turn-dispatcher", () => ({
  TurnDispatcher: class { update() {} stop() {} wake() {} },
  // With `blockWaits`, a backoff ends only when its signal does, as a long real one would.
  waitForTurnConnection: async (ms: number, signal: AbortSignal) => {
    waits.push(ms);
    if (blockWaits) { await new Promise<void>(resolve => { if (signal.aborted) resolve(); else signal.addEventListener("abort", () => resolve(), { once: true }); }); return; }
    clock += ms; await Bun.sleep(0);
  },
}));
const { startTurnAdapter } = await import("../integrations/paseo/server/turn-adapter");

const until = async (condition: () => boolean) => { for (let i = 0; i < 400 && !condition(); i++) await Bun.sleep(5); expect(condition()).toBe(true); };

const fakeHost = { paseo: {} as Parameters<typeof startTurnAdapter>[2]["paseo"], host: { id: "paseo-host" } };

test("a connected adapter renews nothing and reports inventory only on connect, on Paseo's events and before listing agents", async () => {
  commands.length = 0; inventories = 0; hostReachable = true;
  const lifetime = new AbortController();
  const adapter = startTurnAdapter({} as TetherConnection, lifetime.signal, fakeHost);
  try {
    await until(() => adapter.status().connected);
    expect(commands.map(c => c.action)).toEqual(["lease", "inventory"]);
    await Bun.sleep(200);
    expect(commands.map(c => c.action)).toEqual(["lease", "inventory"]);
    adapter.inventoryChanged(); adapter.inventoryChanged(); adapter.inventoryChanged();
    await until(() => inventories === 3);
    await Bun.sleep(20);
    // Three events during one report make one more report, not three.
    expect(inventories).toBe(3);
    await adapter.menu({ action: "reach" });
    expect(commands.slice(-2).map(c => c.action)).toEqual(["inventory", "agent-menu"]);
    await adapter.menu({ action: "rename" });
    expect(commands.slice(-2).map(c => c.action)).toEqual(["agent-menu", "agent-menu"]);
  } finally { lifetime.abort(); endStream(); }
});

test("a failing adapter backs off, stops after five minutes, and a person's action restarts it", async () => {
  commands.length = 0; hostReachable = false; hostAttempts = 0; waits.length = 0; clock = 0;
  const lifetime = new AbortController();
  const errors = console.error;
  console.error = () => {};
  let changes = 0;
  const adapter = startTurnAdapter({} as TetherConnection, lifetime.signal, { ...fakeHost, now: () => clock, changed: () => { changes++; } });
  try {
    await until(() => adapter.status().stage === "stopped");
    expect(adapter.stopped()).toBe(true);
    expect(changes).toBe(2);
    expect(waits.slice(0, 8)).toEqual([500, 1000, 2000, 4000, 8000, 16000, 30000, 30000]);
    expect(clock).toBeGreaterThanOrEqual(5 * 60_000);
    const attempts = hostAttempts;
    await Bun.sleep(50);
    expect(hostAttempts).toBe(attempts);
    // A Go press restarts it and waits for the connection.
    hostReachable = true;
    await adapter.menu({ action: "go" });
    expect(adapter.status().connected).toBe(true);
    expect(commands.at(-1)).toMatchObject({ action: "agent-menu", input: { action: "go" } });
    expect(adapter.reconnect()).toBe(false);
    expect(adapter.stopped()).toBe(false);
  } finally { console.error = errors; lifetime.abort(); endStream(); }
});

test("a Go press during a long backoff wakes it instead of waiting it out", async () => {
  hostReachable = false; waits.length = 0; clock = 0;
  const lifetime = new AbortController();
  const errors = console.error;
  console.error = () => {};
  // Fails until the backoff reaches a wait that only a person's action ends.
  const adapter = startTurnAdapter({} as TetherConnection, lifetime.signal, { ...fakeHost, now: () => clock });
  try {
    blockWaits = true;
    await until(() => waits.length > 0);
    await Bun.sleep(20);
    hostReachable = true;
    const started = Date.now();
    await adapter.menu({ action: "go" });
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(adapter.status().connected).toBe(true);
  } finally { blockWaits = false; console.error = errors; lifetime.abort(); endStream(); }
});
