import { expect, mock, test } from "bun:test";
import type { TetherConnection } from "../integrations/paseo/server/connection";

// The adapter's host and Tether connection, faked: the host never disconnects, and the event stream stays open until the test ends.
const commands: Array<Record<string, unknown>> = [];
mock.module("../integrations/paseo/server/turn-sdk", () => ({
  connectTurnHost: async () => ({ hostId: "paseo-host", home: "/tmp", agent: () => { throw new Error("unused"); }, disconnected: () => () => {}, close: async () => {} }),
}));
mock.module("../integrations/paseo/server/turn-transport", () => ({
  connectTurnTransport: async () => ({
    command: async (input: Record<string, unknown>) => { commands.push(input); return input.action === "lease" ? { token: "lease-1", until: Date.now() + 60_000 } : {}; },
    events: (_hostId: string, _receive: unknown) => new Promise<void>(() => {}),
  }),
}));
const { startTurnAdapter } = await import("../integrations/paseo/server/turn-adapter");

test("an archived Paseo agent is reported to Tether with the adapter's lease", async () => {
  const lifetime = new AbortController();
  const adapter = startTurnAdapter({} as TetherConnection, lifetime.signal);
  try {
    for (let i = 0; i < 100 && !adapter.status().connected; i++) await Bun.sleep(10);
    expect(adapter.status().connected).toBe(true);
    await adapter.archived("agent-7");
    expect(commands.at(-1)).toEqual({ action: "archived", hostId: "paseo-host", token: "lease-1", agentId: "paseo:agent-7" });
  } finally { lifetime.abort(); }
});
