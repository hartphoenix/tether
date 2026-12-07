import { goDatabase } from "./go-store";
import { test, expect } from "bun:test";
import { HostTurns } from "../src/server/host-turns";
import { TurnDispatcher, findTurnInput } from "../integrations/paseo/server/turn-dispatcher";
import type { TurnAgentHandle, TimelinePage, TurnHost } from "../integrations/paseo/server/turn-sdk";
import type { TurnTransport } from "../integrations/paseo/server/turn-transport";

function fixture(createAgent?: TurnHost["createAgent"]) {
  const db = goDatabase([["doc", "/document.md", "file-machine"], ["other-doc", "/other.md", "file-machine"], ["new-doc", "/new.md", "machine"]]), service = new HostTurns(db), lifetime = new AbortController();
  const entries: TimelinePage["entries"] = [];
  let status = "idle", permissions: unknown[] = [], lost = false, log = true;
  const sends: { text: string; options: any }[] = [], watchers = new Set<() => void>(), accessed: string[] = [];
  const handle: TurnAgentHandle = {
    refresh: async () => ({ agent: { status, pendingPermissions: permissions } }),
    subscribe: fn => { watchers.add(fn); return () => { watchers.delete(fn); }; },
    send: async (text, options) => {
      sends.push({ text, options }); status = "running";
      if (log) entries.push({ seq: entries.length + 1, item: { type: "user_message", text, clientMessageId: options.messageId } });
      if (lost) throw new Error("Response lost");
    },
    timeline: { refetch: async options => {
      const selected = options?.direction === "after" ? entries.filter(e => e.seq > options.cursor!.seq).slice(0, options.limit) : entries.slice(-(options?.limit ?? 1));
      const last = selected.at(-1)?.seq ?? 0;
      return { entries: selected, epoch: "session-one", endCursor: { epoch: "session-one", seq: last },
        startCursor: { epoch: "session-one", seq: selected[0]?.seq ?? 0 }, hasOlder: false, hasNewer: entries.some(e => e.seq > last) };
    } },
  };
  service.register({ documentId: "doc", path: "/document.md", machineId: "file-machine", hostId: "host", owner: "owner", agentId: "paseo:agent" });
  const lease = service.lease("owner", "host", "instance");
  const transport: TurnTransport = {
    command: async input => {
      if (input.action === "created") return service.created("owner", "host", lease.token, input.signalId as string, input.agentId as string);
      if (input.action === "verify") return service.verify("owner", "host", lease.token, input.signalId as string);
      if (input.action === "availability") {
        service.availability("owner", "host", lease.token, input.agentId as string, input.reason as string | undefined);
        if (typeof input.running === "boolean") service.activity("owner", "host", lease.token, input.agentId as string, input.running, input.error ? { error: input.error as string } : {});
        return;
      }
      return service.update("owner", "host", lease.token, input.signalId as string, input.action as any, input);
    }, events: async () => {},
  };
  const dispatcher = new TurnDispatcher({ hostId: "host", home: "/nonexistent-tether-test", createAgent, agent: id => { accessed.push(id); return handle; }, disconnected: () => () => {}, close: async () => {} },
    transport, () => lease.token, lifetime.signal, [1, 1]);
  const off = service.subscribe(() => dispatcher.update(service.snapshot("owner", "host")));
  dispatcher.update(service.snapshot("owner", "host"));
  const settle = async () => { for (let i = 0; i < 10; i++) { await dispatcher.settled(); await Promise.resolve(); } };
  return { service, handle, sends, entries, dispatcher, settle, transport, accessed,
    set: (value: { status?: string; permissions?: unknown[]; lost?: boolean; log?: boolean }) => {
      if (value.status) status = value.status; if (value.permissions) permissions = value.permissions;
      if (value.lost !== undefined) lost = value.lost; if (value.log !== undefined) log = value.log;
      for (const wake of watchers) wake();
    },
    press: (operation = "op") => service.enqueue(service.prepare("doc", "paseo:agent", operation)),
    close: () => { lifetime.abort(); dispatcher.stop(); off(); db.close(); },
  };
}

