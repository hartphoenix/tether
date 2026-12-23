import { goDatabase } from "./go-store";
import { test, expect } from "bun:test";
import { HostTurns, UNCONFIRMED_GO_LIMIT_MS, carriedReview } from "../src/server/host-turns";
import { paseoEventStream } from "../src/server/paseo-events";

const registration = { documentId: "doc-a", machineId: "machine-a", path: "/a.md", agentId: "paseo:agent-a", hostId: "host-a", owner: "local" };
test("role takeover moves every registration, cancels unsent invitations, and fences stale receivers", () => {
  const db = goDatabase([["doc-a", "/a.md", "machine-a"], ["doc-b", "/b.md", "machine-a"]]), service = new HostTurns(db);
  service.register(registration);
  service.register({ ...registration, documentId: "doc-b" });
  const old = service.enqueue(service.prepare("doc-a", registration.agentId, "old"));
  expect(() => service.takeOver(registration.agentId, "paseo:new", "host-b", "other", registration.agentId)).toThrow("connection");
  service.takeOver(registration.agentId, "paseo:new", "host-b", "local", registration.agentId);
  expect(service.signal(old.signalId)?.state).toBe("cancelled");
  expect(service.snapshot("local", "host-a").subscriptions).toHaveLength(0);
  expect(service.snapshot("local", "host-b").subscriptions).toHaveLength(2);
  expect(service.subscriptions().every(s => s.agentId === registration.agentId && s.recipientId === "paseo:new")).toBe(true);
  expect(() => service.takeOver(registration.agentId, "paseo:third", "host-b", "local", registration.agentId)).toThrow("changed");
  const next = service.enqueue(service.prepare("doc-a", registration.agentId, "new"));
  expect(next.recipientId).toBe("paseo:new");
  const lease = service.lease("local", "host-b", "worker");
  service.update("local", "host-b", lease.token, next.signalId, "claim");
  service.takeOver(registration.agentId, "paseo:third", "host-b", "local", "paseo:new");
  expect(service.signal(next.signalId)?.state).toBe("failed");
  expect(() => service.verify("local", "host-b", lease.token, next.signalId)).toThrow("dispatchable");
  expect(() => service.update("local", "host-b", lease.token, next.signalId, "accepted")).toThrow("current");
  db.close();
});
test("host invitations survive service reconstruction, replay safely and require acceptance before completion", () => {
  const db = goDatabase([["doc-a", "/a.md", "machine-a"], ["doc-b", "/b.md", "machine-a"]]);
  let service = new HostTurns(db);
  service.register(registration);
  const press = service.enqueue(service.prepare("doc-a", "paseo:agent-a", "operation-a"));
  service = new HostTurns(db);
  expect(service.snapshot("local", "host-a").signals[0]!.state).toBe("pending");
  expect(service.enqueue(service.prepare("doc-a", "paseo:agent-a", "operation-a")).signalId).toBe(press.signalId);
  const lease = service.lease("local", "host-a", "instance");
  service.update("local", "host-a", lease.token, press.signalId, "claim", { position: { seq: 10, epoch: "session-a" } });
  expect(() => service.update("local", "host-a", lease.token, press.signalId, "claim")).toThrow("already claimed");
  service = new HostTurns(db);
  const next = service.lease("local", "host-a", "next-instance");
  expect(service.snapshot("local", "host-a").signals[0]!.state).toBe("dispatching");
  expect(() => service.update("local", "host-a", next.token, press.signalId, "completed")).toThrow("acceptance");
  service.update("local", "host-a", next.token, press.signalId, "accepted");
  service.update("local", "host-a", next.token, press.signalId, "completed");
  expect(service.agents("doc-a")[0]!.state).toBe("ready");
  expect(service.enqueue(service.prepare("doc-a", "paseo:agent-a", "second")).signalId).not.toBe(press.signalId);
  db.close();
});
test("host leases fence duplicate adapters, expired owners and different connections", () => {
  const db = goDatabase([["doc-a", "/a.md", "machine-a"], ["doc-b", "/b.md", "machine-a"]]); let now = 1;
  const service = new HostTurns(db, () => now);
  service.register(registration);
  const press = service.enqueue(service.prepare("doc-a", "paseo:agent-a", "op"));
  const first = service.lease("local", "host-a", "first");
  expect(() => service.lease("local", "host-a", "second")).toThrow("Another");
  now += 46_000;
  const second = service.lease("local", "host-a", "second");
  expect(() => service.update("local", "host-a", first.token, press.signalId, "claim")).toThrow("expired");
  const other = service.lease("other", "host-a", "second");
  expect(() => service.update("other", "host-a", other.token, press.signalId, "claim")).toThrow("belong");
  service.revoke("local");
  expect(() => service.update("local", "host-a", second.token, press.signalId, "claim")).toThrow("expired");
  db.close();
});
test("the service's own adapter for a local host stays connected past 45 seconds without renewal, until it releases", () => {
  const db = goDatabase([["doc-a", "/a.md", "machine-a"]]); let now = 1;
  const service = new HostTurns(db, () => now);
  const local = service.lease("local", "tether:cmux", "service");
  const plugin = service.lease("local", "host-a", "plugin");
  now += 46_000;
  expect(service.connected("local", "tether:cmux")).toBe(true);
  expect(service.connected("local", "host-a")).toBe(false);
  expect(() => service.lease("local", "tether:cmux", "another")).toThrow("Another");
  service.release("local", "tether:cmux", local.token);
  expect(service.connected("local", "tether:cmux")).toBe(false);
  expect(plugin.token).toBeString();
  db.close();
});
test("document and host identity fence registration and operation replay; one agent's sends on two documents both proceed", () => {
  const db = goDatabase([["doc-a", "/a.md", "machine-a"], ["doc-b", "/b.md", "machine-a"]]), service = new HostTurns(db);
  service.register(registration);
  expect(() => service.register({ ...registration, hostId: "other" })).toThrow("different");
  service.register({ ...registration, documentId: "doc-b", path: "/b.md" });
  const a = service.enqueue(service.prepare("doc-a", "paseo:agent-a", "op-a"));
  expect(() => service.enqueue(service.prepare("doc-b", "paseo:agent-a", "op-a"))).toThrow("different");
  const b = service.enqueue(service.prepare("doc-b", "paseo:agent-a", "op-b"));
  const lease = service.lease("local", "host-a", "worker");
  service.update("local", "host-a", lease.token, a.signalId, "claim");
  expect(service.update("local", "host-a", lease.token, b.signalId, "claim").state).toBe("dispatching");
  expect(service.snapshot("other", "host-a").signals).toEqual([]);
  db.close();
});

