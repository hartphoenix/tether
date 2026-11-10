import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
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
  const db = new Database(":memory:"), turns = new HostTurns(db);
  const recipientId = id === "paseo" ? "paseo:agent" : id === "cmux-claude" || id === "pull" ? "claude:agent" : "codex:agent";
  const hostId = id === "paseo" ? "paseo-host" : id === "pull" ? "tether:terminal" : "tether:cmux";
  let idle = true, blocker: "draft" | "dialog" | undefined, failures = false, proofs = 0;
  const sends: Array<DeliveryTicket | { threadId: string; text: string }> = [];
  const hook = async () => writeFile(join(dir, `${recipientId.split(":")[0]}-hook-sessions.json`), JSON.stringify({ sessions: { agent: {
    sessionId: "agent", workspaceId: "11111111-1111-1111-1111-111111111111", surfaceId: "22222222-2222-2222-2222-222222222222",
    agentLifecycle: idle ? "idle" : "working", pid: 1234, pidStartSeconds: 42, updatedAt: 100,
  } } }));
  await hook();
  const local = new LocalTurnDelivery(turns, { hookDir: dir, alive: async () => { proofs++; return true; }, probe: () => true,
    sendReady: async () => true, inputBlocker: async () => blocker, codexReady: async () => id === "codex-queue",
    send: async ticket => { sends.push(local.redeem(ticket, "cmux-send")); if (failures) throw new DeliveryError("lost confirmation", true); },
    codexQueue: async (threadId, text) => { sends.push({ threadId, text }); if (failures) throw new DeliveryError("lost confirmation", true); },
  });
  turns.register({ documentId: "doc", path: "/doc.md", machineId: "machine", agentId: "role", recipientId, hostId, owner: "local", behavior: "steer" });
  const route: TurnRoute = id === "paseo" ? new PaseoRoute(turns) : local.routes.find(route => route.id === id)!;
  const lease = () => turns.lease("local", hostId, "fake-plugin");
  return { turns, local, route, recipientId, hostId, sends, lease, proofs: () => proofs,
    signal: () => turns.prepare("doc", "role", "press"),
    setFailure: () => { failures = true; },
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
      expect(f.route.supports(f.recipientId, f.hostId)).toBe(true);
      expect(f.route.supports(f.recipientId, "wrong-host")).toBe(id === "paseo");
      expect(f.route.instruction()).toContain(id === "pull" ? "turn wait" : id === "paseo" ? "tether-turn" : "Go presses");
      const signal = f.signal();
      if (id !== "paseo") f.turns.enqueue(signal);
      const first = await f.route.deliver(signal);
      if (id === "paseo") {
        expect(first.state).toBe("pending");
        const token = f.lease().token;
        expect((await f.route.probe(f.recipientId)).state).toBe("alive");
        f.turns.update("local", f.hostId, token, signal.signalId, "claim");
        expect((await f.route.deliver(signal)).state).toBe("claimed");
        f.turns.update("local", f.hostId, token, signal.signalId, "accepted");
      } else if (id === "pull") {
        expect(first.state).toBe("pending");
        const result = await f.local.pull({ documentId: "doc", roleId: "role", recipientId: f.recipientId, timeoutMs: 0 });
        expect(result.turn?.signalId).toBe(signal.signalId);
      } else {
        expect(first.state).toBe("accepted");
        expect(f.sends).toHaveLength(1);
        const sent = f.sends[0]!;
        if (id === "codex-queue") expect(sent).toMatchObject({ threadId: "agent" });
        else expect(sent).toMatchObject({ via: id === "cmux-type" ? "type" : "message" });
      }
      expect((await f.route.deliver(signal)).state).toBe("accepted");
      expect(f.sends).toHaveLength(id === "paseo" || id === "pull" ? 0 : 1);
    } finally { await f.close(); }
  });
}

for (const id of ["cmux-claude", "codex-queue", "cmux-type"]) {
  test(`${id} preserves uncertain delivery without resending`, async () => {
    const f = await fixture(id);
    try {
      f.setFailure();
      const signal = f.turns.enqueue(f.signal());
      expect((await f.route.deliver(signal)).state).toBe("uncertain");
      expect((await f.route.deliver(signal)).state).toBe("uncertain");
      expect(f.sends).toHaveLength(1);
    } finally { await f.close(); }
  });
  test(`${id} holds busy or dialog-blocked recipients and caches process proof`, async () => {
    const f = await fixture(id);
    try {
      expect((await f.route.probe(f.recipientId)).state).toBe("idle");
      expect((await f.route.probe(f.recipientId)).state).toBe("idle");
      expect(f.proofs()).toBe(1);
      await f.setBusy();
      const signal = f.turns.enqueue(f.signal());
      expect((await f.route.deliver(signal)).state).toBe("pending");
      expect(f.sends).toHaveLength(0);
    } finally { await f.close(); }
    const blocked = await fixture(id);
    try {
      blocked.setBlocker("dialog");
      expect((await blocked.route.probe(blocked.recipientId)).state).toBe("blocked");
      expect((await blocked.route.deliver(blocked.turns.enqueue(blocked.signal()))).state).toBe("pending");
      expect(blocked.sends).toHaveLength(0);
    } finally { await blocked.close(); }
  });
}

test("Paseo reads plugin uncertainty and availability without sending or reclaiming", async () => {
  const f = await fixture("paseo");
  try {
    expect((await f.route.probe(f.recipientId)).state).toBe("unknown");
    const signal = (await f.route.deliver(f.signal())).signal;
    const token = f.lease().token;
    f.turns.availability("local", f.hostId, token, f.recipientId, "permission needed");
    expect(await f.route.probe(f.recipientId)).toEqual({ state: "blocked", reason: "permission needed" });
    f.turns.update("local", f.hostId, token, signal.signalId, "claim");
    f.turns.update("local", f.hostId, token, signal.signalId, "uncertain");
    expect((await f.route.deliver(signal)).state).toBe("uncertain");
    expect(f.sends).toHaveLength(0);
  } finally { await f.close(); }
});

for (const id of ["cmux-claude", "codex-queue", "cmux-type"]) {
  test(`${id} keeps draft blockers specific to typed delivery`, async () => {
    const f = await fixture(id);
    try {
      f.setBlocker("draft");
      expect((await f.route.probe(f.recipientId)).state).toBe(id === "cmux-type" ? "blocked" : "idle");
      const receipt = await f.route.deliver(f.turns.enqueue(f.signal()));
      expect(receipt.state).toBe(id === "cmux-type" ? "pending" : "accepted");
      expect(f.sends).toHaveLength(id === "cmux-type" ? 0 : 1);
    } finally { await f.close(); }
  });
}
