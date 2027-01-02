import { expect, mock, spyOn, test } from "bun:test";
import type { TetherConnection } from "../integrations/paseo/server/connection";

// Each connection attempt follows the next step of `plan`: fail at the host, fail at Tether, or connect and end cleanly.
type Step = "host" | "tether" | "connect";
let plan: Step[] = [], attempt = 0;
const step = () => plan[Math.min(attempt, plan.length - 1)]!;
mock.module("../integrations/paseo/server/turn-sdk", () => ({
  createTurnHost: () => {
    if (step() === "host") { attempt++; throw new Error("connect failed token=secret-credential-value"); }
    return { hostId: "paseo-host", home: "/tmp", agent: () => { throw new Error("unused"); }, disconnected: () => () => {}, close: async () => {} };
  },
}));
mock.module("../integrations/paseo/server/turn-transport", () => ({
  connectTurnTransport: async () => {
    if (step() === "tether") { attempt++; throw new Error("tether refused secret-credential-value"); }
    return {
      command: async (input: Record<string, unknown>) => input.action === "lease" ? { token: "lease-1", until: Date.now() + 60_000 } : {},
      // A dropped host socket aborts the stream, which then ends without throwing.
      events: async () => { attempt++; },
    };
  },
}));
mock.module("../integrations/paseo/server/turn-dispatcher", () => ({
  TurnDispatcher: class { update() {} stop() {} wake() {} },
  waitForTurnConnection: () => Bun.sleep(1),
}));
const { startTurnAdapter } = await import("../integrations/paseo/server/turn-adapter");

async function linesFor(steps: Step[], attempts: number): Promise<string[]> {
  plan = steps; attempt = 0;
  const lines: string[] = [];
  const spy = spyOn(console, "error").mockImplementation((...args: unknown[]) => { lines.push(args.join(" ")); });
  const lifetime = new AbortController();
  try {
    startTurnAdapter({} as TetherConnection, lifetime.signal, { paseo: {} as Parameters<typeof startTurnAdapter>[2]["paseo"], host: { id: "paseo-host" } });
    for (let i = 0; i < 200 && attempt < attempts; i++) await Bun.sleep(5);
    expect(attempt).toBeGreaterThanOrEqual(attempts);
    return lines;
  } finally { lifetime.abort(); spy.mockRestore(); }
}

const host = "[tether] Go adapter cannot connect (stage: host).", tether = "[tether] Go adapter cannot connect (stage: tether).";

test("a failing host connection writes one fixed line per change of failing stage", async () => {
  expect(await linesFor(["host", "host", "tether"], 6)).toEqual([host, tether]);
});

test("a failure after a successful connection is written again", async () => {
  expect(await linesFor(["host", "connect", "host"], 6)).toEqual([host, host]);
});
