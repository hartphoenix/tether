import { afterEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { bodyRevision, validateAnnotationEvent } from "../src/core/index";
import { DocumentConflictError, DocumentNotFoundError, DocumentService, PrivateStore, RealPathMutationQueue } from "../src/documents/index";

const directories: string[] = [];
afterEach(async () => { for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true }); });

async function fixture(source = "Hello world\n") {
  const directory = await mkdtemp(join("/tmp", "tether-documents-")); directories.push(directory);
  const path = join(directory, "example.md"); await writeFile(path, source); return { directory, path };
}
function anchor(revision: string) {
  return { exact: "Hello", prefix: "", suffix: " world", projectionStart: 0, projectionEnd: 5, bodyRevision: revision };
}

describe("DocumentService grants and body writes", () => {
  test("opens a canonical Markdown path and reads it by document ID", async () => {
    const file = await fixture();
    const service = new DocumentService(); const session = await service.open(file.path);
    expect(session.path).toBe(await realpath(file.path)); expect((await service.read(session.documentId)).body).toBe("Hello world\n");
    await expect(service.read(crypto.randomUUID())).rejects.toBeInstanceOf(DocumentNotFoundError);
  });

  test("writes clean exact Markdown and rechecks external edits", async () => {
    const file = await fixture("Body\n"); await chmod(file.path, 0o640);
    const service = new DocumentService(); const session = await service.open(file.path); const initial = await service.read(session.documentId);
    await writeFile(file.path, "External\n");
    await expect(service.saveBody({ documentId: session.documentId, expectedLocationVersion: session.locationVersion, body: "Changed\n", expectedBodyRevision: initial.bodyRevision })).rejects.toBeInstanceOf(DocumentConflictError);
    const external = await service.read(session.documentId);
    const saved = await service.saveBody({ documentId: session.documentId, expectedLocationVersion: session.locationVersion, body: "Changed\n", expectedBodyRevision: external.bodyRevision });
    expect(saved.body).toBe("Changed\n"); expect(await readFile(file.path, "utf8")).toBe("Changed\n"); expect((await stat(file.path)).mode & 0o777).toBe(0o640);
  });

  test("does not overwrite an external write that lands after the temporary file is complete", async () => {
    const file = await fixture("Original\n");
    const service = new DocumentService({ beforeBodyReplace: async (path) => { await writeFile(path, "External writer\n"); } });
    const session = await service.open(file.path); const initial = await service.read(session.documentId);
    await expect(service.saveBody({ documentId: session.documentId, expectedLocationVersion: session.locationVersion, body: "Tether edit\n", expectedBodyRevision: initial.bodyRevision })).rejects.toBeInstanceOf(DocumentConflictError);
    expect(await readFile(file.path, "utf8")).toBe("External writer\n");
  });
});

