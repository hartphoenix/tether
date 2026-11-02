import { ChatController } from "./controller";
import { draftVersion, retiredDraft, formatDrafts, type ChatState, type Draft, type Operation, type ViewSend } from "./model";

export type Snapshot = ViewSend;
/** View state is authoritative for Send; the serial worker only backs it up. */
export class LocalChatController extends ChatController {
  private dispatches = new Map<string, Snapshot>();
  private dirty = new Map<string, Draft>();
  private delivered = new Set<string>();
  private receipts = new Map<string, { messageId: string; drafts: Draft[] }>();
  readonly snapshots = new Map<string, Snapshot>();
  private working: Promise<void> | null = null;
  private retryAt = 0;
  error = "Loading annotations…";
  constructor(private service: (operation: Operation) => Promise<ChatState>, private update: () => void) { super(service, update); }
  unsaved(d: Draft) { return this.dirty.has(d.id); }
  owned(d: Draft) { return [...this.snapshots.values()].some(s => !s.released && s.drafts.some(x => draftVersion(x) === draftVersion(d))); }
  stage(draft: Draft) {
    if (this.delivered.has(draftVersion(draft))) return;
    const old = this.state.drafts.find(d => d.id === draft.id);
    if (old && draftVersion(old) === draftVersion({ ...draft, revision: old.revision })) return;
    draft = { ...draft, revision: Math.max(old?.revision ?? 0, draft.revision ?? 0) + 1 };
    this.state.drafts = old ? this.state.drafts.map(d => d.id === draft.id ? draft : d) : [...this.state.drafts, draft];
    this.dirty.set(draft.id, draft); this.update();
  }
  override async save(draft: Draft) { this.stage(draft); void this.sync(); return this.state; }
  override async refresh() { await this.sync(true); return this.state; }
  override async remove(id: string) {
    await this.working;
    const state = await this.service({ kind: "remove", id });
    this.dirty.delete(id); this.state.drafts = this.state.drafts.filter(d => d.id !== id); this.merge(state); this.update(); return this.state;
  }
  snapshot(prose: string, attachments: unknown[]): Snapshot | undefined {
    const drafts = this.state.drafts.filter(d => !this.owned(d) && !this.state.submission?.draftIds.includes(d.id));
    if (!drafts.length) return;
    const snapshot: Snapshot = { id: crypto.randomUUID(), prose, text: [prose.trim(), formatDrafts(drafts)].filter(Boolean).join("\n\n"), attachments: [...attachments], drafts: structuredClone(drafts), draftIds: drafts.map(d => d.id), state: "prepared", messageId: null, wire: null };
    this.snapshots.set(snapshot.id, snapshot); this.update(); return snapshot;
  }
  dispatch(snapshot: Snapshot) { this.dispatches.set(snapshot.id, structuredClone(snapshot)); void this.sync(); }
  queue(snapshot: Snapshot) { snapshot.queued = true; this.dispatch(snapshot); }
  release(id: string) {
    const snapshot = this.snapshots.get(id);
    if (snapshot?.queued) { snapshot.queued = false; snapshot.released = true; this.dispatch(snapshot); }
    else this.snapshots.delete(id);
    this.update();
  }
  accept(snapshot: Snapshot, messageId: string) {
    snapshot.accepted = true;
    for (const d of snapshot.drafts) {
      this.delivered.add(draftVersion(d));
      if (this.dirty.get(d.id) && retiredDraft(this.dirty.get(d.id)!, [draftVersion(d)])) this.dirty.delete(d.id);
    }
    this.state.drafts = this.state.drafts.filter(d => !retiredDraft(d, this.delivered));
    this.receipts.set(snapshot.id, { messageId, drafts: snapshot.drafts });
    this.snapshots.delete(snapshot.id);
    for (const [id, held] of this.snapshots) if (held.released && held.drafts.every(d => retiredDraft(d, this.delivered))) this.snapshots.delete(id);
    this.update(); void this.sync();
  }
  private merge(remote: ChatState) {
    for (const version of remote.acceptedVersions ?? []) this.delivered.add(version);
    for (const [id, draft] of this.dirty) if (retiredDraft(draft, this.delivered)) this.dirty.delete(id);
    const drafts = new Map(remote.drafts.filter(d => !retiredDraft(d, this.delivered)).map(d => [d.id, d]));
    for (const [id, draft] of this.dirty) drafts.set(id, draft);
    for (const snapshot of remote.sends ?? []) if (!this.snapshots.has(snapshot.id) && !this.receipts.has(snapshot.id) && !snapshot.drafts.every(d => retiredDraft(d, this.delivered))) this.snapshots.set(snapshot.id, snapshot);
    this.state = { ...remote, drafts: [...drafts.values()] };
  }
  sync(force = false): Promise<void> {
    if (this.working) return this.working;
    if (!force && Date.now() < this.retryAt) return Promise.resolve();
    this.working = Promise.resolve().then(async () => {
      try {
        for (const [id, snapshot] of this.dispatches) { this.merge(await this.service({ kind: "observeDispatch", snapshot })); if (this.dispatches.get(id) === snapshot) this.dispatches.delete(id); }
        // Cleanup precedes saves: a late write cannot resurrect accepted versions.
        for (const [id, receipt] of this.receipts) { this.merge(await this.service({ kind: "recordAcceptance", ...receipt })); this.receipts.delete(id); }
        // Discover Go acceptance before retrying edits to its saved versions.
        this.merge(await this.service({ kind: "read" }));
        for (const [id, draft] of [...this.dirty]) {
          const remote = await this.service({ kind: "save", draft });
          if (this.dirty.get(id) === draft) this.dirty.delete(id);
          this.merge(remote);
        }
        this.error = "";
      } catch (error) { this.error = String(error); this.retryAt = Date.now() + 2_000; }
      finally { this.working = null; this.update(); }
    });
    return this.working;
  }
}