test("a stream sends each change until its lifetime ends, and removing a claimed subscription blocks its final send check", async () => {
  const db = goDatabase([["doc-a", "/a.md", "machine-a"], ["doc-b", "/b.md", "machine-a"]]), service = new HostTurns(db), lifetime = new AbortController();
  service.register(registration);
  const stream = paseoEventStream({ signal: lifetime.signal, sources: [{ event: "turns", subscribe: fn => service.subscribe(fn), value: () => service.snapshot("local", "host-a") }], chat: () => () => {} });
  const reader = stream.body!.getReader();
  expect(new TextDecoder().decode((await reader.read()).value)).toContain('"subscriptions"');
  const signal = service.enqueue(service.prepare("doc-a", "paseo:agent-a", "stream-press"));
  await reader.read();
  const lease = service.lease("local", "host-a", "adapter");
  await reader.read(); // Connection availability changed.
  service.update("local", "host-a", lease.token, signal.signalId, "claim");
  await reader.read();
  service.unregister("doc-a", "paseo:agent-a");
  expect(() => service.verify("local", "host-a", lease.token, signal.signalId)).toThrow("dispatchable");
  lifetime.abort();
  await reader.read(); // The removal's snapshot.
  expect((await reader.read()).done).toBe(true);
  db.close();
});

test("an expired host lease withdraws readiness without removing its registration", () => {
  const db = goDatabase([["doc-a", "/a.md", "machine-a"], ["doc-b", "/b.md", "machine-a"]]); let now = 1;
  const service = new HostTurns(db, () => now);
  service.register(registration);
  service.lease("local", registration.hostId, "adapter");
  expect(service.agents(registration.documentId)[0]?.state).toBe("ready");
  now += 46_000;
  expect(service.agents(registration.documentId)[0]).toMatchObject({ state: "unavailable", reason: expect.stringContaining("disconnected") });
  expect(service.subscriptions()).toHaveLength(1);
  service.lease("local", registration.hostId, "adapter");
  expect(service.agents(registration.documentId)[0]?.state).toBe("ready");
  db.close();
});