describe("private review storage", () => {
  test("open, note, reply, and acknowledge never alter Markdown bytes or mtime", async () => {
    const file = await fixture(); const database = join(file.directory, "tether.sqlite");
    const before = await stat(file.path); const service = new DocumentService({ storePath: database }); const session = await service.open(file.path);
    const initial = await service.read(session.documentId);
    const note = await service.appendEvent({ type: "note",  documentId: session.documentId, actor: "hart", body: "Clarify.", anchor: anchor(initial.bodyRevision), expectedBodyRevision: initial.bodyRevision, operationId: "note-1" });
    const threadId = (note.annotations.events[0] as { id: string }).id;
    await service.appendEvent({ type: "reply",  documentId: session.documentId, actor: "assistant", threadId, body: "Done.", operationId: "reply-1" });
    const pending = await service.pending(session.documentId, "assistant", "review-bot");
    await service.appendEvent({ type: "ack",  documentId: session.documentId, actor: "assistant", consumer: "review-bot", cursor: pending.cursor, operationId: "ack-1" });
    const after = await stat(file.path);
    expect(await readFile(file.path, "utf8")).toBe("Hello world\n"); expect(after.mtimeMs).toBe(before.mtimeMs); expect(after.size).toBe(before.size);
  });

  test("persists private conversations across a service restart", async () => {
    const file = await fixture(); const database = join(file.directory, "tether.sqlite");
    let store = new PrivateStore(database); let service = new DocumentService({ store }); let session = await service.open(file.path); const initial = await service.read(session.documentId);
    const written = await service.appendEvent({ type: "note",  documentId: session.documentId, actor: "hart", body: "Persist me.", anchor: anchor(initial.bodyRevision), expectedBodyRevision: initial.bodyRevision, operationId: "persist-1" });
    const id = (written.annotations.events[0] as { id: string }).id; store.close();
    store = new PrivateStore(database); service = new DocumentService({ store }); session = await service.open(file.path);
    expect((await service.thread(session.documentId, id)).thread.note.body).toBe("Persist me."); expect(await readFile(file.path, "utf8")).toBe("Hello world\n"); store.close();
  });

  test("an in-flight read cannot recreate a document record deleted after its grant check", async () => {
    const file = await fixture(); let releaseRead!: () => void; let markReadStarted!: () => void;
    const readStarted = new Promise<void>((resolve) => { markReadStarted = resolve; });
    const readGate = new Promise<void>((resolve) => { releaseRead = resolve; });
    const service = new DocumentService({ readText: async (path) => { markReadStarted(); await readGate; return readFile(path, "utf8"); } });
    const session = await service.open(file.path); const reading = service.read(session.documentId); await readStarted;
    // Service reads now serialize with saves/deletion to keep revision history ordered.
    // Simulate an out-of-band removal while the filesystem read is suspended.
    service.store.db.query("DELETE FROM documents WHERE path = ?").run(session.path);
    releaseRead();
    await expect(reading).rejects.toBeInstanceOf(DocumentNotFoundError);
    expect(service.store.documentForPath(session.path)).toBeNull();
  });

  test("a save queued before deletion cannot run afterward or recreate storage", async () => {
    class ObservedQueue extends RealPathMutationQueue {
      onEnqueued = () => {};
      override run<T>(path: string, operation: () => Promise<T> | T): Promise<T> {
        const result = super.run(path, operation);
        this.onEnqueued();
        return result;
      }
    }
    const queue = new ObservedQueue();
    const file = await fixture(); const service = new DocumentService({ queue }); const session = await service.open(file.path); const initial = await service.read(session.documentId);
    let releaseQueue!: () => void; const queueGate = new Promise<void>((resolve) => { releaseQueue = resolve; });
    const blocker = service.queue.run(session.documentId, async () => { await queueGate; });
    const deletionQueued = new Promise<void>(resolve => { queue.onEnqueued = resolve; });
    const deleting = service.deleteConversation(session.path); await deletionQueued;
    const saveQueued = new Promise<void>(resolve => { queue.onEnqueued = resolve; });
    const saving = service.saveBody({ documentId: session.documentId, expectedLocationVersion: session.locationVersion, body: "Stale queued save\n", expectedBodyRevision: initial.bodyRevision }); await saveQueued;
    releaseQueue(); await blocker; await deleting;
    service.store.db.query("DELETE FROM documents WHERE path = ?").run(session.path);
    await expect(saving).rejects.toBeInstanceOf(DocumentNotFoundError);
    expect(await readFile(file.path, "utf8")).toBe("Hello world\n"); expect(service.store.documentForPath(session.path)).toBeNull();
  });

  test("replays identical operation IDs and conflicts on changed payloads", async () => {
    const file = await fixture(); const service = new DocumentService(); const session = await service.open(file.path); const initial = await service.read(session.documentId);
    const input = { documentId: session.documentId, actor: "hart", body: "Once.", anchor: anchor(initial.bodyRevision), expectedBodyRevision: initial.bodyRevision, operationId: "stable-id" };
    const first = await service.appendEvent({ ...input, type: "note" }); const replay = await service.appendEvent({ ...input, type: "note" });
    expect(replay.mutation).toEqual({ ...first.mutation, replayed: true }); expect(replay.annotations.events).toHaveLength(1);
    await expect(service.appendEvent({ type: "note",  ...input, body: "Different." })).rejects.toBeInstanceOf(DocumentConflictError);
  });

  test("uses consumer-specific opaque cursors, including an empty observation", async () => {
    const file = await fixture(); const service = new DocumentService(); const session = await service.open(file.path);
    const empty = await service.pending(session.documentId, "assistant", "worker-a"); expect(empty.events).toHaveLength(0); expect(empty.cursor).toMatch(/^r-/);
    await service.appendEvent({ type: "ack",  documentId: session.documentId, actor: "assistant", consumer: "worker-a", cursor: empty.cursor, operationId: "ack-empty" });
    const initial = await service.read(session.documentId);
    await service.appendEvent({ type: "note",  documentId: session.documentId, actor: "hart", body: "New.", anchor: anchor(initial.bodyRevision), expectedBodyRevision: initial.bodyRevision, operationId: "new-note" });
    expect((await service.pending(session.documentId, "assistant", "worker-a")).events).toHaveLength(1);
    expect((await service.pending(session.documentId, "assistant", "worker-b")).events).toHaveLength(1);
    await expect(service.appendEvent({ type: "ack",  documentId: session.documentId, actor: "assistant", consumer: "worker-b", cursor: empty.cursor, operationId: "wrong-consumer" })).rejects.toBeInstanceOf(DocumentConflictError);
  });

  test("reports when the Markdown body changed after a consumer acknowledged it", async () => {
    const file = await fixture(); const service = new DocumentService(); const session = await service.open(file.path);
    const pending = await service.pending(session.documentId, "assistant");
    await service.appendEvent({ type: "ack",  documentId: session.documentId, actor: "assistant", cursor: pending.cursor, operationId: "body-ack" });
    expect((await service.pending(session.documentId, "assistant")).bodyChangedSinceAck).toBe(false);
    await service.saveBody({ documentId: session.documentId, expectedLocationVersion: session.locationVersion, body: "Changed after review\n", expectedBodyRevision: pending.bodyRevision });
    expect((await service.pending(session.documentId, "assistant")).bodyChangedSinceAck).toBe(true);
  });

  test("checks a thread's expected latest sequence", async () => {
    const file = await fixture(); const service = new DocumentService(); const session = await service.open(file.path); const initial = await service.read(session.documentId);
    const note = await service.appendEvent({ type: "note",  documentId: session.documentId, actor: "hart", body: "Thread.", anchor: anchor(initial.bodyRevision), expectedBodyRevision: initial.bodyRevision, operationId: "c" });
    const threadId = (note.annotations.events[0] as { id: string }).id;
    await service.appendEvent({ type: "reply",  documentId: session.documentId, actor: "assistant", threadId, body: "Reply.", expectedThreadSequence: 1, operationId: "r" });
    await expect(service.appendEvent({ type: "resolve",  documentId: session.documentId, actor: "hart", threadId, expectedThreadSequence: 1, operationId: "stale" })).rejects.toBeInstanceOf(DocumentConflictError);
    expect((await service.appendEvent({ type: "resolve",  documentId: session.documentId, actor: "hart", threadId, expectedThreadSequence: 2, operationId: "current" })).annotations.threads[0]).toMatchObject({ status: "resolved" });
  });

  test("exports only displayed unresolved content and imports it without absolute paths or history", async () => {
    const first = await fixture(); const service = new DocumentService(); const session = await service.open(first.path); const initial = await service.read(session.documentId);
    const note = await service.appendEvent({ type: "note",  documentId: session.documentId, actor: "hart", body: "Old secret text.", anchor: anchor(initial.bodyRevision), expectedBodyRevision: initial.bodyRevision, operationId: "ec" });
    const threadId = (note.annotations.events[0] as { id: string }).id;
    await service.appendEvent({ type: "edit",  documentId: session.documentId, actor: "hart", threadId, targetId: threadId, body: "Current text.", operationId: "ee" });
    const reply = await service.appendEvent({ type: "reply",  documentId: session.documentId, actor: "assistant", threadId, body: "Remove this reply.", operationId: "er" });
    const replyId = (reply.annotations.events[2] as { id: string }).id;
    await service.appendEvent({ type: "delete",  documentId: session.documentId, actor: "assistant", threadId, targetId: replyId, operationId: "ed" });
    const exported = await service.exportReviews([session.documentId]); const encoded = JSON.stringify(exported);
    expect(encoded).toContain("Current text."); expect(encoded).not.toContain("Old secret text."); expect(encoded).not.toContain("Remove this reply."); expect(encoded).not.toContain(first.directory); expect(encoded).not.toContain("latestEvent");
    const destination = join(first.directory, "imported"); const paths = await service.importReviews(exported, destination);
    const imported = await service.open(paths[0]); const importedThreads = (await service.read(imported.documentId)).annotations;
    expect(importedThreads.threads[0]).toMatchObject({ status: "open", note: { actor: "hart", body: "Current text." }, replies: [] });
  });

  test("imports packages from earlier versions, whose threads and events used the old name comment", async () => {
    const first = await fixture(); const service = new DocumentService(); const session = await service.open(first.path); const initial = await service.read(session.documentId);
    const at = "2026-01-01T00:00:00.000Z", old = anchor(initial.bodyRevision);
    const versionOne = { format: "tether-review", version: 1, documents: [{ name: "one.md", body: "Hello world\n", threads: [{ comment: { actor: "hart", createdAt: at, anchor: old, body: "From version 1." }, replies: [{ actor: "assistant", createdAt: at, body: "Answer." }], status: "open" }] }] };
    const versionTwo = { format: "tether-review", version: 2, documents: [{ name: "two.md", body: "Hello world\n", threads: [], events: [
      { type: "comment", id: "c-1", seq: 1, actor: "hart", createdAt: at, anchor: old, body: "From version 2." },
      { type: "reply", id: "r-1", seq: 2, threadId: "c-1", actor: "assistant", createdAt: at, body: "Answer." },
    ] }] };
    for (const [value, body] of [[versionOne, "From version 1."], [versionTwo, "From version 2."]] as const) {
      const [path] = await service.importReviews(value, join(first.directory, `imported-${value.version}`));
      const { annotations } = await service.read((await service.open(path!)).documentId);
      expect(annotations.threads[0]).toMatchObject({ status: "open", note: { actor: "hart", body }, replies: [{ body: "Answer." }] });
      expect((annotations.events as Array<{ type: string }>).map(event => event.type)).toEqual(["note", "reply"]);
    }
    expect((await service.exportReviews([session.documentId])).version).toBe(3);
  });

  test("suffixes exported basenames case-insensitively so its own package can import", async () => {
    const directory = await mkdtemp(join("/tmp", "tether-export-names-")); directories.push(directory);
    const leftDirectory = join(directory, "left"); const rightDirectory = join(directory, "right");
    await Promise.all([mkdir(leftDirectory), mkdir(rightDirectory)]);
    const upper = join(leftDirectory, "Example.md"); const lower = join(rightDirectory, "example.md"); await writeFile(upper, "Upper\n"); await writeFile(lower, "Lower\n");
    const service = new DocumentService(); const upperSession = await service.open(upper); const lowerSession = await service.open(lower);
    const exported = await service.exportReviews([upperSession.documentId, lowerSession.documentId]);
    expect(exported.documents.map((item) => item.name)).toEqual(["Example.md", "example (2).md"]);
    const imported = await service.importReviews(exported, join(directory, "destination"));
    expect(imported).toHaveLength(2); expect(await readFile(imported[0], "utf8")).toBe("Upper\n"); expect(await readFile(imported[1], "utf8")).toBe("Lower\n");
  });

  test("preserves an existing destination file when package import collides", async () => {
    const source = await fixture("Package body\n"); const service = new DocumentService(); const session = await service.open(source.path);
    const exported = await service.exportReviews([session.documentId]); const destination = join(source.directory, "collision");
    await mkdir(destination);
    const existing = join(destination, "example.md"); await writeFile(existing, "Keep this\n");
    await expect(service.importReviews(exported, destination)).rejects.toBeTruthy();
    expect(await readFile(existing, "utf8")).toBe("Keep this\n");
  });

  test("preserves a missing file's existing private conversation when import targets its path", async () => {
    const source = await fixture("Package body\n"); const service = new DocumentService(); const session = await service.open(source.path);
    const exported = await service.exportReviews([session.documentId]); const destination = join(source.directory, "missing-record");
    await mkdir(destination);
    const target = join(await realpath(destination), "example.md"); service.store.ensureDocument(target, 1);
    const existingEvent = validateAnnotationEvent({ type: "note", id: "existing", seq: 1, actor: "hart", createdAt: "now", body: "Existing private conversation", anchor: anchor(bodyRevision("Absent\n")) });
    service.store.replaceEvents(target, [existingEvent], 1);
    await expect(service.importReviews(exported, destination)).rejects.toBeInstanceOf(DocumentConflictError);
    expect(service.store.events(target)).toEqual([existingEvent]);
    await expect(readFile(target, "utf8")).rejects.toBeTruthy();
  });
});

