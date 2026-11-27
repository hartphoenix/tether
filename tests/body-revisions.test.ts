import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { PrivateStore } from "../src/storage/private-store";
import { DocumentService } from "../src/documents/document-service";
import { bodyRevision } from "../src/core/index";

test("revision storage coalesces a turn, preserves published bases and orders repeated bodies", () => {
  const store = new PrivateStore(), id = store.ensureDocument("/tmp/revision-storage.md").id;
  const revisions = store.bodyRevisions;
  revisions.record(id, "base", null, 1);
  revisions.reviewed(id, bodyRevision("base"));
  revisions.record(id, "first", "agent", 2, "turn");
  revisions.record(id, "second", "agent", 3, "turn");
  let chain = revisions.chain(id, bodyRevision("base"));
  expect(chain.revisions).toHaveLength(1);
  expect(chain.revisions[0]).toMatchObject({ body: "second", authorId: "agent", open: true, parentRevision: bodyRevision("base") });
  // A version something points at is published: the turn's next write adds a version instead of rewriting it.
  revisions.reviewed(id, bodyRevision("second"));
  revisions.record(id, "third", "agent", 4, "turn");
  expect(revisions.chain(id, bodyRevision("second")).revisions[0]?.body).toBe("third");
  revisions.finish(id);
  expect(revisions.chain(id, bodyRevision("base")).revisions.every(r => !r.open)).toBe(true);
  revisions.record(id, "base", "human", 5);
  revisions.record(id, "after repeat", "other", 6);
  chain = revisions.chain(id, bodyRevision("base"));
  expect(chain.revisions.map(r => r.body)).toEqual(["after repeat"]);
  store.close();
});

const stored = (store: PrivateStore, id: string) => (store.db.query("SELECT body FROM body_revisions WHERE document_id=? ORDER BY seq").all(id) as { body: string }[]).map(row => row.body);

test("retention keeps an agent's acknowledged version through 60 human saves", () => {
  const store = new PrivateStore(), path = "/tmp/revision-ack.md", id = store.ensureDocument(path).id;
  store.bodyRevisions.record(id, "acknowledged", null, 0);
  store.reviewedBody(path, "agent", bodyRevision("acknowledged"));
  for (let i = 1; i <= 60; i++) {
    store.bodyRevisions.record(id, `human-${i}`, "human", i, null, i === 1 ? "acknowledged" : `human-${i - 1}`);
    store.bodyRevisions.reviewed(id, bodyRevision(`human-${i}`));
  }
  expect(store.bodyRevisions.since(id, bodyRevision("acknowledged"))?.map(version => version.body)).toEqual(["acknowledged", "human-60"]);
  store.close();
});

test("a same-author run collapses to its last version; pointed-at and latest versions stay", () => {
  const store = new PrivateStore(), path = "/tmp/revision-runs.md", id = store.ensureDocument(path).id;
  const record = (body: string, author: string | null) => store.bodyRevisions.record(id, body, author, 0);
  record("base", null);
  store.bodyRevisions.reviewed(id, bodyRevision("base"));
  for (const body of ["a1", "a2", "a3"]) record(body, "agent");
  record("h1", "human");
  record("h2", "human");
  expect(stored(store, id)).toEqual(["base", "a3", "h2"]);
  // A pointer inside a run keeps its version; the run around it still collapses.
  store.reviewedBody(path, "agent", bodyRevision("h2"));
  record("h3", "human");
  record("h4", "human");
  expect(stored(store, id)).toEqual(["base", "a3", "h2", "h4"]);
  // The survivor reads as the one save that replaced the version before its run.
  expect(store.bodyRevisions.chain(id, bodyRevision("base")).revisions.map(r => [r.body, r.parentRevision, r.authorId])).toEqual([
    ["a3", bodyRevision("base"), "agent"], ["h2", bodyRevision("a3"), "human"], ["h4", bodyRevision("h2"), "human"],
  ]);
  // Moving the oldest pointer forward drops what's below it.
  store.bodyRevisions.reviewed(id, bodyRevision("h4"));
  expect(stored(store, id)).toEqual(["h2", "h4"]);
  store.bodyRevisions.reviewed(id, bodyRevision("base")); // A stale reader cannot move the last read backwards.
  expect(store.bodyRevisions.lastRead(id)?.revision).toBe(bodyRevision("h4"));
  expect(store.bodyRevisions.reviewed(id, bodyRevision("missing"))).toBe(false);
  store.db.query("DELETE FROM documents WHERE id=?").run(id);
  expect(store.db.query("SELECT COUNT(*) AS n FROM body_revisions").get()).toEqual({ n: 0 });
  store.close();
});

test("a document nothing points at keeps only its latest version", () => {
  const store = new PrivateStore(), id = store.ensureDocument("/tmp/revision-unread.md").id;
  store.bodyRevisions.record(id, "one", null, 0);
  store.bodyRevisions.record(id, "two", "agent", 1);
  store.bodyRevisions.record(id, "three", "human", 2, null, "two");
  expect(stored(store, id)).toEqual(["three"]);
  store.close();
});

test("service attributes sole turns, neutral overlaps, explicit saves and final writes without polling", async () => {
  const directory = await mkdtemp("/tmp/tether-body-turns-"), path = join(directory, "doc.md");
  const service = new DocumentService();
  try {
    await writeFile(path, "base");
    const grant = await service.open(path), base = await service.read(grant.documentId);
    service.store.bodyRevisions.reviewed(grant.documentId, base.bodyRevision);
    await service.setBodyTurns(grant.documentId, [{ agentId: "alice", signalId: "a" }]);
    await writeFile(path, "alice first");
    await service.source(grant.documentId);
    await writeFile(path, "alice final");
    await service.setBodyTurns(grant.documentId, [{ agentId: "alice", signalId: "a" }, { agentId: "bob", signalId: "b" }]);
    await writeFile(path, "overlap");
    await service.setBodyTurns(grant.documentId, [{ agentId: "bob", signalId: "b" }]);
    await writeFile(path, "bob final");
    await service.setBodyTurns(grant.documentId, []);
    await writeFile(path, "external");
    await service.saveBody({ documentId: grant.documentId, expectedLocationVersion: grant.locationVersion, body: "signed save", expectedBodyRevision: bodyRevision("external"), authorId: "alice" });
    const chain = await service.revisionChain(grant.documentId, base.bodyRevision);
    expect(chain.revisions.map(r => [r.body, r.authorId, r.open])).toEqual([
      ["alice final", "alice", false], ["overlap", null, false], ["bob final", "bob", false],
      ["external", null, false], ["signed save", "alice", false],
    ]);
    await expect(service.saveBody({ documentId: grant.documentId, expectedLocationVersion: grant.locationVersion, body: "lost", expectedBodyRevision: base.bodyRevision, authorId: "bob" })).rejects.toThrow();
    expect((await service.revisionChain(grant.documentId, base.bodyRevision)).revisions).toHaveLength(5);
  } finally { service.store.close(); await rm(directory, { recursive: true, force: true }); }
});
