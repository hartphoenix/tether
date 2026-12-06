import { openReader, readerSocket } from "./reader-launch";
import { expect, test } from "bun:test";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { PrivateStore } from "../src/storage/private-store";
import { bodyRevision, deriveAnnotationState, type AnnotationEvent } from "../src/core/index";
import { createDaemon } from "../src/server/server";
import { resolveConfig, readControlToken } from "../src/server/config";
import { RecentsRegistry, type FolioAgent } from "../src/recents/registry";
import { runCli } from "../src/cli/main";

const anchor = { exact: "Test", prefix: "", suffix: "", projectionStart: 2, projectionEnd: 6, bodyRevision: bodyRevision("# Test\n") };
const note = (seq = 1, actor = "human"): AnnotationEvent => ({ type: "note", id: `note-${seq}`, seq, actor, createdAt: new Date(0).toISOString(), body: "First", anchor });

test("seen markers exclude human activity, advance independently and survive history pruning", () => {
  const store = new PrivateStore();
  try {
    const id = store.ensureDocument("/tmp/seen-test.md").id;
    const record = (body: string, actor: string | null = "agent", turn: string | null = null) => store.bodyRevisions.record(id, body, actor, Date.now(), turn);
    const advance = (body: string, threadSequence = 0) => store.seen.advance(id, { bodyRevision: bodyRevision(body), threadSequence });
    record("base");
    expect(store.seen.unread(id)).toBe(false); // The first observation establishes a baseline.
    advance("base");
    record("own", "human");
    store.appendEvent({ path: { documentId: id }, event: note(), operationId: "first", payloadHash: "first" });
    expect(store.seen.unread(id)).toBe(false);
    record("agent change", "agent", "turn");
    expect(store.seen.unread(id)).toBe(true);
    advance("agent change", 1);
    record("same turn", "agent", "turn");
    expect(store.seen.unread(id)).toBe(true); // Seeing a coalescing revision freezes its sequence.
    advance("base", 1);
    expect(store.seen.marker(id)).toEqual({ bodyRevision: bodyRevision("agent change"), threadSequence: 1 });
    for (let n = 0; n < 80; n++) record(`human-${n}`, "human");
    store.bodyRevisions.reviewed(id, bodyRevision("human-79"));
    expect(store.bodyRevisions.chain(id, bodyRevision("same turn")).base).toBeNull();
    expect(store.seen.unread(id)).toBe(true); // Pruning must not erase unread activity.
    advance("human-79", 1);
    expect(store.seen.unread(id)).toBe(false);
    store.appendEvent({ path: { documentId: id }, event: note(2, "agent"), operationId: "other", payloadHash: "other" });
    expect(store.seen.unread(id)).toBe(true);
    expect(advance("missing", 2)).toBe(false);
    expect(advance("human-79", 3)).toBe(false);
    advance("human-79", 2);
    expect(store.seen.unread(id)).toBe(false);
    record("unattributed external change", null);
    expect(store.seen.unread(id)).toBe(true);
    store.deleteConversation({ documentId: id });
    expect(store.seen.marker(id)).toBeNull();
    expect(store.seen.unread(id)).toBe(false);
  } finally { store.close(); }
});

test("unreceived ends on any reply or agent acknowledgement, including private cursors", () => {
  const first = note(), events = [first];
  const flag = (values: AnnotationEvent[], acks: { actor: string; throughSeq: number }[] = []) => deriveAnnotationState(values, undefined, acks).threads[0]!.unreceived;
  expect(flag(events)).toBe(true);
  expect(flag([note(1, "agent")])).toBe(false);
  expect(flag(events, [{ actor: "human", throughSeq: 1 }])).toBe(true);
  expect(flag(events, [{ actor: "agent", throughSeq: 0 }])).toBe(true);
  expect(flag(events, [{ actor: "agent", throughSeq: 1 }])).toBe(false);
  const reply: AnnotationEvent = { type: "reply", id: "reply", seq: 2, threadId: first.id, actor: "human", createdAt: first.createdAt, body: "More" };
  expect(flag([...events, reply])).toBe(false);
  expect(flag([...events, reply, { type: "delete", id: "delete", seq: 3, threadId: first.id, targetId: reply.id, actor: "human", createdAt: first.createdAt }])).toBe(false);
  expect(flag([...events, { type: "edit", id: "edit", seq: 2, threadId: first.id, targetId: first.id, actor: "human", createdAt: first.createdAt, body: "Edited first" }])).toBe(true);
  expect(flag([...events, { type: "ack", id: "ack", seq: 2, throughSeq: 1, bodyRevision: anchor.bodyRevision, actor: "agent", createdAt: first.createdAt }])).toBe(false);
});

