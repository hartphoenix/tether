import { goDatabase } from "./go-store";
import { test, expect } from "bun:test";
import { HostTurns, turnEventStream } from "../src/server/host-turns";

const registration = { documentId: "doc-a", machineId: "machine-a", path: "/a.md", agentId: "paseo:agent-a", hostId: "host-a", owner: "local", behavior: "steer" as const };
test("role takeover moves every registration, cancels unsent invitations, and fences stale receivers", () => {
  const db = goDatabase([["doc-a", "/a.md", "machine-a"], ["doc-b", "/b.md", "machine-a"]]), service = new HostTurns(db);
  service.register({ ...registration, label: "Build" });
  service.register({ ...registration, documentId: "doc-b" });
  const old = service.enqueue(service.prepare("doc-a", registration.agentId, "old"));
  expect(() => service.takeOver(registration.agentId, "paseo:new", "host-b", "other", registration.agentId)).toThrow("connection");
  service.takeOver(registration.agentId, "paseo:new", "host-b", "local", registration.agentId);
  expect(service.signal(old.signalId)?.state).toBe("failed");
  expect(service.snapshot("local", "host-a").subscriptions).toHaveLength(0);
  expect(service.snapshot("local", "host-b").subscriptions).toHaveLength(2);
  expect(service.subscriptions().every(s => s.agentId === registration.agentId && s.recipientId === "paseo:new")).toBe(true);
  expect(service.agents("doc-a")[0]?.label).toBe("Build");
  service.behavior("local", "host-b", "paseo:new", "queue");
  expect(service.agents("doc-a")[0]?.behavior).toBe("queue");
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
  service.update("local", "host-a", next.token, press.signalId, "uncertain");
  expect(() => service.enqueue(service.prepare("doc-a", "paseo:agent-a", "second"))).toThrow("review");
  service.update("local", "host-a", next.token, press.signalId, "accepted");
  service.update("local", "host-a", next.token, press.signalId, "completed");
  expect(service.agents("doc-a")[0]!.state).toBe("ready");
  expect(service.enqueue(service.prepare("doc-a", "paseo:agent-a", "second")).signalId).not.toBe(press.signalId);
  expect(() => service.update("local", "host-a", next.token, press.signalId, "completed")).toThrow("current");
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
test("document and host identity fence registration, operation replay and concurrent agent sends", () => {
  const db = goDatabase([["doc-a", "/a.md", "machine-a"], ["doc-b", "/b.md", "machine-a"]]), service = new HostTurns(db);
  service.register(registration);
  expect(() => service.register({ ...registration, hostId: "other" })).toThrow("different");
  service.register({ ...registration, documentId: "doc-b", path: "/b.md" });
  const a = service.enqueue(service.prepare("doc-a", "paseo:agent-a", "op-a"));
  expect(() => service.enqueue(service.prepare("doc-b", "paseo:agent-a", "op-a"))).toThrow("different");
  const b = service.enqueue(service.prepare("doc-b", "paseo:agent-a", "op-b"));
  const lease = service.lease("local", "host-a", "worker");
  service.update("local", "host-a", lease.token, a.signalId, "claim");
  expect(() => service.update("local", "host-a", lease.token, b.signalId, "claim")).toThrow("active delivery");
  expect(service.snapshot("other", "host-a").signals).toEqual([]);
  db.close();
});

test("a stream sends each change until its lifetime ends, and removing a claimed subscription blocks its final send check", async () => {
  const db = goDatabase([["doc-a", "/a.md", "machine-a"], ["doc-b", "/b.md", "machine-a"]]), service = new HostTurns(db), lifetime = new AbortController();
  service.register(registration);
  const stream = turnEventStream(lifetime.signal, fn => service.subscribe(fn), () => service.snapshot("local", "host-a"));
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
    expect(service.agents("doc-a")[0]).toMatchObject({ state: "queued", signalId: signal.signalId, reason: expect.stringContaining("disconnected") });
    expect(service.agents("idle-document")[0]?.state).toBe("unavailable");
    service = new HostTurns(db);
    expect(service.agents("doc-a")[0]).toMatchObject({ state: "queued", signalId: signal.signalId });
    expect(service.snapshot("local", "host-a").signals[0]?.state).toBe("pending");
    expect(() => service.enqueue(service.prepare("doc-a", registration.agentId, "duplicate-press"))).toThrow("previous turn");
    const next = service.lease("local", "host-a", "reconnected");
    service.update("local", "host-a", next.token, signal.signalId, "claim");
    service.release("local", "host-a", next.token);
    service = new HostTurns(db);
    expect(service.agents("doc-a")[0]?.state).toBe("unavailable");
    expect(service.snapshot("local", "host-a").signals[0]?.state).toBe("dispatching");
    const recovery = service.lease("local", "host-a", "recovery");
    expect(() => service.update("local", "host-a", recovery.token, signal.signalId, "claim")).toThrow("already claimed");
  } finally { db.close(); }
});
