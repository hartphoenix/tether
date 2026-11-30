import { expect, mock, spyOn, test } from "bun:test";

// The host connection fails twice with a credential-shaped error, then Tether's connection fails.
let hostAttempts = 0;
mock.module("../integrations/paseo/server/turn-sdk", () => ({
  connectTurnHost: async () => {
    if (++hostAttempts <= 2) throw new Error("connect failed token=secret-credential-value");
    return { hostId: "paseo-host", home: "/tmp", agent: () => { throw new Error("unused"); }, disconnected: () => () => {}, close: async () => {} };
  },
}));
mock.module("../integrations/paseo/server/turn-transport", () => ({
  connectTurnTransport: async () => { throw new Error("tether refused secret-credential-value"); },
}));
mock.module("../integrations/paseo/server/turn-dispatcher", () => ({
  TurnDispatcher: class {},
  waitForTurnConnection: () => Bun.sleep(1),
}));
const { startTurnAdapter } = await import("../integrations/paseo/server/turn-adapter");

test("a failing host connection writes one fixed line per change of failing stage", async () => {
  const lines: string[] = [];
  const spy = spyOn(console, "error").mockImplementation((...args: unknown[]) => { lines.push(args.join(" ")); });
  const lifetime = new AbortController();
  try {
    startTurnAdapter(async () => ({}), lifetime.signal);
    for (let i = 0; i < 100 && hostAttempts < 6; i++) await Bun.sleep(5);
    expect(hostAttempts).toBeGreaterThanOrEqual(6);
    expect(lines).toEqual(["[tether] Go adapter cannot connect (stage: host).", "[tether] Go adapter cannot connect (stage: tether)."]);
  } finally { lifetime.abort(); spy.mockRestore(); }
});