test("transport loss preserves a queued invitation across restart without making idle roles ready", () => {
  const db = goDatabase([["doc-a", "/a.md", "machine-a"], ["doc-b", "/b.md", "machine-a"], ["idle-document", "/idle.md", "machine-a"]]);
  let service = new HostTurns(db);
  try {
    service.register(registration);
    service.register({ ...registration, documentId: "idle-document" });
    const first = service.lease("local", "host-a", "adapter");
    const signal = service.enqueue(service.prepare("doc-a", registration.agentId, "offline-press"));
    service.release("local", "host-a", first.token);
    // Underway, and it says what holds it: nothing moves until the host returns.
    expect(service.agents("doc-a")[0]).toMatchObject({ state: "underway", signalId: signal.signalId, cancellable: true, reason: "The host turn adapter is disconnected" });
    expect(service.agents("idle-document")[0]).toMatchObject({ state: "unavailable", reason: expect.stringContaining("disconnected") });
    service = new HostTurns(db);
    expect(service.agents("doc-a")[0]).toMatchObject({ state: "underway", signalId: signal.signalId });
    expect(service.snapshot("local", "host-a").signals[0]?.state).toBe("pending");
    const next = service.lease("local", "host-a", "reconnected");
    service.update("local", "host-a", next.token, signal.signalId, "claim");
    service.release("local", "host-a", next.token);
    service = new HostTurns(db);
    expect(service.agents("doc-a")[0]?.state).toBe("underway");
    expect(service.snapshot("local", "host-a").signals[0]?.state).toBe("dispatching");
    const recovery = service.lease("local", "host-a", "recovery");
    expect(() => service.update("local", "host-a", recovery.token, signal.signalId, "claim")).toThrow("already claimed");
  } finally { db.close(); }
});

const lifecycle = (now: () => number = Date.now) => {
  const db = goDatabase([["doc-a", "/a.md", "machine-a"]]), service = new HostTurns(db, now);
  service.register(registration);
  const lease = service.lease("local", "host-a", "adapter");
  const press = (operation: string) => service.enqueue(service.prepare("doc-a", registration.agentId, operation));
  const agent = () => service.agents("doc-a")[0]!;
  const update = (signalId: string, action: Parameters<HostTurns["update"]>[4], input?: { reason?: string }) => service.update("local", "host-a", lease.token, signalId, action, input);
  const activity = (running: boolean, input?: { at?: number; error?: string }) => service.activity("local", "host-a", lease.token, registration.agentId, running, input);
  return { db, service, press, agent, update, activity };
};

test("a press is never refused: a second press during the agent's turn is delivered, and one never sent is replaced", () => {
  const f = lifecycle();
  try {
    const first = f.press("first");
    f.update(first.signalId, "claim");
    f.update(first.signalId, "accepted");
    f.activity(true);
    // The agent is taking the first Go's turn; the next press goes to the host, which steers it in.
    const second = f.press("second");
    expect(f.service.snapshot("local", "host-a").signals.map(s => s.signalId)).toEqual([first.signalId, second.signalId]);
    expect(f.update(second.signalId, "claim").state).toBe("dispatching");
    f.update(second.signalId, "accepted");
    // Two presses no adapter has claimed yet: the later carries everything, so it replaces the earlier.
    const third = f.press("third"), fourth = f.press("fourth");
    expect(f.service.signal(third.signalId)).toMatchObject({ state: "cancelled", reason: "Replaced by a later Go." });
    expect(f.agent()).toMatchObject({ state: "underway", signalId: fourth.signalId, cancellable: true });
    f.update(fourth.signalId, "claim"); f.update(fourth.signalId, "accepted");
    // The host reports the turn finished: every Go it had accepted ends.
    f.activity(false);
    expect([first, second, fourth].map(s => f.service.signal(s.signalId)!.state)).toEqual(["completed", "completed", "completed"]);
    expect(f.agent().state).toBe("ready");
  } finally { f.db.close(); }
});

test("a finished Go and a failed Go look different, and the reader's cancel is not a failure", () => {
  const f = lifecycle();
  try {
    const done = f.press("done");
    f.update(done.signalId, "claim"); f.update(done.signalId, "accepted"); f.activity(false);
    expect(f.agent()).toEqual(expect.objectContaining({ state: "ready" }));
    const failed = f.press("failed");
    f.update(failed.signalId, "claim"); f.update(failed.signalId, "failed", { reason: "Paseo didn't deliver the Go." });
    expect(f.agent()).toMatchObject({ state: "failed", reason: "Paseo didn't deliver the Go." });
    const cancelled = f.press("cancelled");
    f.service.cancel("doc-a", registration.agentId, cancelled.signalId);
    expect(f.agent().state).toBe("ready");
  } finally { f.db.close(); }
});

test("a host that reports the agent running shows it busy; a press is still accepted", () => {
  const f = lifecycle();
  try {
    f.activity(true);
    expect(f.agent().state).toBe("busy");
    const press = f.press("while-busy");
    expect(f.agent()).toMatchObject({ state: "underway", signalId: press.signalId });
    f.activity(false);
    expect(f.agent()).toMatchObject({ state: "underway" });
  } finally { f.db.close(); }
});