test("a reader can cancel a press before delivery is claimed, and only then", () => {
  const db = goDatabase([["doc", "/document.md", "file-machine"], ["other-doc", "/other.md", "file-machine"], ["new-doc", "/new.md", "machine"]]), turns = new HostTurns(db);
  try {
    turns.lease("local", "host", "worker");
    turns.register({ documentId: "doc", path: "/document.md", machineId: "machine", hostId: "host", owner: "local", agentId: "codex:agent" });
    const first = turns.enqueue(turns.prepare("doc", "codex:agent", "first"));
    expect(turns.agents("doc")[0]).toMatchObject({ state: "underway", cancellable: true });
    expect(turns.cancel("doc", "codex:agent", first.signalId).state).toBe("cancelled");
    expect(turns.cancel("doc", "codex:agent", first.signalId).state).toBe("cancelled");
    expect(turns.agents("doc")[0]).toMatchObject({ state: "ready" });
    const second = turns.enqueue(turns.prepare("doc", "codex:agent", "second"));
    expect(() => turns.cancel("other-doc", "codex:agent", second.signalId)).toThrow("no longer current");
    const lease = turns.lease("local", "host", "worker");
    turns.update("local", "host", lease.token, second.signalId, "claim");
    expect(() => turns.cancel("doc", "codex:agent", second.signalId)).toThrow("already started delivery");
    expect(turns.signal(second.signalId)?.state).toBe("dispatching");
  } finally { db.close(); }
});

test("a role's Go press and lifecycle watcher follow its replacement session", async () => {
  const f = fixture();
  try {
    await f.settle();
    f.service.takeOver("paseo:agent", "paseo:replacement", "host", "owner", "paseo:agent");
    await f.settle();
    f.accessed.length = 0;
    const signal = f.press();
    await f.settle();
    expect(f.accessed.length).toBeGreaterThan(0);
    expect(f.accessed.every(id => id === "replacement")).toBe(true);
    expect(f.sends).toHaveLength(1);
    expect(f.service.signal(signal.signalId)?.agentId).toBe("paseo:agent");
    expect(f.service.signal(signal.signalId)?.recipientId).toBe("paseo:replacement");
    f.set({ status: "idle" }); await f.settle();
    expect(f.service.agents("doc")[0]?.state).toBe("ready");
  } finally { f.close(); }
});

test("event replay, stale lifecycle notifications and idle reconnects cause no duplicate sends", async () => {
  const f = fixture();
  try {
    await f.settle(); expect(f.sends).toHaveLength(0);
    const signal = f.press(); await f.settle();
    expect(f.sends).toHaveLength(1); expect(f.service.signal(signal.signalId)?.state).toBe("accepted");
    f.dispatcher.update(f.service.snapshot("owner", "host")); f.dispatcher.wake("paseo:agent"); await f.settle();
    expect(f.sends).toHaveLength(1); expect(f.service.signal(signal.signalId)?.state).toBe("accepted");
    f.set({ status: "idle" }); await f.settle();
    expect(f.service.signal(signal.signalId)?.state).toBe("completed");
    f.press("next"); await f.settle(); f.dispatcher.wake("paseo:agent"); await f.settle();
    expect(f.sends).toHaveLength(2); expect(f.service.agents("doc")[0]!.state).toBe("underway");
  } finally { f.close(); }
});
for (const lost of [false, true]) {
  test(`confirmed delivery completes after timeline replacement (lost response: ${lost})`, async () => {
    const f = fixture();
    try {
      f.set({ lost });
      const signal = f.press(); await f.settle();
      expect(f.service.signal(signal.signalId)?.state).toBe("accepted");
      let reads = 0;
      f.handle.timeline.refetch = async () => {
        reads++;
        return { entries: [], epoch: "replacement", endCursor: null, startCursor: null, hasOlder: false, hasNewer: false };
      };
      // Replayed durable acceptance must survive loss of the original timeline.
      f.dispatcher.update(f.service.snapshot("owner", "host")); await f.settle();
      expect(f.service.agents("doc")[0]?.state).toBe("underway");
      f.set({ status: "idle", permissions: [{}] }); await f.settle();
      expect(f.service.signal(signal.signalId)?.state).toBe("accepted");
      f.set({ permissions: [] }); await f.settle();
      expect(f.service.signal(signal.signalId)?.state).toBe("completed");
      expect(f.service.agents("doc")[0]?.state).toBe("ready");
      expect(reads).toBe(0);
      expect(f.sends).toHaveLength(1);
      f.set({ lost: false });
      f.press("next"); await f.settle();
      expect(f.sends).toHaveLength(2);
      expect(f.service.agents("doc")[0]?.state).toBe("underway");
    } finally { f.close(); }
  });
}

