import { errorDetails, diagnosticText } from "../shared/diagnostics";
import type { HostAdapter, HostTarget } from "../hosts/host-adapter";
import type { DocumentReference } from "../storage/private-store";
import type { FolioEntry, FolioMutationResult, FolioRetention, ListFolioOptions, RecentEntry, RecentsRegistry, SavedFilter } from "./registry";

export type RecentFile = RecentEntry & { name: string; directory: string };

export type RecentsSnapshot = {
  sequence: number;
  files: RecentFile[];
};

export type FolioSnapshot = {
  sequence: number;
  files: FolioEntry[];
  retention: FolioRetention;
  filters: SavedFilter[];
};

export type SyncRecentsResult = {
  entries: RecentEntry[];
  hostSynchronized: boolean;
  hostSyncStatus: "unsupported" | "skipped" | "succeeded" | "failed";
  hostSequence?: number;
  hostIssue?: { code: string; message: string; details?: unknown };
};

export type RecordRecentResult = SyncRecentsResult & { entry: RecentEntry };
export type RecordRecentsResult = SyncRecentsResult & { added: RecentEntry[] };
export type RecentsSubscriber = (snapshot: RecentsSnapshot) => void;
export type FolioSubscriber = (snapshot: FolioSnapshot) => void;

async function synchronizeHost(host: HostAdapter, entries: RecentEntry[], target?: HostTarget): Promise<boolean> {
  if (typeof host.recentsChanged !== "function") return false;
  return (await host.recentsChanged(entries, target)) !== false;
}

/**
 * The daemon-owned Recents boundary. Storage reads, writes, snapshot ordering,
 * and publication share one queue. Host work uses a separate ordered queue,
 * so a slow launcher never blocks durable mutations or snapshot reads.
 */
/** An operation that waits or runs longer than this is logged to the service's stderr. */
const SLOW_OPERATION_MS = 5_000;

/** List work that identical requests share: it stops once every caller's signal has aborted. */
type SharedList = { promise: Promise<FolioSnapshot>; callers: number; stop: AbortController };

/** Identical list requests have the same key, whatever the order of their options. */
function listKey(options: ListFolioOptions, expire: boolean): string {
  const entries = Object.entries(options).filter(([, value]) => value !== undefined).sort(([a], [b]) => a.localeCompare(b));
  return JSON.stringify([entries, expire]);
}

/** Two snapshots show the same Folio: the same files, filters and retention, whatever their sequence. */
function sameFolio(a: FolioSnapshot, b: FolioSnapshot): boolean {
  return JSON.stringify([a.files, a.filters, a.retention]) === JSON.stringify([b.files, b.filters, b.retention]);
}

export class RecentsService {
  private tail = Promise.resolve();
  private hostTail: Promise<unknown> = Promise.resolve();
  private sequence = 0;
  private cached?: FolioSnapshot;
  private waitingPageSnapshot?: Promise<FolioSnapshot>;
  private readonly lists = new Map<string, SharedList>();
  private readonly subscribers = new Set<RecentsSubscriber>();
  private readonly folioSubscribers = new Set<FolioSubscriber>();

  constructor(
    private readonly registry: RecentsRegistry,
    private readonly host: HostAdapter,
    private readonly now: () => number = () => performance.now(),
  ) {}

  private async queued<T>(name: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.tail;
    let release!: () => void;
    this.tail = new Promise<void>((resolve) => { release = resolve; });
    const asked = this.now();
    await previous.catch(() => {});
    const started = this.now();
    try { return await operation(); }
    finally {
      release();
      // A stalled queue otherwise leaves no trace of which operation held it.
      const waited = started - asked, ran = this.now() - started;
      if (waited > SLOW_OPERATION_MS || ran > SLOW_OPERATION_MS) console.warn(`Recents queue: ${name} waited ${Math.round(waited)} ms and ran ${Math.round(ran)} ms.`);
    }
  }

  private async snapshotNow(): Promise<RecentsSnapshot> {
    const files = await this.registry.files();
    if (this.sequence >= Number.MAX_SAFE_INTEGER) throw new Error("The Recents snapshot sequence is exhausted.");
    return { sequence: ++this.sequence, files };
  }

