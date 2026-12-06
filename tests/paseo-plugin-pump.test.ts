import { expect, mock, test } from "bun:test";
import { acceptBatch, disconnect, getState, lendOpener, setState } from "../integrations/paseo/client/state";
import type { PumpBatch } from "../integrations/paseo/shared/contracts";
// Native platform detection is irrelevant to this pump test; mounted openers supply capability.
mock.module("../integrations/paseo/client/web", () => ({ isDesktop: () => false }));
// Keep React Native globals out of the root DOM typecheck; the plugin has its own tsc check.
const pumpModule = "../integrations/paseo/client/pump";
const { startPump } = await import(pumpModule) as { startPump: (client: { rpc: (contract: { name: string }, input: unknown) => Promise<unknown> }) => () => void };
const tick = () => Bun.sleep(5);
const batch = (generation: string, daemon: string, revision: number): PumpBatch => ({
  connection: { generation, tetherPath: "", profile: generation }, revision, folio: [], notices: {}, intents: [], buttons: true,
  status: { connected: true, tether: daemon, error: null },
});

test("client pump bootstraps, changes generations, and clears stale state after RPC failure", async () => {
  disconnect();
  setState({ query: "keep filter", scope: "all" });
  const calls: any[] = [];
  let resolve!: (value: PumpBatch) => void;
  let reject!: (cause: Error) => void;
  const stop = startPump({
    rpc: (_contract: unknown, input: unknown) => {
      calls.push(input);
      return new Promise<PumpBatch>((done, fail) => { resolve = done; reject = fail; });
    },
  } as unknown as Parameters<typeof startPump>[0]);
  try {
    expect(calls[0]).toMatchObject({ generation: null, revision: -1 });
    resolve(batch("A", "daemon-A", 100)); await tick();
    expect(calls[1]).toMatchObject({ generation: "A", revision: 100 });
    resolve(batch("B", "daemon-B", 1)); await tick();
    expect(calls[2]).toMatchObject({ generation: "B", revision: 1 });
    reject(new Error("transport failure")); await tick();
    expect(getState()).toMatchObject({ connection: null, folio: null, notices: {}, query: "keep filter", scope: "all" });
    await Bun.sleep(1050);
    expect(calls[3]).toMatchObject({ generation: null, revision: -1 });
    stop(); resolve(batch("late", "late", 5)); await tick();
    expect(getState().connection).toBeNull();
  } finally { stop(); }
});

test("pump acknowledgements keep the generation of the delivered intent", async () => {
  disconnect();
  const acknowledgements: any[] = [];
  const opened: string[] = [];
  const release = lendOpener(intent => { opened.push(intent.id); }, () => {});
  let next!: (value: PumpBatch) => void;
  let first = true;
  const stop = startPump({
    rpc: (contract: { name: string }, input: unknown) => {
      if (contract.name === "tether.ack") { acknowledgements.push(input); return Promise.resolve({ acknowledged: 1 }); }
      if (first) {
        first = false;
        return Promise.resolve({ ...batch("A", "daemon-A", 1), intents: [{ id: "open", workspaceId: "w", url: "http://127.0.0.1:1/s/view-test/" }] });
      }
      return new Promise<PumpBatch>(resolve => { next = resolve; });
    },
  } as unknown as Parameters<typeof startPump>[0]);
  try {
    await tick();
    expect(opened).toEqual(["open"]);
    expect(acknowledgements).toEqual([{ ids: ["open"], generation: "A" }]);
    acceptBatch(batch("B", "daemon-B", 0));
  } finally { stop(); release(); next(batch("B", "daemon-B", 0)); await tick(); }
});

test("a failing pump backs off, stops after five minutes with Reconnect, and restarts on reconnect or a person's return", async () => {
  disconnect();
  const { reconnect } = await import(pumpModule) as { reconnect: () => void };
  let clock = 0, failing = true, pumps = 0;
  const waits: number[] = [], reconnects: unknown[] = [];
  const stop = (startPump as any)({
    rpc: async (contract: { name: string }) => {
      if (contract.name === "tether.reconnect") { reconnects.push(contract.name); return { restarted: true }; }
      pumps++;
      if (failing) throw new Error("plugin server gone");
      return new Promise(() => {});
    },
  }, { now: () => clock, sleep: async (ms: number) => { waits.push(ms); clock += ms; } });
  try {
    for (let i = 0; i < 100 && !getState().status.stopped; i++) await tick();
    expect(getState().status).toMatchObject({ connected: false, stopped: true });
    expect(getState().status.error).toContain("Reconnect");
    expect(waits.slice(0, 8)).toEqual([500, 1000, 2000, 4000, 8000, 16000, 30000, 30000]);
    const stopped = pumps;
    await tick();
    expect(pumps).toBe(stopped);
    failing = false;
    reconnect();
    await tick();
    expect(pumps).toBe(stopped + 1);
    // A running pump whose server-side connection stopped asks the server to restart it on the person's return.
    setState({ status: { connected: false, tether: null, error: "Tether could not be reached.", stopped: true } });
    reconnect();
    await tick();
    expect(reconnects).toEqual(["tether.reconnect"]);
  } finally { stop(); }
});
