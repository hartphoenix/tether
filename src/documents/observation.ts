import { watch as watchFolder, type FSWatcher } from "node:fs";
import { stat } from "node:fs/promises";
import { dirname } from "node:path";
import type { DocumentService } from "./document-service";

export type ObserverOptions = {
  watch?: (folder: string, listener: () => void) => FSWatcher;
  /** How long to gather a burst of folder events before checking (a save is several events; synced folders add more). */
  settleMs?: number;
};

/** A watch on an open document's folder or, while that folder is missing, on its nearest existing ancestor. */
type Watch = { watcher: FSWatcher; path: string; identity: string };

/**
 * Tells the document service when to look at the files readers have open. It watches each open document's folder,
 * never the file: an editor's atomic save replaces the file, and a watch on it would go silent. An event names nothing
 * reliable, so it is only a hint to compare metadata; it also renews the watch when its folder was deleted or replaced.
 * Reconciling happens on those hints, when a reader subscribes, and once a burst's wait after any watch starts or stops:
 * on macOS a process's watches share one stream that restarts then, and drops an event made during the restart.
 * Nothing runs on a schedule: a change made while the machine sleeps reaches its disk after wake and fires the watch.
 * The service reads a file only when its metadata changed.
 */
export class DocumentObserver {
  private readonly readers = new Map<string, number>();
  private readonly folders = new Map<string, string>();
  private readonly watches = new Map<string, Watch>();
  /** Why a folder's watch could not start, until a later subscribe starts it. */
  private readonly failures = new Map<string, string>();
  /** A burst of events in a folder, gathered before it is acted on once. */
  private readonly settling = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly watch: NonNullable<ObserverOptions["watch"]>;
  private readonly settleMs: number;
  private arming: Promise<void> = Promise.resolve();
  private readonly stopListening: () => void;
  private readonly listeners = new Set<(documentId: string) => void>();

  constructor(private readonly service: DocumentService, options: ObserverOptions = {}) {
    this.watch = options.watch ?? ((folder, listener) => watchFolder(folder, { persistent: false }, listener));
    this.settleMs = options.settleMs ?? 50;
    // A move or relink puts the document in another folder.
    this.stopListening = service.onChange(documentId => {
      if (this.readers.has(documentId) && this.folderOf(documentId) !== this.folders.get(documentId)) void this.arm();
    });
  }

  /** A reader is showing the document: watch its folder and reconcile now. The result stops observing for that reader. */
  observe(documentId: string): { reconciled: Promise<void>; release: () => void } {
    this.readers.set(documentId, (this.readers.get(documentId) ?? 0) + 1);
    const reconciled = this.arm().then(() => this.service.reconcile(documentId)).catch(() => {});
    let released = false;
    return { reconciled, release: () => {
      if (released) return;
      released = true;
      const count = (this.readers.get(documentId) ?? 1) - 1;
      if (count > 0) { this.readers.set(documentId, count); return; }
      this.readers.delete(documentId);
      void this.arm();
    } };
  }

  /** Why the document's folder isn't watched, so outside changes appear only when a reader subscribes again. */
  failure(documentId: string): string | undefined {
    const folder = this.folders.get(documentId);
    return folder === undefined ? undefined : this.failures.get(folder);
  }

  /** Called with each open document whose watch started or stopped working. */
  onFailureChange(listener: (documentId: string) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  close(): void {
    this.stopListening();
    this.listeners.clear();
    for (const timer of this.settling.values()) clearTimeout(timer);
    this.settling.clear();
    for (const { watcher } of this.watches.values()) watcher.close();
    this.watches.clear();
    this.failures.clear();
    this.readers.clear();
  }

  /** The folder to watch, for a document on this machine. */
  private folderOf(documentId: string): string | undefined {
    const record = this.service.store.documentById(documentId);
    return record && record.machine_id === this.service.store.localMachineId ? dirname(record.path) : undefined;
  }

  /**
   * Once per burst: the burst may be the folder going or coming back, so renew the watch if so, then look.
   * Restarting the wait looks only after it ends, as after a watch starts or stops.
   */
  private hint(folder: string, restart = false): void {
    if (this.settling.has(folder) && !restart) return;
    clearTimeout(this.settling.get(folder));
    this.settling.set(folder, setTimeout(() => {
      this.settling.delete(folder);
      void this.arm().then(() => {
        for (const [documentId, watched] of this.folders) if (watched === folder) void this.service.reconcile(documentId).catch(() => {});
      });
    }, this.settleMs));
  }

  private fail(folder: string, reason: string | undefined): void {
    if (this.failures.get(folder) === reason) return;
    if (reason === undefined) this.failures.delete(folder); else this.failures.set(folder, reason);
    for (const [documentId, watched] of this.folders) if (watched === folder) for (const listener of this.listeners) listener(documentId);
  }

  /** Watch exactly the open documents' folders. A watch is replaced when what it watches changed. */
  private arm(): Promise<void> {
    this.arming = this.arming.then(async () => {
      let changed = false;
      this.folders.clear();
      for (const documentId of this.readers.keys()) {
        const folder = this.folderOf(documentId);
        if (folder) this.folders.set(documentId, folder);
      }
      const wanted = new Set(this.folders.values());
      for (const [folder, { watcher }] of this.watches) {
        if (!wanted.has(folder)) { watcher.close(); this.watches.delete(folder); changed = true; }
      }
      for (const folder of this.failures.keys()) if (!wanted.has(folder)) this.failures.delete(folder);
      for (const folder of wanted) {
        const target = await existing(folder);
        const current = this.watches.get(folder);
        if (current && current.path === target?.path && current.identity === target.identity) continue;
        if (current) { current.watcher.close(); this.watches.delete(folder); changed = true; }
        if (!target) continue;
        const listener = () => this.hint(folder);
        try {
          const watcher = this.watch(target.path, listener);
          // A watch that fails is dropped, shown to the reader, and started again when a reader next subscribes.
          watcher.on("error", cause => {
            watcher.close();
            if (this.watches.get(folder)?.watcher !== watcher) return;
            this.watches.delete(folder);
            this.fail(folder, watchFailure(cause));
          });
          this.watches.set(folder, { watcher, ...target });
          changed = true;
          this.fail(folder, undefined);
        } catch (cause) { this.fail(folder, watchFailure(cause)); }
      }
      // A change during the restart reached no watch: look at every watched folder once the stream is back.
      if (changed) for (const folder of this.watches.keys()) this.hint(folder, true);
    }).catch(() => {});
    return this.arming;
  }
}

/** The reason a watch couldn't start, in the reader's words. */
function watchFailure(cause: unknown): string {
  const code = (cause as NodeJS.ErrnoException | undefined)?.code;
  if (code === "EMFILE" || code === "ENFILE" || code === "ENOSPC") return "the system's limit on watched folders was reached";
  if (code === "EACCES" || code === "EPERM") return "the system denied access to its folder";
  if (code === "ENOENT") return "its folder changed while Tether was starting to watch it";
  return code ? `the system refused (${code})` : "the system refused";
}

/**
 * The folder, or its nearest existing ancestor. Its identity changes when the folder is replaced,
 * so a watch that a platform ties to the old folder is renewed. Linux can give a folder recreated
 * at once the old one's inode, so the identity includes its birth time.
 */
async function existing(folder: string): Promise<{ path: string; identity: string } | undefined> {
  for (let path = folder; ; path = dirname(path)) {
    const info = await stat(path, { bigint: true }).catch(() => null);
    if (info?.isDirectory()) return { path, identity: `${info.dev}:${info.ino}:${info.birthtimeNs}` };
    if (dirname(path) === path) return undefined;
  }
}