test("a Go a host took but cannot look up stays underway until the agent's first call, then ends when the host reports the turn finished", () => {
  let now = Date.parse("2026-11-18T12:00:00Z");
  const f = lifecycle(() => now);
  try {
    const press = f.press("unconfirmed");
    f.update(press.signalId, "claim"); f.update(press.signalId, "sent");
    now += 1_000;
    // An idle report from before the send says nothing about it.
    f.activity(false, { at: now - 5_000 });
    expect(f.agent()).toMatchObject({ state: "underway", signalId: press.signalId });
    f.service.arrived("doc-a", registration.agentId);
    expect(f.service.signal(press.signalId)?.state).toBe("accepted");
    now += 1_000;
    f.activity(false);
    expect(f.service.signal(press.signalId)?.state).toBe("completed");
    expect(f.agent().state).toBe("ready");
  } finally { f.db.close(); }
});

test("a Go a host took but cannot look up fails when the host reports the agent idle with no call", () => {
  let now = Date.parse("2026-11-18T12:00:00Z");
  const f = lifecycle(() => now);
  try {
    const press = f.press("never-read");
    f.update(press.signalId, "claim"); f.update(press.signalId, "sent");
    f.activity(true, { at: now + 500 });
    expect(f.agent().state).toBe("underway");
    now += 1_000;
    f.activity(false);
    expect(f.agent()).toMatchObject({ state: "failed", reason: "The agent went idle without opening the document." });
    // A call after the failure changes nothing; the next press starts over.
    f.service.arrived("doc-a", registration.agentId);
    expect(f.service.signal(press.signalId)?.state).toBe("failed");
  } finally { f.db.close(); }
});

test("a Go a host took but cannot look up fails after the long limit when the host never reports", () => {
  let now = Date.parse("2026-11-18T12:00:00Z");
  const f = lifecycle(() => now);
  try {
    const press = f.press("silent");
    f.update(press.signalId, "claim"); f.update(press.signalId, "sent");
    now += UNCONFIRMED_GO_LIMIT_MS - 1;
    f.service.expire();
    expect(f.agent().state).toBe("underway");
    now += 2;
    f.service.lease("local", "host-a", "adapter");
    f.service.expire();
    expect(f.agent()).toMatchObject({ state: "failed", reason: "The agent didn't open the document within 2 hours." });
  } finally { f.service.close(); f.db.close(); }
});

test("a host's turn error fails the Go it had accepted", () => {
  const f = lifecycle();
  try {
    const press = f.press("errored");
    f.update(press.signalId, "claim"); f.update(press.signalId, "accepted");
    f.activity(false, { error: "Paseo reported a failed turn. Review the agent conversation.", at: Date.now() + 1 });
    expect(f.agent()).toMatchObject({ state: "failed", reason: "Paseo reported a failed turn. Review the agent conversation." });
  } finally { f.db.close(); }
});

test("Go reads only unsettled invitations, through the state index, and stores each review once", () => {
  const f = lifecycle();
  try {
    for (let i = 0; i < 50; i++) {
      const done = f.service.enqueue(f.service.prepare("doc-a", registration.agentId, `done-${i}`, JSON.stringify({ threads: [{ body: "x".repeat(1000) }] })));
      f.update(done.signalId, "claim"); f.update(done.signalId, "failed", { reason: "fixture" });
    }
    const open = f.service.enqueue(f.service.prepare("doc-a", registration.agentId, "open", JSON.stringify({ threads: [{ body: "<tether-review> inside" }] })));
    expect(f.service.snapshot("local", "host-a").signals.map(s => s.signalId)).toEqual([open.signalId]);
    const plans = [`SELECT payload FROM host_turn_signals WHERE json_extract(payload, '$.state') IN ('pending', 'dispatching', 'sent', 'accepted')`,
      `SELECT MIN(json_extract(payload, '$.sentAt')) FROM host_turn_signals WHERE json_extract(payload, '$.state') = 'sent'`]
      .map(query => (f.db.query(`EXPLAIN QUERY PLAN ${query}`).all() as { detail: string }[]).map(row => row.detail).join(" "));
    for (const plan of plans) expect(plan).toContain("USING INDEX host_turn_signals_state");
    const payload = (f.db.query("SELECT payload FROM host_turn_signals WHERE id=?").get(open.signalId) as { payload: string }).payload;
    expect(payload.split("inside").length - 1).toBe(1);
    expect(carriedReview(open.text)).toEqual({ threads: [{ body: "<tether-review> inside" }] });
  } finally { f.db.close(); }
});

