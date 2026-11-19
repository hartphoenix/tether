import { watch as watchFolder, type FSWatcher } from "node:fs";
import { stat } from "node:fs/promises";
import { dirname } from "node:path";
import type { DocumentService } from "./document-service";

export type ObserverOptions = {
  watch?: (folder: string, listener: () => void) => FSWatcher;
  now?: () => number;
  /** How often to compare every open document's metadata with the last read, whatever the watches reported. */
  sweepMs?: number;
  /** How often to look at the clock; a longer gap than a few of these means the machine slept. */
  tickMs?: number;
  /** How long to gather a burst of folder events before checking (a save is several events; synced folders add more). */
  settleMs?: number;
};

/** A watch on an open document's folder or, while that folder is missing, on its nearest existing ancestor. */
type Watch = { watcher: FSWatcher; path: string; identity: string };

/**
 * Tells the document service when to look at the files readers have open. It watches each open document's folder,
 * never the file: an editor's atomic save replaces the file, and a watch on it would go silent. An event names nothing
 * reliable, so it is only a hint to compare metadata. Reconciling also happens when a reader subscribes, on a slow
 * schedule, and when the clock shows the machine has slept. The service reads a file only when its metadata changed.
 */
export class DocumentObserver {
  private readonly readers = new Map<string, number>();
  private readonly folders = new Map<string, string>();
  private readonly watches = new Map<string, Watch>();
  private readonly settling = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly watch: NonNullable<ObserverOptions["watch"]>;
  private readonly now: () => number;
  private readonly sweepMs: number;
  private readonly tickMs: number;
  private readonly settleMs: number;
  private timer?: ReturnType<typeof setInterval>;
  private lastTick = 0;
  private lastSweep = 0;
  private arming: Promise<void> = Promise.resolve();
  private readonly stopListening: () => void;

  constructor(private readonly service: DocumentService, options: ObserverOptions = {}) {
    this.watch = options.watch ?? ((folder, listener) => watchFolder(folder, { persistent: false }, listener));
    this.now = options.now ?? Date.now;
    this.sweepMs = options.sweepMs ?? 30_000;
    this.tickMs = options.tickMs ?? 5_000;
    this.settleMs = options.settleMs ?? 50;
    // A move or relink puts the document in another folder.
    this.stopListening = service.onChange(documentId => {
      if (this.readers.has(documentId) && this.folderOf(documentId) !== this.folders.get(documentId)) void this.arm();
    });
  }

  /** A reader is showing the document: watch its folder and reconcile now. The result stops observing for that reader. */
  observe(documentId: string): { reconciled: Promise<void>; release: () => void } {
    this.readers.set(documentId, (this.readers.get(documentId) ?? 0) + 1);
    if (!this.timer) {
      this.lastTick = this.lastSweep = this.now();
      this.timer = setInterval(() => this.tick(), this.tickMs);
      this.timer.unref?.();
    }
    const reconciled = this.arm().then(() => this.service.reconcile(documentId)).catch(() => {});
    let released = false;
    return { reconciled, release: () => {
      if (released) return;
      released = true;
      const count = (this.readers.get(documentId) ?? 1) - 1;
      if (count > 0) { this.readers.set(documentId, count); return; }
      this.readers.delete(documentId);
      clearTimeout(this.settling.get(documentId));
      this.settling.delete(documentId);
      if (!this.readers.size) { clearInterval(this.timer); this.timer = undefined; }
      void this.arm();
    } };
  }

  /** Compare every open document with its last read, and re-arm any watch whose folder was replaced or never existed. */
  reconcileAll(): Promise<void> {
    this.lastSweep = this.now();
    return this.arm().then(async () => {
      await Promise.all([...this.readers.keys()].map(documentId => this.service.reconcile(documentId).catch(() => {})));
    });
  }

  close(): void {
    this.stopListening();
    clearInterval(this.timer);
    this.timer = undefined;
    for (const timer of this.settling.values()) clearTimeout(timer);
    this.settling.clear();
    for (const { watcher } of this.watches.values()) watcher.close();
    this.watches.clear();
    this.readers.clear();
  }

  private tick(): void {
    const current = this.now(), slept = current - this.lastTick > this.tickMs * 3;
    this.lastTick = current;
    if (slept || current - this.lastSweep >= this.sweepMs) void this.reconcileAll();
  }

  /** The folder to watch, for a document on this machine. */
  private folderOf(documentId: string): string | undefined {
    const record = this.service.store.documentById(documentId);
    return record && record.machine_id === this.service.store.localMachineId ? dirname(record.path) : undefined;
  }

  private hint(folder: string): void {
    for (const documentId of this.readers.keys()) {
      if (this.folders.get(documentId) !== folder || this.settling.has(documentId)) continue;
      this.settling.set(documentId, setTimeout(() => {
        this.settling.delete(documentId);
        void this.service.reconcile(documentId).catch(() => {});
      }, this.settleMs));
    }
  }

  /** Watch exactly the open documents' folders. A watch is replaced when what it watches changed. */
  private arm(): Promise<void> {
    this.arming = this.arming.then(async () => {
      this.folders.clear();
      for (const documentId of this.readers.keys()) {
        const folder = this.folderOf(documentId);
        if (folder) this.folders.set(documentId, folder);
      }
      const wanted = new Set(this.folders.values());
      for (const [folder, { watcher }] of this.watches) {
        if (!wanted.has(folder)) { watcher.close(); this.watches.delete(folder); }
      }
      for (const folder of wanted) {
        const target = await existing(folder);
        const current = this.watches.get(folder);
        if (current && current.path === target?.path && current.identity === target.identity) continue;
        current?.watcher.close();
        this.watches.delete(folder);
        if (!target) continue;
        // An event in an ancestor may be the folder coming back: watch it again, then look.
        const listener = target.path === folder ? () => this.hint(folder) : () => { void this.arm().then(() => this.hint(folder)); };
        try {
          const watcher = this.watch(target.path, listener);
          // A watch that fails is dropped and re-armed by the next sweep.
          watcher.on("error", () => { watcher.close(); if (this.watches.get(folder)?.watcher === watcher) this.watches.delete(folder); });
          this.watches.set(folder, { watcher, ...target });
        } catch { /* Gone between the stat and the watch; the next sweep tries again. */ }
      }
    }).catch(() => {});
    return this.arming;
  }
}

/**
 * The folder, or its nearest existing ancestor. Its identity changes when the folder is replaced,
 * so a watch that a platform ties to the old folder is renewed.
 */
async function existing(folder: string): Promise<{ path: string; identity: string } | undefined> {
  for (let path = folder; ; path = dirname(path)) {
    const info = await stat(path).catch(() => null);
    if (info?.isDirectory()) return { path, identity: `${info.dev}:${info.ino}` };
    if (dirname(path) === path) return undefined;
  }
}