test("a press while the agent is running is delivered at once and steers its turn; permissions stay visible", async () => {
  const f = fixture();
  try {
    f.set({ status: "running" }); await f.settle();
    expect(f.service.agents("doc")[0]!.state).toBe("busy");
    const signal = f.press(); await f.settle();
    expect(f.sends).toHaveLength(1);
    expect(f.sends[0]!.options).toEqual({ messageId: signal.signalId, activeTurnBehavior: "steer" });
    expect(f.service.agents("doc")[0]!.state).toBe("underway");
    f.set({ permissions: [{}] }); await f.settle();
    expect(f.service.agents("doc")[0]!.state).toBe("underway");
    f.set({ status: "idle", permissions: [] }); await f.settle();
    expect(f.service.agents("doc")[0]!.state).toBe("ready");
  } finally { f.close(); }
});
test("a lost answer is settled by lookup: found is accepted; proven absent is sent once more with the same message ID, then fails", async () => {
  const f = fixture();
  try {
    f.set({ lost: true }); const first = f.press(); await f.settle();
    expect(f.service.signal(first.signalId)?.state).toBe("accepted"); expect(f.sends).toHaveLength(1);
    f.set({ status: "idle" }); await f.settle();
    // Not in the log: proven absent, so it is sent again, byte for byte; Paseo would also deduplicate it.
    f.set({ log: false }); const second = f.press("second"); await f.settle();
    expect(f.sends.slice(1).map(s => s.options.messageId)).toEqual([second.signalId, second.signalId]);
    expect(f.sends[1]!.text).toBe(f.sends[2]!.text);
    expect(f.service.signal(second.signalId)).toMatchObject({ state: "failed", reason: "Paseo didn't deliver the Go.", resent: 1 });
    expect(f.service.agents("doc")[0]).toMatchObject({ state: "failed", reason: "Paseo didn't deliver the Go." });
    // The resend arrived after all: logged, it is accepted.
    f.set({ log: true }); const third = f.press("third"); await f.settle();
    expect(f.service.signal(third.signalId)?.state).toBe("accepted");
  } finally { f.close(); }
});
test("a lost answer that the log can't settle fails after the short wait, without a resend", async () => {
  const f = fixture();
  try {
    f.set({ lost: true, log: false });
    const refetch = f.handle.timeline.refetch;
    f.handle.send = async (text, options) => { f.sends.push({ text, options }); f.handle.timeline.refetch = async () => { throw new Error("log unreachable"); }; throw new Error("Response lost"); };
    const signal = f.press(); await f.settle();
    expect(f.service.signal(signal.signalId)).toMatchObject({ state: "failed", reason: "Paseo didn't confirm the Go arrived." });
    expect(f.sends).toHaveLength(1);
    f.handle.timeline.refetch = refetch;
    f.dispatcher.update(f.service.snapshot("owner", "host")); await f.settle();
    expect(f.sends).toHaveLength(1);
  } finally { f.close(); }
});