  private publish(snapshot: RecentsSnapshot): void {
    for (const subscriber of [...this.subscribers]) {
      try { subscriber(snapshot); } catch { /* a dead view must not fail the mutation */ }
    }
  }

  private async publishFolio(sequence: number): Promise<void> {
    this.cached = undefined;
    if (!this.folioSubscribers.size) return;
    const snapshot = await this.folioSnapshotAt(sequence);
    for (const subscriber of [...this.folioSubscribers]) {
      try { subscriber(snapshot); } catch { /* a dead view must not fail the mutation */ }
    }
  }

  private async folioSnapshotAt(sequence: number, options: ListFolioOptions = {}, signal?: AbortSignal): Promise<FolioSnapshot> {
    const [files, retention] = await Promise.all([
      this.registry.listFolio({ ...options, view: options.view ?? "all" }, signal),
      this.registry.getRetention(),
    ]);
    const snapshot = { sequence, files, retention, filters: await this.registry.getFilters() };
    if (Object.keys(options).every(key => key === "view") && (!options.view || options.view === "all")) {
      this.cached = snapshot;
    }
    return snapshot;
  }

  private async synchronize(snapshot: RecentsSnapshot, target?: HostTarget): Promise<SyncRecentsResult> {
    const entries = snapshot.files.map(({ path, createdAt }) => ({ path, createdAt }));
    try {
      const hostSynchronized = await synchronizeHost(this.host, entries, target);
      return { entries, hostSynchronized, hostSyncStatus: hostSynchronized ? "succeeded" : "unsupported", hostSequence: snapshot.sequence };
    } catch (cause) {
      const code = cause && typeof cause === "object" && typeof (cause as { code?: unknown }).code === "string"
        ? (cause as { code: string }).code : "host_sync_failed";
      return { entries, hostSynchronized: false, hostSyncStatus: "failed", hostSequence: snapshot.sequence, hostIssue: { code, message: diagnosticText(cause instanceof Error ? cause.message : String(cause)), details: errorDetails(cause) } };
    }
  }

  snapshot(): Promise<RecentsSnapshot> {
    return this.queued("snapshot", () => this.snapshotNow());
  }