describe("RealPathMutationQueue", () => {
  test("serializes one path and allows another path concurrently", async () => {
    const queue = new RealPathMutationQueue(); let active = 0; let maximum = 0; let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const first = queue.run("/tmp/one.md", async () => { active++; maximum = Math.max(maximum, active); await gate; active--; });
    const second = queue.run("/tmp/one.md", async () => { active++; maximum = Math.max(maximum, active); active--; });
    const third = queue.run("/tmp/two.md", async () => { active++; maximum = Math.max(maximum, active); active--; });
    await new Promise<void>((resolve) => setTimeout(resolve, 0)); expect(active).toBe(1); release(); await Promise.all([first, second, third]); expect(maximum).toBe(2);
  });
});

test("document loads expose the stored seen cursor without advancing it", async () => {
  const file = await fixture();
  const service = new DocumentService();
  try {
    const session = await service.open(file.path);
    const initial = await service.read(session.documentId);
    expect(initial.seenThreadSequence).toBe(0);
    const noted = await service.appendEvent({ type: "note",  documentId: session.documentId, actor: "assistant", body: "Review this", anchor: anchor(initial.bodyRevision), expectedBodyRevision: initial.bodyRevision });
    await service.markSeen(session.documentId, { bodyRevision: initial.bodyRevision, threadSequence: noted.annotations.maxSequence });
    const loaded = await service.read(session.documentId);
    expect(loaded.seenThreadSequence).toBe(1);
    const threadId = (noted.annotations.threads[0] as { id: string }).id;
    const replied = await service.appendEvent({ type: "reply",  documentId: session.documentId, actor: "assistant", threadId, body: "New activity" });
    expect((await service.read(session.documentId)).seenThreadSequence).toBe(1);
    await service.markSeen(session.documentId, { bodyRevision: initial.bodyRevision, threadSequence: replied.annotations.maxSequence });
    expect(loaded.seenThreadSequence).toBe(1);
    expect((await service.read(session.documentId)).seenThreadSequence).toBe(2);
  } finally { service.store.close(); }
});