test("recipient search crosses later inputs within its bounded pre-send range", async () => {
  const f = fixture();
  try {
    const signal = f.press(); signal.position = { epoch: "session-one", seq: 0 };
    f.entries.push({ seq: 1, item: { type: "user_message", clientMessageId: signal.signalId } });
    for (let i = 2; i < 300; i++) f.entries.push({ seq: i, item: { type: "assistant_message", text: "later" } });
    expect(await findTurnInput(f.handle, signal)).toBe("found");
    signal.position = { epoch: "different-session", seq: 0 };
    expect(await findTurnInput(f.handle, signal)).toBe("unknown");
    signal.position = { epoch: "session-one", seq: 1 };
    signal.signalId = "never-sent";
    expect(await findTurnInput(f.handle, signal)).toBe("absent");
    await f.settle();
  } finally { f.close(); }
});
test("one agent's presses on two documents both reach it, whatever it is doing", async () => {
  const f = fixture();
  try {
    f.service.register({ documentId: "other-doc", path: "/other.md", machineId: "file-machine", hostId: "host", owner: "owner", agentId: "paseo:agent" });
    f.press();
    f.service.enqueue(f.service.prepare("other-doc", "paseo:agent", "other"));
    await f.settle(); expect(f.sends).toHaveLength(2);
    expect(f.sends[1]!.text).toContain('path="/other.md"');
  } finally { f.close(); }
});

test("a registration removed after claim cannot cross the host send boundary", async () => {
  const f = fixture();
  try {
    const command = f.transport.command;
    f.transport.command = async input => {
      const value = await command(input);
      if (input.action === "claim") f.service.unregister("doc", "paseo:agent");
      return value;
    };
    f.press(); await f.settle();
    expect(f.sends).toHaveLength(0);
    expect(f.service.agents("doc")).toEqual([]);
  } finally { f.close(); }
});

{
  test("closed sessions resume only on Go", async () => {
    const f = fixture();
    try {
      const refetch = f.handle.timeline.refetch;
      let restores = 0;
      f.handle.timeline.refetch = async options => {
        restores++;
        f.set({ status: "idle" });
        return refetch(options);
      };
      f.set({ status: "closed" }); await f.settle();
      expect(f.service.agents("doc")[0]?.state).toBe("ready");
      expect(restores).toBe(0);
      const signal = f.press(); await f.settle();
      expect(restores).toBe(1);
      expect(f.sends).toHaveLength(1);
      expect(f.sends[0]!.options.messageId).toBe(signal.signalId);
      f.dispatcher.update(f.service.snapshot("owner", "host")); await f.settle();
      expect(f.sends).toHaveLength(1);
    } finally { f.close(); }
  });
}

test("closed archived and permission-blocked sessions never restore", async () => {
  for (const blocked of [{ archivedAt: "2026-01-01" }, { pendingPermissions: [{}] }]) {
    const f = fixture();
    try {
      let reads = 0;
      f.handle.refresh = async () => ({ agent: { status: "closed", ...blocked } });
      f.handle.timeline.refetch = async () => { reads++; throw Error("must not restore"); };
      const signal = f.press(); await f.settle();
      // A missing agent fails the Go with its reason; a permission prompt holds it.
      expect(f.service.agents("doc")[0]).toMatchObject(blocked.archivedAt ? { state: "unavailable", reason: "Paseo agent is missing or archived." } : { state: "underway", signalId: signal.signalId });
      if (blocked.archivedAt) expect(f.service.signal(signal.signalId)).toMatchObject({ state: "failed", reason: "Paseo agent is missing or archived." });
      expect(reads).toBe(0); expect(f.sends).toHaveLength(0);
    } finally { f.close(); }
  }
});