  /**
   * A list request's snapshot. Identical requests under way at the same time share one computation, a
   * running one included: every change made through this queue finished before it started. A caller
   * whose signal aborts is rejected; once every caller has gone, the shared work walks nothing if it
   * hasn't started, and stops between documents if it has. With `expire`, expired archive entries are
   * removed first, in the same operation.
   */
  folioSnapshot(options: ListFolioOptions = {}, { signal, expire = false }: { signal?: AbortSignal; expire?: boolean } = {}): Promise<FolioSnapshot> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    const key = listKey(options, expire);
    let work = this.lists.get(key);
    if (!work) {
      const stop = new AbortController();
      const promise = this.queued("folioSnapshot", async () => {
        stop.signal.throwIfAborted();
        // As on every Folio read, a failed expiry only leaves the documents for the next.
        if (expire) await this.expireNow().catch(() => {});
        if (this.sequence >= Number.MAX_SAFE_INTEGER) throw new Error("The Folio snapshot sequence is exhausted.");
        const previous = this.cached;
        const snapshot = await this.folioSnapshotAt(++this.sequence, options, stop.signal);
        if (this.cached === snapshot) this.publishIfChanged(previous, snapshot);
        return snapshot;
      }).finally(() => { if (this.lists.get(key)?.stop === stop) this.lists.delete(key); });
      work = { promise, callers: 0, stop };
      this.lists.set(key, work);
    }
    work.callers++;
    if (!signal) return work.promise;
    const shared = work;
    return new Promise<FolioSnapshot>((resolve, reject) => {
      const leave = () => {
        reject(signal.reason);
        if (--shared.callers > 0) return;
        shared.stop.abort(signal.reason);
        if (this.lists.get(key) === shared) this.lists.delete(key);
      };
      signal.addEventListener("abort", leave, { once: true });
      shared.promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", leave));
    });
  }

  /**
   * A Folio page's ask reads the files afresh, so opening, reloading or returning to the Folio shows a
   * file lost a moment ago. Asks that arrive while one waits in the queue share it; each gets a
   * computation that started after it arrived.
   */
  pageFolioSnapshot(): Promise<FolioSnapshot> {
    return this.waitingPageSnapshot ??= this.queued("pageFolioSnapshot", async () => {
      this.waitingPageSnapshot = undefined;
      const previous = this.cached;
      const snapshot = await this.folioSnapshotAt(++this.sequence);
      this.publishIfChanged(previous, snapshot);
      return snapshot;
    });
  }

  private publishIfChanged(previous: FolioSnapshot | undefined, snapshot: FolioSnapshot): void {
    if (!previous || sameFolio(previous, snapshot)) return;
    for (const subscriber of [...this.folioSubscribers]) {
      try { subscriber(snapshot); } catch { /* A dead subscriber cannot stop reconciliation. */ }
    }
  }

  /**
   * Publish fresh attention, activity and agent state after a change that may show in the Folio. Only a Folio that
   * changed is published: an agent update that shows nowhere in it, as Paseo sends while its agents work, reaches no
   * page and makes no Paseo plugin list the Folio again.
   */
  refresh(options: ListFolioOptions = {}): Promise<FolioSnapshot> {
    return this.queued("refresh", async () => {
      if (this.sequence >= Number.MAX_SAFE_INTEGER) throw new Error("The Folio snapshot sequence is exhausted.");
      const previous = this.cached;
      const snapshot = await this.folioSnapshotAt(++this.sequence, options);
      if (!Object.keys(options).length && previous && sameFolio(previous, snapshot)) return snapshot;
      for (const subscriber of [...this.folioSubscribers]) {
        try { subscriber(snapshot); } catch { /* a dead view must not fail refresh */ }
      }
      return snapshot;
    });
  }

  files(): Promise<RecentFile[]> {
    return this.queued("files", () => this.registry.files());
  }

  changeFilter(action: "save" | "set-active" | "delete", text: string, active?: boolean): Promise<FolioSnapshot> {
    return this.queued("changeFilter", async () => {
      if (this.sequence >= Number.MAX_SAFE_INTEGER) throw new Error("The Folio snapshot sequence is exhausted.");
      await this.registry.changeFilter(action, text, active);
      const snapshot = await this.folioSnapshotAt(++this.sequence);
      for (const subscriber of [...this.folioSubscribers]) {
        try { subscriber(snapshot); } catch { /* A closed view must not fail a saved filter. */ }
      }
      return snapshot;
    });
  }

  paths(): Promise<string[]> {
    return this.queued("paths", () => this.registry.paths());
  }

  private async mutateAndSync<T extends object>(name: string, operation: () => Promise<T>, target?: HostTarget): Promise<T & SyncRecentsResult> {
    const pending = await this.queued(name, async () => {
      const result = await operation();
      const snapshot = await this.snapshotNow();
      this.publish(snapshot);
      await this.publishFolio(snapshot.sequence);
      // Enqueue before releasing the storage queue to retain snapshot order.
      const sync = this.enqueueHost(snapshot, target);
      return { result, sync };
    });
    return { ...pending.result, ...await pending.sync };
  }

  private enqueueHost(snapshot: RecentsSnapshot, target?: HostTarget): Promise<SyncRecentsResult> {
    const sync = this.hostTail.catch(() => {}).then(() => this.synchronize(snapshot, target));
    this.hostTail = sync;
    return sync;
  }

  /** Retry only host synchronization, using the current registry snapshot. */
  async retryHostSync(target?: HostTarget): Promise<SyncRecentsResult> {
    const pending = await this.queued("retryHostSync", async () => ({ sync: this.enqueueHost(await this.snapshotNow(), target) }));
    return pending.sync;
  }

  record(path: string, target?: HostTarget): Promise<RecordRecentResult> {
    return this.mutateAndSync("record", async () => ({ entry: await this.registry.add(path) }), target);
  }

  recordDocument(documentId: string, target?: HostTarget): Promise<RecordRecentResult> {
    return this.mutateAndSync("recordDocument", async () => ({ entry: await this.registry.recordDocument(documentId) }), target);
  }

  recordMany(paths: string[], target?: HostTarget): Promise<RecordRecentsResult> {
    return this.mutateAndSync("recordMany", async () => ({ added: await this.registry.addMany(paths) }), target);
  }

  remove(path: string, target?: HostTarget): Promise<SyncRecentsResult> {
    return this.mutateAndSync("remove", async () => { await this.registry.remove(path); return {}; }, target);
  }

  archive(paths: DocumentReference[], target?: HostTarget): Promise<FolioMutationResult & SyncRecentsResult> {
    return this.mutateAndSync("archive", () => this.registry.archive(paths), target);
  }

  restore(paths: DocumentReference[], target?: HostTarget): Promise<FolioMutationResult & SyncRecentsResult> {
    return this.mutateAndSync("restore", () => this.registry.restore(paths), target);
  }

  setPinned(paths: DocumentReference[], pinned: boolean): Promise<FolioMutationResult> {
    return this.queued("setPinned", async () => {
      const result = await this.registry.setPinned(paths, pinned);
      const snapshot = await this.snapshotNow();
      this.publish(snapshot);
      await this.publishFolio(snapshot.sequence);
      return result;
    });
  }

  clearUnpinned(target?: HostTarget): Promise<FolioMutationResult & SyncRecentsResult> {
    return this.mutateAndSync("clearUnpinned", () => this.registry.clearUnpinned(), target);
  }

  delete(paths: DocumentReference[], target?: HostTarget, onlyWithoutConversation = false): Promise<FolioMutationResult & SyncRecentsResult> {
    return this.mutateAndSync("delete", () => this.registry.delete(paths, onlyWithoutConversation), target);
  }

  deleteConversation(paths: DocumentReference[]): Promise<void> {
    return this.queued("deleteConversation", async () => {
      await this.registry.deleteConversation(paths);
      const snapshot = await this.snapshotNow();
      this.publish(snapshot);
      await this.publishFolio(snapshot.sequence);
    });
  }

  getRetention(): Promise<FolioRetention> {
    return this.queued("getRetention", () => this.registry.getRetention());
  }

  setRetention(retention: FolioRetention, target?: HostTarget): Promise<FolioMutationResult & SyncRecentsResult> {
    return this.mutateAndSync("setRetention", () => this.registry.setRetention(retention), target);
  }

  /** Remove expired archive entries. Host launchers are not synchronized. */
  expire(): Promise<FolioMutationResult & Omit<SyncRecentsResult, "entries">> {
    return this.queued("expire", async () => ({ ...await this.expireNow(), hostSynchronized: false, hostSyncStatus: "skipped" as const }));
  }

  /** Walks the documents only to publish a removal; with nothing removed, it reads no file. */
  private async expireNow(): Promise<FolioMutationResult> {
    if ((await this.registry.getRetention()).mode === "forever") return { deleted: [] };
    const result = await this.registry.expire();
    if (result.deleted.length) {
      const snapshot = await this.snapshotNow();
      this.publish(snapshot);
      await this.publishFolio(snapshot.sequence);
    }
    return result;
  }

  subscribe(subscriber: RecentsSubscriber): () => void {
    this.subscribers.add(subscriber);
    return () => { this.subscribers.delete(subscriber); };
  }

  subscribeFolio(subscriber: FolioSubscriber): () => void {
    this.folioSubscribers.add(subscriber);
    return () => { this.folioSubscribers.delete(subscriber); };
  }
}

/** Compatibility helpers for callers that operate without the daemon service. */
export function recordRecent(
  registry: RecentsRegistry,
  host: HostAdapter,
  path: string,
  target?: HostTarget,
): Promise<RecordRecentResult> {
  return new RecentsService(registry, host).record(path, target);
}

export function recordRecents(
  registry: RecentsRegistry,
  host: HostAdapter,
  paths: string[],
  target?: HostTarget,
): Promise<RecordRecentsResult> {
  return new RecentsService(registry, host).recordMany(paths, target);
}

export function removeRecent(
  registry: RecentsRegistry,
  host: HostAdapter,
  path: string,
  target?: HostTarget,
): Promise<SyncRecentsResult> {
  return new RecentsService(registry, host).remove(path, target);
}
