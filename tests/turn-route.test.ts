import { goDatabase } from "./go-store";
import { expect, setSystemTime, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HostTurns } from "../src/server/host-turns";
import { LocalTurnDelivery, DeliveryError, type DeliveryTicket } from "../src/hosts/routes/local";
import { PaseoRoute } from "../src/hosts/routes/paseo";
import type { TurnRoute } from "../src/hosts/turn-route";

const ids = ["paseo", "cmux-claude", "codex-queue", "cmux-type", "pull"];
async function fixture(id: string) {
  const dir = await mkdtemp(join(tmpdir(), "tether-route-"));
  const db = goDatabase([["doc", "/doc.md", "machine"]]), turns = new HostTurns(db);
  const recipientId = id === "paseo" ? "paseo:agent" : id === "cmux-claude" || id === "pull" ? "claude:agent" : "codex:agent";
  const hostId = id === "paseo" ? "paseo-host" : id === "pull" ? "tether:terminal" : "tether:cmux";
  let idle = true, blocker: "draft" | "dialog" | undefined, failure: DeliveryError | undefined;
  const sends: Array<DeliveryTicket | { threadId: string; text: string }> = [];
  const hook = async () => writeFile(join(dir, `${recipientId.split(":")[0]}-hook-sessions.json`), JSON.stringify({ sessions: { agent: {
    sessionId: "agent", workspaceId: "11111111-1111-1111-1111-111111111111", surfaceId: "22222222-2222-2222-2222-222222222222",
    agentLifecycle: idle ? "idle" : "working", pid: 1234, pidStartSeconds: 42, updatedAt: 100,
  } } }));
  await hook();
  const local = new LocalTurnDelivery(turns, { hookDir: dir, alive: async () => true, probe: () => true,
    sendReady: async () => true, inputBlocker: async () => blocker, codexReady: async () => id === "codex-queue",
    send: async ticket => { sends.push(local.redeem(ticket, "cmux-send")); if (failure) throw failure; },
    codexQueue: async (threadId, text) => { sends.push({ threadId, text }); if (failure) throw failure; },
  });
  turns.register({ documentId: "doc", path: "/doc.md", machineId: "machine", agentId: "role", recipientId, hostId, owner: "local" });
  const route: TurnRoute = id === "paseo" ? new PaseoRoute(turns) : local.route(recipientId, hostId, id === "codex-queue");
  const lease = () => turns.lease("local", hostId, "fake-plugin");
  return { turns, local, route, recipientId, hostId, sends, lease,
    signal: (review?: string) => turns.prepare("doc", "role", "press", review),
    /** A lost answer by default; `false`: the host proves nothing reached the agent. */
    setFailure: (typingStarted = true) => { failure = new DeliveryError(typingStarted ? "lost confirmation" : "not typed", typingStarted); },
    clearFailure: () => { failure = undefined; },
    setBusy: async () => { idle = false; await hook(); },
    setBlocker: (value: "draft" | "dialog") => { blocker = value; },
    close: async () => {
      // No service or profile is started by these tests; close only fixture-owned watchers.
      if (id === "paseo") { const token = lease().token; turns.release("local", hostId, token); }
      local.stop(); db.close(); await rm(dir, { recursive: true, force: true });
    },
  };
}

for (const id of ids) {
  test(`${id} implements the route contract and never resends a stale claimed press`, async () => {
    const f = await fixture(id);
    try {
      expect(f.route.id).toBe(id);
      expect(f.route.supports(f.recipientId, f.hostId, id === "codex-queue")).toBe(true);
      if (id === "codex-queue" || id === "cmux-type") {
        const other = f.local.route(f.recipientId, f.hostId, id !== "codex-queue");
        expect(other.id).toBe(id === "codex-queue" ? "cmux-type" : "codex-queue");
        expect(other.supports(f.recipientId, f.hostId, id === "codex-queue")).toBe(false);
      }
      expect(f.route.supports(f.recipientId, "wrong-host")).toBe(id === "paseo");
      const signal = f.signal();
      if (id !== "paseo") f.turns.enqueue(signal);
      const first = await f.route.deliver(signal);
      if (id === "paseo") {
        expect(first.state).toBe("pending");
        const token = f.lease().token;
        f.turns.update("local", f.hostId, token, signal.signalId, "claim");
        expect((await f.route.deliver(signal)).state).toBe("claimed");
        f.turns.update("local", f.hostId, token, signal.signalId, "accepted");
      } else if (id === "pull") {
        expect(first.state).toBe("pending");
        const result = await f.local.pull({ documentId: "doc", roleId: "role", recipientId: f.recipientId, timeoutMs: 0 });
        expect(result.turn?.signalId).toBe(signal.signalId);
      } else {
        // cmux keeps nothing to look a Go up by: it is sent, and the agent's first call proves arrival.
        expect(first.state).toBe("sent");
        expect(f.sends).toHaveLength(1);
        const sent = f.sends[0]!;
        if (id === "codex-queue") expect(sent).toMatchObject({ threadId: "agent" });
        else expect(sent).toMatchObject({ via: id === "cmux-type" ? "type" : "message" });
      }
      expect((await f.route.deliver(signal)).state).toBe(id === "paseo" || id === "pull" ? "accepted" : "sent");
      expect(f.sends).toHaveLength(id === "paseo" || id === "pull" ? 0 : 1);
    } finally { await f.close(); }
  });
}