test("restoration failure is visible and does not retry in the background", async () => {
  const f = fixture();
  try {
    let attempts = 0;
    f.set({ status: "closed" });
    f.handle.timeline.refetch = async () => { attempts++; throw Error("provider unavailable"); };
    const signal = f.press(); await f.settle();
    expect(f.service.signal(signal.signalId)?.state).toBe("failed");
    expect(f.service.signal(signal.signalId)?.reason).toBe("Paseo couldn't reopen the agent's conversation.");
    f.dispatcher.wake("paseo:agent"); await f.settle();
    expect(attempts).toBe(1); expect(f.sends).toHaveLength(0);
  } finally { f.close(); }
});

test("restoration rechecks archive and permissions before claiming", async () => {
  for (const state of [{ status: "idle", archivedAt: "2026-01-01" }, { status: "idle", pendingPermissions: [{}] }]) {
    const f = fixture();
    try {
      f.set({ status: "closed" });
      const refetch = f.handle.timeline.refetch;
      f.handle.timeline.refetch = async options => {
        f.handle.refresh = async () => ({ agent: state });
        return refetch(options);
      };
      const signal = f.press(); await f.settle();
      expect(f.sends).toHaveLength(0);
      expect(f.service.signal(signal.signalId)?.state).toBe("archivedAt" in state ? "failed" : "pending");
    } finally { f.close(); }
  }
});

test("a send an earlier adapter left in flight is found in the log, without a resend; the closed agent's turn is over", async () => {
  const f = fixture();
  try {
    f.set({ status: "closed" }); await f.settle();
    f.dispatcher.stop();
    const signal = f.press();
    const lease = f.service.lease("owner", "host", "instance");
    f.service.update("owner", "host", lease.token, signal.signalId, "claim", { position: { epoch: "session-one", seq: 0 } });
    f.entries.push({ seq: 1, item: { type: "user_message", clientMessageId: signal.signalId } });
    f.dispatcher.update(f.service.snapshot("owner", "host")); await f.settle();
    expect(f.service.signal(signal.signalId)?.state).toBe("completed");
    expect(f.sends).toHaveLength(0);
  } finally { f.close(); }
});

test("archival after claim is rechecked before sending", async () => {
  const f = fixture();
  try {
    const command = f.transport.command;
    f.transport.command = async input => {
      const result = await command(input);
      if (input.action === "claim") f.handle.refresh = async () => ({ agent: { status: "closed", archivedAt: "2026-01-01" } });
      return result;
    };
    const signal = f.press(); await f.settle();
    expect(f.sends).toHaveLength(0);
    expect(f.service.signal(signal.signalId)?.state).toBe("failed");
    expect(f.service.signal(signal.signalId)?.reason).toContain("archived");
  } finally { f.close(); }
});

test('handoffs use the same steering send path without registering their document', async () => {
  const f = fixture();
  try {
    f.set({ status: 'running' }); await f.settle();
    const signal = f.service.invite({ documentId: 'new-doc', path: '/new.md', machineId: 'machine', hostId: 'host', owner: 'owner', agentId: 'paseo:agent', operationId: 'handoff', text: 'Run turn assign handoff' });
    await f.settle();
    expect(f.sends).toHaveLength(1);
    expect(f.sends[0]!.text).toBe('Run turn assign handoff');
    expect(f.sends[0]!.options.activeTurnBehavior).toBe('steer');
    expect(f.service.signal(signal.signalId)?.state).toBe('accepted');
    expect(f.service.agents('new-doc')).toEqual([]);
    f.dispatcher.update(f.service.snapshot('owner', 'host')); await f.settle();
    expect(f.sends).toHaveLength(1);
  } finally { f.close(); }
});


