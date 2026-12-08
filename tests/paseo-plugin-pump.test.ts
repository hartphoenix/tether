import { expect, mock, test } from "bun:test";
import { acceptBatch, disconnect, getState, lendOpener, setState } from "../integrations/paseo/client/state";
import type { PumpBatch } from "../integrations/paseo/shared/contracts";
// Native platform detection is irrelevant to this pump test; mounted openers supply capability.
mock.module("../integrations/paseo/client/web", () => ({ isDesktop: () => false }));
// Keep React Native globals out of the root DOM typecheck; the plugin has its own tsc check.
const pumpModule = "../integrations/paseo/client/pump";
const { startPump } = await import(pumpModule) as { startPump: (client: unknown, timing?: { now?: () => number; sleep?: (ms: number) => Promise<unknown> }) => () => void };
const tick = () => Bun.sleep(5);
const batch = (generation: string, daemon: string, revision: number): PumpBatch => ({
  connection: { generation, tetherPath: "", profile: generation }, revision, folio: [], notices: {}, intents: [], buttons: true,
  status: { connected: true, tether: daemon, error: null },
});

type Subscription = { name: string; input: any; push: (event: unknown) => void; close: () => void; released: boolean };
/**
 * A stand-in for Paseo's plugin client: records each subscription, so a test pushes its events and closes it as the plugin
 * server would, and answers RPCs with `rpc`. While `refuse()` holds, a subscription is refused (its `ready` rejects).
 */
function fakeClient(rpc: (contract: { name: string }, input: unknown) => Promise<unknown> = async () => ({}), refuse: () => boolean = () => false) {
  const subscriptions: Subscription[] = [];
  const client = {
    rpc,
    openPanel: () => {},
    subscribe: (contract: { name: string }, input: unknown, onEvent: (event: unknown) => void, options: { onClosed?: (closed: unknown) => void } = {}) => {
      const subscription: Subscription = { name: contract.name, input, released: false, push: event => { if (!subscription.released) onEvent(event); }, close: () => options.onClosed?.({ reason: "closed" }) };
      subscriptions.push(subscription);
      return Object.assign(() => { subscription.released = true; }, { ready: refuse() ? Promise.reject(new Error("plugin server gone")) : Promise.resolve() });
    },
  };
  return { client, subscriptions };
}

test("client pump subscribes, follows generations, clears stale state when the plugin closes it, and subscribes again", async () => {
  disconnect();
  setState({ query: "keep filter", scope: "all" });
  const waits: number[] = [];
  const { client, subscriptions } = fakeClient();
  const stop = startPump(client, { sleep: async ms => { waits.push(ms); } });
  try {
    expect(subscriptions).toHaveLength(1);
    expect(subscriptions[0]).toMatchObject({ name: "tether.events", input: { executor: false, agentChat: false } });
    subscriptions[0]!.push(batch("A", "daemon-A", 100)); await tick();
    expect(getState().connection?.generation).toBe("A");
    subscriptions[0]!.push(batch("B", "daemon-B", 1)); await tick();
    expect(getState().connection?.generation).toBe("B");
    subscriptions[0]!.close(); await tick();
    expect(getState()).toMatchObject({ connection: null, folio: null, notices: {}, query: "keep filter", scope: "all" });
    expect(waits).toEqual([500]);
    expect(subscriptions).toHaveLength(2);
    expect(subscriptions[1]!.input).toEqual({ executor: false, agentChat: false });
    stop();
    expect(subscriptions[1]!.released).toBe(true);
    subscriptions[1]!.push(batch("late", "late", 5)); await tick();
    expect(getState().connection).toBeNull();
  } finally { stop(); }
});

test("an opener arriving resubscribes as an executor, and acknowledgements keep the generation of the delivered intent", async () => {
  disconnect();
  const acknowledgements: any[] = [];
  const opened: string[] = [];
  const { client, subscriptions } = fakeClient(async (contract, input) => {
    if (contract.name === "tether.ack") acknowledgements.push(input);
    return { acknowledged: 1 };
  });
  const stop = startPump(client);
  let release = () => {};
  try {
    expect(subscriptions[0]!.input).toEqual({ executor: false, agentChat: false });
    release = lendOpener(intent => { opened.push(intent.id); }, () => {});
    await tick();
    expect(subscriptions[0]!.released).toBe(true);
    expect(subscriptions).toHaveLength(2);
    expect(subscriptions[1]!.input).toEqual({ executor: true, agentChat: false });
    subscriptions[1]!.push({ ...batch("A", "daemon-A", 1), intents: [{ id: "open", workspaceId: "w", url: "http://127.0.0.1:1/s/view-test/" }] });
    await tick();
    expect(opened).toEqual(["open"]);
    expect(acknowledgements).toEqual([{ ids: ["open"], generation: "A" }]);
    acceptBatch(batch("B", "daemon-B", 0));
  } finally { stop(); release(); await tick(); }
});

test("a refused subscription backs off, stops after five minutes with Reconnect, and restarts on reconnect or a person's return", async () => {
  disconnect();
  const { reconnect } = await import(pumpModule) as { reconnect: () => void };
  let clock = 0, failing = true;
  const waits: number[] = [], reconnects: unknown[] = [];
  const { client, subscriptions } = fakeClient(async contract => {
    if (contract.name === "tether.reconnect") reconnects.push(contract.name);
    return { restarted: true };
  }, () => failing);
  const stop = startPump(client, { now: () => clock, sleep: async (ms: number) => { waits.push(ms); clock += ms; } });
  try {
    for (let i = 0; i < 100 && !getState().status.stopped; i++) await tick();
    expect(getState().status).toMatchObject({ connected: false, stopped: true });
    expect(getState().status.error).toContain("Reconnect");
    expect(waits.slice(0, 8)).toEqual([500, 1000, 2000, 4000, 8000, 16000, 30000, 30000]);
    const stopped = subscriptions.length;
    await tick();
    expect(subscriptions.length).toBe(stopped);
    failing = false;
    reconnect();
    await tick();
    expect(subscriptions.length).toBe(stopped + 1);
    // A running subscription whose server-side connection stopped asks the server to restart it on the person's return.
    setState({ status: { connected: false, tether: null, error: "Tether could not be reached.", stopped: true } });
    reconnect();
    await tick();
    expect(reconnects).toEqual(["tether.reconnect"]);
  } finally { stop(); }
});