for (const id of ["cmux-claude", "codex-queue", "cmux-type"]) {
  test(`${id} treats a lost answer as sent, never resending`, async () => {
    const f = await fixture(id);
    try {
      f.setFailure();
      const signal = f.turns.enqueue(f.signal());
      expect((await f.route.deliver(signal)).state).toBe("sent");
      expect((await f.route.deliver(signal)).state).toBe("sent");
      expect(f.sends).toHaveLength(1);
    } finally { await f.close(); }
  });
  test(`${id} holds busy or dialog-blocked recipients`, async () => {
    const f = await fixture(id);
    try {
      await f.setBusy();
      const signal = f.turns.enqueue(f.signal());
      expect((await f.route.deliver(signal)).state).toBe("pending");
      expect(f.sends).toHaveLength(0);
    } finally { await f.close(); }
    const blocked = await fixture(id);
    try {
      blocked.setBlocker("dialog");
      expect((await blocked.route.deliver(blocked.turns.enqueue(blocked.signal()))).state).toBe("pending");
      expect(blocked.sends).toHaveLength(0);
    } finally { await blocked.close(); }
  });
}

test("a send that never reached the agent is retried once at its retry time, by a single timer and no tick", async () => {
  const f = await fixture("cmux-claude");
  // Record the timers of a second to a minute (the route's range; the Go store's two-hour expiry passes through); run them by hand.
  const realSet = globalThis.setTimeout, realClear = globalThis.clearTimeout;
  const timers = new Map<unknown, { ms: number; run: () => void }>();
  globalThis.setTimeout = ((run: () => void, ms = 0, ...rest: unknown[]) => {
    if (ms < 1000 || ms > 60_000) return realSet(run, ms, ...rest);
    const handle = realSet(() => {}, 0);
    timers.set(handle, { ms, run });
    return handle;
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((handle: unknown) => { timers.delete(handle); realClear(handle as ReturnType<typeof setTimeout>); }) as typeof clearTimeout;
  const until = async (check: () => boolean) => { const end = Date.now() + 3000; while (!check()) { if (Date.now() > end) throw new Error("condition not reached"); await Bun.sleep(5); } };
  try {
    f.setFailure(false);
    f.local.start();
    const signal = f.turns.enqueue(f.signal());
    await until(() => f.turns.signal(signal.signalId)?.reason?.startsWith("Not sent through") === true);
    await Bun.sleep(50);
    expect(f.turns.signal(signal.signalId)?.state).toBe("pending");
    expect(f.sends).toHaveLength(1);
    // One timer, due when the retry is: nothing else looks while the Go waits.
    expect([...timers.values()].map(timer => timer.ms)).toEqual([expect.any(Number)]);
    const [handle, timer] = [...timers][0]!;
    expect(timer.ms).toBeGreaterThan(9_000); expect(timer.ms).toBeLessThanOrEqual(10_000);
    f.clearFailure();
    await Bun.sleep(200);
    expect(f.sends).toHaveLength(1);
    // At its retry time the Go is sent, and no timer remains.
    setSystemTime(new Date(Date.now() + 10_001));
    timers.delete(handle); timer.run();
    await until(() => f.turns.signal(signal.signalId)?.state === "sent");
    expect(f.sends).toHaveLength(2);
    await Bun.sleep(50);
    expect(timers.size).toBe(0);
  } finally {
    globalThis.setTimeout = realSet; globalThis.clearTimeout = realClear; setSystemTime();
    await f.close();
  }
});

test("Paseo reads the plugin's claim without sending or reclaiming", async () => {
  const f = await fixture("paseo");
  try {
    const signal = (await f.route.deliver(f.signal())).signal;
    const token = f.lease().token;
    f.turns.availability("local", f.hostId, token, f.recipientId, "permission needed");
    f.turns.update("local", f.hostId, token, signal.signalId, "claim");
    expect((await f.route.deliver(signal)).state).toBe("claimed");
    expect(f.sends).toHaveLength(0);
  } finally { await f.close(); }
});

test("each route declares whether it can look a Go up and whether it carries the review", async () => {
  const declared: Record<string, unknown> = {};
  for (const id of ids) { const f = await fixture(id); try { declared[id] = f.route.abilities; } finally { await f.close(); } }
  expect(declared).toEqual({
    paseo: { lookup: true, carries: true }, pull: { lookup: true, carries: true },
    "cmux-claude": { lookup: false, carries: true }, "codex-queue": { lookup: false, carries: true },
    "cmux-type": { lookup: false, carries: false },
  });
});

const review = JSON.stringify({ threads: [{ id: "a-1", messages: [{ actor: "human", body: "Line one\n- a list item\n`code` <b> \"quoted\" 'single' $(x)\u0007" }] }] });
for (const id of ["cmux-claude", "codex-queue", "cmux-type"]) {
  test(`${id} sends ${id === "cmux-type" ? "only the ID-built line, since typed text can't carry the review" : "the Go with its review, byte for byte"}`, async () => {
    const f = await fixture(id);
    try {
      const signal = f.turns.enqueue(f.signal(review));
      expect(signal.text).toContain("<tether-review>");
      await f.route.deliver(signal);
      const sent = f.sends[0] as { text: string };
      expect(sent.text).toBe(id === "cmux-type" ? `tether-turn: take your next turn on document id:doc signal ${signal.signalId}` : signal.text);
    } finally { await f.close(); }
  });
}

for (const id of ["cmux-claude", "codex-queue", "cmux-type"]) {
  test(`${id} keeps draft blockers specific to typed delivery`, async () => {
    const f = await fixture(id);
    try {
      f.setBlocker("draft");
      const receipt = await f.route.deliver(f.turns.enqueue(f.signal()));
      expect(receipt.state).toBe(id === "cmux-type" ? "pending" : "sent");
      expect(f.sends).toHaveLength(id === "cmux-type" ? 0 : 1);
    } finally { await f.close(); }
  });
}
