import { afterEach, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import type { FSWatcher } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DocumentService } from "../src/documents/document-service";
import { DocumentObserver, type ObserverOptions } from "../src/documents/observation";
import { readSafe } from "../src/documents/safe-files";

const cleanups: (() => unknown)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function fixture(options: ObserverOptions = {}) {
  const directory = await realpath(await mkdtemp(join("/tmp", "tether-observation-")));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  const folder = join(directory, "docs"), path = join(folder, "plan.md");
  await mkdir(folder);
  await writeFile(path, "First\n");
  const reads: string[] = [];
  const service = new DocumentService({ storePath: join(directory, "tether.sqlite"), readText: async file => { reads.push(file); return readSafe(file); } });
  cleanups.push(() => service.store.close());
  const { documentId } = await service.open(path);
  const observer = new DocumentObserver(service, options);
  cleanups.push(() => observer.close());
  const revision = () => { const observed = service.observed(documentId); return observed && "bodyRevision" in observed ? observed.bodyRevision : undefined; };
  /** Wait until the service has read a different body, without asking it to. */
  const changed = async (from: string | undefined, timeoutMs = 3_000) => {
    for (const started = Date.now(); Date.now() - started < timeoutMs; await Bun.sleep(10)) if (revision() && revision() !== from) return;
    throw new Error("The change was not observed.");
  };
  return { directory, folder, path, reads, service, documentId, observer, revision, changed };
}

/** A watch that never reports anything, so only reconciling can find a change. */
function silentWatch() {
  const watched: string[] = [], closed: string[] = [];
  const watch = (folder: string) => {
    watched.push(folder);
    return Object.assign(new EventEmitter(), { close: () => { closed.push(folder); } }) as unknown as FSWatcher;
  };
  return { watch, watched, closed };
}

test("reconciling reads a file only when its metadata changed", async () => {
  const { path, reads, observer, documentId, revision } = await fixture({ watch: silentWatch().watch });
  reads.length = 0;
  await observer.observe(documentId).reconciled;
  expect(reads).toHaveLength(1);
  const first = revision();
  for (let i = 0; i < 3; i++) await observer.reconcileAll();
  expect(reads).toHaveLength(1);
  await writeFile(path, "Second\n");
  await observer.reconcileAll();
  expect(reads).toHaveLength(2);
  expect(revision()).not.toBe(first);
});

test("an event in the document's folder is a hint to re-read, and an atomic save is seen", async () => {
  const { folder, path, observer, documentId, revision, changed } = await fixture({ sweepMs: 600_000 });
  await observer.observe(documentId).reconciled;
  const first = revision();
  // An editor's save: a temporary file renamed over the document.
  await writeFile(join(folder, ".plan.md.tmp"), "Saved by an editor\n");
  await Bun.$`mv ${join(folder, ".plan.md.tmp")} ${path}`.quiet();
  await changed(first);
  const second = revision();
  await writeFile(path, "Written in place\n");
  await changed(second);
});

test("waking from sleep reconciles every open document", async () => {
  let clock = 1_000_000;
  const { path, reads, observer, documentId, revision, changed } = await fixture({ watch: silentWatch().watch, now: () => clock, tickMs: 10, sweepMs: 600_000_000 });
  await observer.observe(documentId).reconciled;
  const first = revision();
  reads.length = 0;
  await writeFile(path, "Changed while asleep\n");
  // Ticks a normal interval apart reconcile nothing.
  for (let i = 0; i < 5; i++) { clock += 10; await Bun.sleep(15); }
  expect(reads).toHaveLength(0);
  // The clock jumps as it does after sleep.
  clock += 60_000;
  await changed(first);
  expect(reads).toHaveLength(1);
});

test("the slow schedule finds a change no event reported", async () => {
  const { path, observer, documentId, revision, changed } = await fixture({ watch: silentWatch().watch, tickMs: 20, sweepMs: 100 });
  await observer.observe(documentId).reconciled;
  const first = revision();
  await writeFile(path, "Changed silently\n");
  await changed(first, 2_000);
});

test("a folder missing when the reader subscribes is watched through its parent, and its return is seen", async () => {
  const { folder, path, service, observer, documentId, changed } = await fixture({ sweepMs: 600_000 });
  await rm(folder, { recursive: true });
  await observer.observe(documentId).reconciled;
  expect(service.observed(documentId)).toMatchObject({ error: { code: "file_missing" } });
  // A checkout brings it back.
  await mkdir(folder);
  await writeFile(path, "Checked out again\n");
  await changed(undefined);
});

test("a replaced folder's watch is renewed, and the last reader's release stops watching", async () => {
  const watch = silentWatch();
  const { folder, path, observer, documentId } = await fixture({ watch: watch.watch, sweepMs: 600_000 });
  const reader = observer.observe(documentId);
  await reader.reconciled;
  expect(watch.watched).toEqual([folder]);
  // Some platforms tie a watch to the folder, not its path.
  await rm(folder, { recursive: true });
  await mkdir(folder);
  await writeFile(path, "In the new folder\n");
  await observer.reconcileAll();
  expect(watch.watched).toEqual([folder, folder]);
  expect(watch.closed).toEqual([folder]);
  const second = observer.observe(documentId);
  await second.reconciled;
  reader.release();
  expect(watch.closed).toHaveLength(1);
  second.release();
  await observer.reconcileAll();
  expect(watch.closed).toEqual([folder, folder]);
});