test("a Go names the agent it is for in its marker", () => {
  const service = new HostTurns(goDatabase([["doc-a", "/a.md", "machine-a"]]));
  service.register(registration);
  expect(service.prepare("doc-a", registration.agentId, "named", undefined, undefined, 'Naming "research"').text)
    .toMatch(/^<tether-turn path="\/a\.md" document-id="doc-a" signal-id="[a-f0-9-]+" agent="Naming &quot;research&quot;" \/>$/);
  expect(service.prepare("doc-a", registration.agentId, "unknown").text).not.toContain("agent=");
});

test("a Go carries its document's title in its marker, so a chat names it without listing documents", () => {
  const service = new HostTurns(goDatabase([["doc-a", "/a.md", "machine-a"]]));
  service.register(registration);
  expect(service.prepare("doc-a", registration.agentId, "titled", undefined, undefined, "Sol", undefined, 'Design & "plan"').text)
    .toMatch(/ agent="Sol" title="Design &amp; &quot;plan&quot;" \/>$/);
  expect(service.prepare("doc-a", registration.agentId, "untitled").text).not.toContain("title=");
});

test("a Go on a route that carries no review shows nothing; progress reports arrival and the turn's end", () => {
  const db = goDatabase([["doc-a", "/a.md", "machine-a"]]), service = new HostTurns(db);
  service.register(registration);
  const progress: Array<[string, unknown]> = [];
  service.onProgress(signal => progress.push([signal.state, signal.seen]));
  const seen = { through: 3, bodyRevision: "sha256:x", order: 1 };
  const lease = service.lease("local", "host-a", "worker");
  // Typed into a terminal: the line holds only IDs, so the Go's review never reached the agent.
  const typed = service.enqueue(service.prepare("doc-a", registration.agentId, "typed", "{}", seen));
  service.update("local", "host-a", lease.token, typed.signalId, "claim", { carries: false });
  service.update("local", "host-a", lease.token, typed.signalId, "sent");
  service.arrived("doc-a", registration.agentId);
  service.update("local", "host-a", lease.token, typed.signalId, "completed");
  expect(progress).toEqual([["accepted", undefined], ["completed", undefined]]);
  progress.length = 0;
  const carried = service.enqueue(service.prepare("doc-a", registration.agentId, "carried", "{}", seen));
  service.update("local", "host-a", lease.token, carried.signalId, "claim");
  service.update("local", "host-a", lease.token, carried.signalId, "accepted");
  service.activity("local", "host-a", lease.token, registration.agentId, false);
  expect(progress).toEqual([["accepted", seen], ["completed", seen]]);
  db.close();
});
test("an adapter's open event stream holds its lease with no renewal; closing it ends the lease, but not one just retaken", () => {
  const db = goDatabase([["doc-a", "/a.md", "machine-a"]]); let now = 1;
  const service = new HostTurns(db, () => now);
  let changes = 0; service.subscribe(() => { changes++; });
  const lease = service.lease("local", "host-a", "plugin");
  const close = service.hold("local", "host-a");
  now += 10 * 60_000;
  expect(service.connected("local", "host-a")).toBe(true);
  expect(() => service.checkLease("local", "host-a", lease.token)).not.toThrow();
  expect(() => service.lease("local", "host-a", "intruder")).toThrow("Another");
  const before = changes;
  close(); close();
  expect(service.connected("local", "host-a")).toBe(false);
  expect(changes).toBe(before + 1);
  expect(() => service.checkLease("local", "host-a", lease.token)).toThrow("expired");
  // Reconnecting: the new lease is taken before the old stream's close is seen; that close leaves it alone.
  service.lease("local", "host-a", "plugin");
  const old = service.hold("local", "host-a");
  now += 60_000;
  const retaken = service.lease("local", "host-a", "plugin");
  const current = service.hold("local", "host-a");
  old();
  now += 60_000;
  expect(service.connected("local", "host-a")).toBe(true);
  current();
  expect(service.connected("local", "host-a")).toBe(false);
  expect(() => service.checkLease("local", "host-a", retaken.token)).toThrow("expired");
  // Only the plugin instance that took the live lease finds it to hold.
  const own = service.lease("local", "host-a", "plugin");
  expect(service.leaseToken("local", "host-a", "plugin")).toBe(own.token);
  expect(service.leaseToken("local", "host-a", "replacement")).toBeUndefined();
  // A stream opened with no lease holds nothing.
  service.hold("other", "host-b")();
  expect(service.connected("other", "host-b")).toBe(false);
  db.close();
});