test('new agent creation precedes its first handoff send and does not replay on updates', async () => {
  const creations: string[][] = [];
  const f = fixture(async (workspace, template, operation) => { creations.push([workspace, template!, operation]); return 'paseo:created'; });
  try {
    const signal = f.service.invite({ documentId: 'new-doc', path: '/new.md', machineId: 'machine', hostId: 'host', owner: 'owner', agentId: 'paseo:new', operationId: 'create', text: 'First handoff', create: { workspaceId: 'workspace', templateId: 'paseo:agent' } });
    await f.settle();
    expect(creations).toEqual([['workspace', 'paseo:agent', 'create']]);
    expect(f.sends.map(s => s.text)).toEqual(['First handoff']);
    expect(f.service.signal(signal.signalId)?.recipientId).toBe('paseo:created');
    expect(f.service.agents('new-doc')).toEqual([]);
    f.dispatcher.update(f.service.snapshot('owner', 'host')); await f.settle();
    expect(creations).toHaveLength(1);
    expect(f.sends).toHaveLength(1);
  } finally { f.close(); }
});

test("K agents: startup reconciles each once, a few at a time; a snapshot change reconciles only the agents it touches", async () => {
  const K = 40;
  const db = goDatabase([["doc", "/document.md", "file-machine"], ["other-doc", "/other.md", "file-machine"]]), service = new HostTurns(db), lifetime = new AbortController();
  let refreshes = 0, inFlight = 0, most = 0;
  const touched = new Set<string>();
  const handle = (id: string): TurnAgentHandle => ({
    refresh: async () => { refreshes++; touched.add(id); most = Math.max(most, ++inFlight); await Bun.sleep(2); inFlight--; return { agent: { status: "idle", pendingPermissions: [] } }; },
    subscribe: () => () => {}, send: async () => {},
    timeline: { refetch: async () => ({ entries: [], epoch: "e", endCursor: { epoch: "e", seq: 0 }, startCursor: { epoch: "e", seq: 0 }, hasOlder: false, hasNewer: false }) },
  });
  for (let index = 0; index < K; index++) service.register({ documentId: "doc", path: "/document.md", machineId: "file-machine", hostId: "host", owner: "owner", agentId: `paseo:agent-${index}` });
  const lease = service.lease("owner", "host", "instance");
  let commands = 0;
  const transport: TurnTransport = {
    command: async input => {
      commands++;
      if (input.action === "availability") {
        service.availability("owner", "host", lease.token, input.agentId as string, input.reason as string | undefined);
        if (typeof input.running === "boolean") service.activity("owner", "host", lease.token, input.agentId as string, input.running);
        return;
      }
      return service.update("owner", "host", lease.token, input.signalId as string, input.action as any, input);
    }, events: async () => {},
  };
  const dispatcher = new TurnDispatcher({ hostId: "host", home: "/nonexistent-tether-test", agent: handle, disconnected: () => () => {}, close: async () => {} },
    transport, () => lease.token, lifetime.signal, [1, 1]);
  const off = service.subscribe(() => dispatcher.update(service.snapshot("owner", "host")));
  const settle = async () => { for (let i = 0; i < 10; i++) { await dispatcher.settled(); await Promise.resolve(); } };
  try {
    dispatcher.update(service.snapshot("owner", "host"));
    await settle();
    // Startup: each agent once, and never all at once.
    expect(refreshes).toBe(K);
    expect(most).toBeLessThanOrEqual(4);
    refreshes = 0; commands = 0; touched.clear();
    // A change elsewhere in Tether (another document registered, as an open or a Folio change brings): no agent's entries change.
    service.register({ documentId: "other-doc", path: "/other.md", machineId: "file-machine", hostId: "host", owner: "elsewhere", agentId: "codex:other" });
    dispatcher.update(service.snapshot("owner", "host"));
    await settle();
    expect(refreshes).toBe(0);
    expect(commands).toBe(0);
    // A Go to one agent reconciles that agent alone, through its few states, whatever K is.
    service.enqueue(service.prepare("doc", "paseo:agent-7", "go"));
    await settle();
    expect([...touched]).toEqual(["agent-7"]);
    expect(refreshes).toBeLessThan(10);
  } finally { lifetime.abort(); dispatcher.stop(); off(); db.close(); }
});