test("Folio registrations, reader attention and execution-time chat resolution share durable document identity", async () => {
  const root = await mkdtemp("/tmp/tether-daemon-data-");
  const path = join(root, "one.md"), other = join(root, "two.md");
  await writeFile(path, "# Test\n"); await writeFile(other, "# Other\n");
  const config = resolveConfig({ profile: "test", runtimeDir: join(root, "runtime"), configDir: join(root, "config") });
  const daemon = createDaemon({ config, startupGraceMs: 600_000 });
  await daemon.ready;
  const token = await readControlToken(config);
  const control = async (route: string, body: object) => {
    const response = await fetch(`${daemon.origin}/control/${route}`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: response.status, data: await response.json() as any };
  };
  const cli = async (args: string[], agent = "old") => (await runCli(args, { config, env: { PASEO_AGENT_ID: agent, TETHER_PASEO_HOST_ID: "host" } })).response as any;
  try {
    daemon.hostTurns.lease("local", "host", "fixture-adapter");
    for (const doc of [path, other]) expect((await cli(["add", doc, "--name", "Builder"])).ok).toBe(true);
    const folio = (await cli(["folio", "list", "--agent-id", "paseo:old"])).data;
    expect(folio.files).toHaveLength(2);
    const agent = folio.files[0].agents[0];
    expect(agent).toMatchObject({ agentId: "paseo:old", receiverId: "paseo:old", name: "Builder", state: "ready" });
    expect(agent.icon).toBeString(); expect(agent.colorSlot).toBeGreaterThan(0);
    expect((await cli(["folio", "list", "--agent-id", "paseo:missing"])).data.files).toEqual([]);
    daemon.service.store.identities.rename("paseo:old", "Renamed");
    expect((await control("folio/list", {})).data.files[0].agents[0].name).toBe("Renamed");
    const grant = await daemon.service.open(path);
    const { cookie, base: base } = await openReader(daemon, grant.documentId, { host: "paseo", hostId: "host", workspaceId: "workspace" });
    const api = async (route: string, body?: object) => {
      const response = await fetch(new URL(`api/${route}`, base), { method: body ? "POST" : "GET", headers: { cookie, origin: daemon.origin, "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
      return { status: response.status, data: await response.json() as any };
    };
    const marker = { bodyRevision: bodyRevision("# Test\n"), threadSequence: 0 };
    expect((await api("seen", { ...marker, focused: false, visible: true })).data.saved).toBe(false);
    expect((await api("seen", { ...marker, focused: true, visible: false })).data.saved).toBe(false);
    expect(daemon.service.store.seen.marker(grant.documentId)).toBeNull();
    expect((await api("seen", { ...marker, focused: true, visible: true })).data.saved).toBe(true);
    await writeFile(path, "# Changed outside the reader\n");
    const changed = (await control("folio/list", {})).data.files.find((file: any) => file.id === grant.documentId);
    expect(changed.unread).toBe(true); // Folio notices external writes even without a reader poll.
    expect(changed.seen).toEqual(marker);
    const snapshot = await daemon.service.read(grant.documentId);
    const created = await daemon.service.appendEvent({ type: "note",  documentId: grant.documentId, actor: "human", body: "First", anchor: { ...anchor, bodyRevision: snapshot.bodyRevision, exact: "Changed", projectionEnd: 9 }, expectedBodyRevision: snapshot.bodyRevision, operationId: "note" });
    expect((created.annotations.threads[0] as import("../src/core/index").DerivedThread).unreceived).toBe(true);
    const socket = await readerSocket(daemon, { base, cookie });
    const beforeAck = await socket.next(event => event.type === "document");
    const observed = daemon.service.store.observe({ documentId: grant.documentId }, "consumer", 1, snapshot.bodyRevision);
    await daemon.service.appendEvent({ type: "ack", documentId: grant.documentId, actor: "paseo:old", consumer: "consumer", cursor: observed.cursor, operationId: "ack" });
    expect((await api("annotations")).data.annotations.threads[0].unreceived).toBe(false);
    // The reader is told; it asks for nothing.
    const afterAck = await socket.next(event => event.type === "document");
    expect(afterAck.acknowledgementRevision).not.toBe(beforeAck.acknowledgementRevision);
    expect(afterAck.ledgerRevision).toBe(beforeAck.ledgerRevision);
    socket.close();
    // Old plugins cannot receive or cause the new intent to be sent.
    await control("hosts/paseo/wait", { timeoutMs: 0 });
    expect((await api("agent-chat", { roleId: "paseo:old" })).status).toBe(409);
    await control("hosts/paseo/wait", { timeoutMs: 0, agentChatHost: "host" });
    expect((await api("agent-chat?roleId=paseo%3Aold")).data.available).toBe(true);
    expect((await api("agent-chat", { roleId: "paseo:old" })).status).toBe(200);
    expect((await control("hosts/paseo/wait", { timeoutMs: 0 })).data.intents).toEqual([]);
    const intent = (await control("hosts/paseo/wait", { timeoutMs: 0, agentChatHost: "host" })).data.intents[0];
    expect(intent).toMatchObject({ kind: "agent-chat", roleId: "paseo:old", documentId: grant.documentId });
    expect(intent.url).toBeUndefined();
    const { prompt } = (await api("turn-prompt?agentId=paseo%3Aold")).data;
    expect((await cli(["join", /handoff:[a-f0-9-]{36}/.exec(prompt)![0]], "new")).ok).toBe(true);
    expect((await control("hosts/paseo/agent-chat", { documentId: grant.documentId, roleId: intent.roleId, hostId: "host" })).data.agentId).toBe("new");
    expect((await control("hosts/paseo/agent-chat", { documentId: grant.documentId, roleId: intent.roleId, hostId: "different" })).status).toBe(409);
    expect((await cli(["folio", "list", "--agent-id", "paseo:old"])).data.files).toEqual([]);
    const membership = (await cli(["folio", "list", "--agent-id", "paseo:new"])).data.files;
    expect(membership).toHaveLength(2);
    expect(new Set(membership.flatMap((file: any) => file.agents.map((agent: any) => agent.agentId)))).toEqual(new Set(["paseo:old"]));
    expect(membership.every((file: any) => file.agents.every((agent: any) => agent.receiverId === "paseo:new"))).toBe(true);
    // The plugin's wait names the Paseo agents with documents, so a chat shows its Go menu without listing the Folio.
    const goAgents = (await control("hosts/paseo/wait", { timeoutMs: 0 })).data.goAgents;
    expect(Object.keys(goAgents)).toEqual(["paseo:new"]);
    expect(goAgents["paseo:new"]).toMatchObject({ agentId: "paseo:old", receiverId: "paseo:new" });
    expect((await cli(["folio", "list", "--role-id", "paseo:old"])).data.files).toHaveLength(2);
    expect((await cli(["leave", other], "new")).ok).toBe(true);
    expect((await cli(["folio", "list", "--role-id", "paseo:old"])).data.files).toHaveLength(1);
    expect((await cli(["folio", "list", "--agent-id", "paseo:new"])).data.files).toHaveLength(1);
  } finally { await daemon.stop(); await rm(root, { recursive: true, force: true }); }
});


test("seen markers persist across restart and follow a document move", async () => {
  const root = await mkdtemp("/tmp/tether-seen-persistence-");
  const file = join(root, "private.sqlite");
  let store = new PrivateStore(file);
  try {
    const doc = store.ensureDocument("/tmp/original-seen.md");
    store.bodyRevisions.record(doc.id, "body", null, 1);
    const marker = { bodyRevision: bodyRevision("body"), threadSequence: 0 };
    store.seen.advance(doc.id, marker);
    store.close();
    store = new PrivateStore(file);
    expect(store.seen.marker(doc.id)).toEqual(marker);
    store.relinkLocation(doc.id, doc.location_version, doc.machine_id, "/tmp/moved-seen.md");
    expect(store.seen.marker(doc.id)).toEqual(marker);
    store.bodyRevisions.record(doc.id, "changed", "agent", 2);
    expect(store.seen.unread(doc.id)).toBe(true);
  } finally { store.close(); await rm(root, { recursive: true, force: true }); }
});


test("Folio session lookup collects every role's documents and deduplicates shared registrations", async () => {
  const root = await mkdtemp("/tmp/tether-folio-roles-");
  const store = new PrivateStore();
  const registrations = new Map<string, FolioAgent[]>();
  const agent = (agentId: string, receiverId: string): FolioAgent => ({ agentId, receiverId, name: agentId, icon: null, colorSlot: null, state: "ready" });
  const registry = new RecentsRegistry({ path: join(root, "recents.json"), database: store.db, agents: row => registrations.get(row.path) ?? [] });
  try {
    const files = ["one.md", "two.md", "shared.md"].map(name => join(root, name));
    for (const file of files) { await writeFile(file, "# Document\n"); await registry.add(file); }
    const [first, second, shared] = await Promise.all(files.map(file => realpath(file)));
    const a = agent("role:a", "paseo:current"), b = agent("role:b", "paseo:current"), c = agent("role:c", "paseo:other");
    registrations.set(first!, [a]); registrations.set(second!, [b]); registrations.set(shared!, [a, b, c]);
    expect(await registry.listFolio({ agentId: "paseo:current" })).toHaveLength(3);
    expect(await registry.listFolio({ agentId: "paseo:previous" })).toEqual([]);
    expect(await registry.listFolio({ roleId: "role:a" })).toHaveLength(2);
    expect(await registry.listFolio({ agentId: "paseo:other", roleId: "role:a" })).toEqual([]);
  } finally { store.close(); await rm(root, { recursive: true, force: true }); }
});
