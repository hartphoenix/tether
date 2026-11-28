import { afterEach, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { watch as watchFolder, type FSWatcher } from "node:fs";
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

/** A watch that reports only when the test fires it, so only reconciling and fired events can find a change. */
function silentWatch(refuse?: (folder: string) => NodeJS.ErrnoException | undefined) {
  const watched: string[] = [], closed: string[] = [];
  const listeners = new Map<string, () => void>(), watchers = new Map<string, EventEmitter>();
  const watch = (folder: string, listener: () => void) => {
    const refusal = refuse?.(folder);
    if (refusal) throw refusal;
    watched.push(folder);
    listeners.set(folder, listener);
    const watcher = Object.assign(new EventEmitter(), { close: () => { closed.push(folder); } });
    watchers.set(folder, watcher);
    return watcher as unknown as FSWatcher;
  };
  /** An event in the folder, as the platform would report it; resolves once the observer has acted on it. */
  const fire = async (folder: string) => { listeners.get(folder)!(); await Bun.sleep(100); };
  return { watch, watched, closed, fire, fail: (folder: string, error: Error) => watchers.get(folder)!.emit("error", error) };
}

const errno = (code: string) => Object.assign(new Error(`${code}: watch`), { code });

test("reconciling reads a file only when its metadata changed", async () => {
  const { path, reads, observer, documentId, revision } = await fixture({ watch: silentWatch().watch });
  reads.length = 0;
  await observer.observe(documentId).reconciled;
  expect(reads).toHaveLength(1);
  const first = revision();
  for (let i = 0; i < 3; i++) await observer.observe(documentId).reconciled;
  expect(reads).toHaveLength(1);
  await writeFile(path, "Second\n");
  await observer.observe(documentId).reconciled;
  expect(reads).toHaveLength(2);
  expect(revision()).not.toBe(first);
});

test("an event in the document's folder is a hint to re-read, and an atomic save is seen", async () => {
  const { folder, path, observer, documentId, revision, changed } = await fixture();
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

test("the observation service runs no timer while idle: a change no event reported appears when a reader subscribes", async () => {
  const timers: string[] = [];
  const { setInterval: interval, setTimeout: timeout } = globalThis;
  const record = (kind: string) => { if (new Error().stack?.includes("observation.ts")) timers.push(kind); };
  globalThis.setInterval = ((...args: Parameters<typeof interval>) => { record("interval"); return interval(...args); }) as typeof interval;
  globalThis.setTimeout = ((...args: Parameters<typeof timeout>) => { record("timeout"); return timeout(...args); }) as typeof timeout;
  try {
    const { path, reads, observer, documentId, revision } = await fixture({ watch: silentWatch().watch });
    const reader = observer.observe(documentId);
    await reader.reconciled;
    // Starting a watch looks once more after a burst's wait; then the reader is idle.
    await Bun.sleep(100);
    const first = revision();
    reads.length = 0;
    timers.length = 0;
    await writeFile(path, "Changed silently\n");
    await Bun.sleep(300);
    expect(reads).toHaveLength(0);
    expect(revision()).toBe(first);
    // A reader returning to view subscribes again.
    await observer.observe(documentId).reconciled;
    expect(revision()).not.toBe(first);
    expect(reads).toHaveLength(1);
    expect(timers).toEqual([]);
  } finally { globalThis.setInterval = interval; globalThis.setTimeout = timeout; }
});

test("a folder missing when the reader subscribes is watched through its parent, and its return is seen", async () => {
  const { folder, path, service, observer, documentId, changed } = await fixture();
  await rm(folder, { recursive: true });
  await observer.observe(documentId).reconciled;
  expect(service.observed(documentId)).toMatchObject({ error: { code: "file_missing" } });
  // A checkout brings it back.
  await mkdir(folder);
  await writeFile(path, "Checked out again\n");
  await changed(undefined);
});

test("a folder's deletion renews its watch: the parent is watched until the folder returns", async () => {
  const watch = silentWatch();
  const { directory, folder, path, service, observer, documentId, changed } = await fixture({ watch: watch.watch });
  await observer.observe(documentId).reconciled;
  expect(watch.watched).toEqual([folder]);
  await rm(folder, { recursive: true });
  await watch.fire(folder);
  expect(watch.closed).toEqual([folder]);
  expect(watch.watched).toEqual([folder, directory]);
  expect(service.observed(documentId)).toMatchObject({ error: { code: "file_missing" } });
  await mkdir(folder);
  await writeFile(path, "In the new folder\n");
  await watch.fire(directory);
  expect(watch.watched).toEqual([folder, directory, folder]);
  await changed(undefined);
  // Some platforms tie a watch to the folder, not its path: a replaced folder is watched again on its first event.
  await rm(folder, { recursive: true });
  await mkdir(folder);
  await watch.fire(folder);
  expect(watch.watched).toEqual([folder, directory, folder, folder]);
});

test("a watch that can't start reaches the reader with its reason and is retried on the next subscribe", async () => {
  let refusal: NodeJS.ErrnoException | undefined = errno("EMFILE");
  const watch = silentWatch(() => refusal);
  const { observer, documentId } = await fixture({ watch: watch.watch });
  const told: string[] = [];
  observer.onFailureChange(id => told.push(id));
  const first = observer.observe(documentId);
  await first.reconciled;
  expect(observer.failure(documentId)).toBe("the system's limit on watched folders was reached");
  expect(told).toEqual([documentId]);
  // Nothing retries it until a reader subscribes.
  refusal = undefined;
  await Bun.sleep(100);
  expect(watch.watched).toEqual([]);
  await observer.observe(documentId).reconciled;
  expect(observer.failure(documentId)).toBeUndefined();
  expect(told).toEqual([documentId, documentId]);
  // A watch that fails later is reported the same way.
  watch.fail(watch.watched[0]!, errno("EACCES"));
  expect(observer.failure(documentId)).toBe("the system denied access to its folder");
  expect(told).toHaveLength(3);
});

test("the last reader's release stops watching", async () => {
  const watch = silentWatch();
  const { folder, observer, documentId } = await fixture({ watch: watch.watch });
  const reader = observer.observe(documentId);
  await reader.reconciled;
  const second = observer.observe(documentId);
  await second.reconciled;
  reader.release();
  await Bun.sleep(20);
  expect(watch.closed).toEqual([]);
  second.release();
  await Bun.sleep(20);
  expect(watch.closed).toEqual([folder]);
});

test("a burst of events in a folder is acted on once", async () => {
  const watch = silentWatch();
  const { folder, service, observer, documentId } = await fixture({ watch: watch.watch });
  await observer.observe(documentId).reconciled;
  let arms = 0, reconciles = 0;
  // Re-arming checks every open document's folder, so it runs once per burst, not once per event.
  const spied = observer as unknown as { arm: () => Promise<void> }, arm = spied.arm.bind(observer);
  spied.arm = () => { arms++; return arm(); };
  const reconcile = service.reconcile.bind(service);
  service.reconcile = (id: string) => { reconciles++; return reconcile(id); };
  // A save is several events; synced folders add more.
  await Promise.all(Array.from({ length: 5 }, () => watch.fire(folder)));
  expect({ arms, reconciles }).toEqual({ arms: 1, reconciles: 1 });
});

test("a watch starting or stopping makes every watched folder look again once a burst's wait ends", async () => {
  // The wait is long enough that the subscribe's own reconcile has finished before the look again, even under load.
  const { directory, path, service, observer, documentId, changed, revision } = await fixture({ watch: silentWatch().watch, settleMs: 300 });
  await observer.observe(documentId).reconciled;
  // A change no event reported, made as the watch started.
  await writeFile(path, "Written as the watch started\n");
  await changed(revision(), 1_000);
  // Another document's folder: its watch stopping looks at this one too.
  const other = join(directory, "other"), otherPath = join(other, "notes.md");
  await mkdir(other);
  await writeFile(otherPath, "Other\n");
  const reader = observer.observe((await service.open(otherPath)).documentId);
  await reader.reconciled;
  // Past the look again its watch's start brought on, so only the stop can find this write.
  await Bun.sleep(400);
  await writeFile(path, "Written as the other watch stopped\n");
  reader.release();
  await changed(revision(), 1_000);
});

test("looking again after a watch starts doesn't start another look", async () => {
  const { directory, service, observer, documentId } = await fixture({ watch: silentWatch().watch });
  await observer.observe(documentId).reconciled;
  // A document whose folder is missing is watched through its parent: two folders, each looked at once.
  const gone = join(directory, "gone");
  await mkdir(gone);
  await writeFile(join(gone, "lost.md"), "Lost\n");
  const lost = (await service.open(join(gone, "lost.md"))).documentId;
  await rm(gone, { recursive: true });
  let reconciles = 0;
  const reconcile = service.reconcile.bind(service);
  service.reconcile = (id: string) => { reconciles++; return reconcile(id); };
  await observer.observe(lost).reconciled;
  await Bun.sleep(200);
  expect(reconciles).toBe(3);
  await Bun.sleep(300);
  expect(reconciles).toBe(3);
});

// On macOS, Bun's folder watches share one stream that restarts whenever a watch starts or stops in the process, and an
// event during the restart is dropped. An outside write landing then, as a reader reloads, must still reach it.
test.if(process.platform === "darwin")("a write landing just as a watch starts still reaches the reader", async () => {
  let started: (() => void) | undefined;
  const watch = (folder: string, listener: () => void) => {
    const watcher = watchFolder(folder, { persistent: false }, listener);
    started?.();
    return watcher;
  };
  const { path, documentId, observer, revision } = await fixture({ watch, settleMs: 5 });
  let reader = observer.observe(documentId);
  await reader.reconciled;
  let missed = 0;
  const runs = Number(process.env.OBSRACE_RUNS ?? 300);
  for (let i = 0; i < runs; i++) {
    const before = revision();
    let written: Promise<void> | undefined;
    started = () => { started = undefined; written = writeFile(path, `Run ${i}\n`); };
    // A reload: the last reader goes, and its page subscribes again.
    reader.release();
    await Bun.sleep(5);
    reader = observer.observe(documentId);
    await reader.reconciled;
    await written;
    const begun = Date.now();
    while (revision() === before && Date.now() - begun < 500) await Bun.sleep(2);
    if (revision() === before) missed++;
  }
  reader.release();
  expect(`${missed} of ${runs} writes missed`).toBe(`0 of ${runs} writes missed`);
}, 120_000);
