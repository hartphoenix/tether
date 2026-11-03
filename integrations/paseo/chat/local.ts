import { formatDrafts, type ChatState, type Draft, type LocalBatch, type Operation } from './model';

/** The live collection owns editing; RPC responses are recovery copies, never send gates. */
export class LocalChat {
  state: ChatState = { drafts: [], submission: null };
  readonly batches = new Map<string, LocalBatch>();
  private journal: Operation[] = [];
  private cleanup = new Map<string, Operation>();
  private hidden = new Map<string, string>();
  private dirty = new Set<string>();
  private syncing?: Promise<void>;
  private legacy = false;
  private finished = new Set<string>();
  constructor(private rpc: (op: Operation) => Promise<ChatState>, private changed: () => void) {}
  private enqueue(op: Operation) { this.journal.push(structuredClone(op)); this.changed(); void this.sync().catch(() => {}); }
  private merge(remote: ChatState) {
    const local = new Map(this.state.drafts.map(d => [d.id, d]));
    for (const id of remote.removed ?? []) if (!this.dirty.has(id)) local.delete(id);
    this.state.submission = remote.submission;
    for (const d of remote.drafts) {
      if (remote.submission?.draftIds.includes(d.id) || this.dirty.has(d.id) || this.hidden.get(d.id) === JSON.stringify(d) || remote.removed?.includes(d.id)) continue;
      local.set(d.id, d);
    }
    // A missing clean item was delivered through Go or removed in another view.
    for (const id of local.keys()) if (!this.dirty.has(id) && !remote.drafts.some(d => d.id === id)) local.delete(id);
    this.state.drafts = [...local.values()];
    for (const b of remote.batches ?? []) if (!this.batches.has(b.id) && !this.finished.has(b.id)) this.batches.set(b.id, b);
    this.changed();
  }
  sync(): Promise<void> {
    if (this.syncing) return this.syncing;
    this.syncing = (async () => {
      for (;;) {
        while (this.journal.length) {
          const op = this.journal[0];
          try {
            if (!(this.legacy && (op.kind === 'stageBatch' || op.kind === 'finishBatch'))) await this.rpc(op);
          } catch (error) {
            // Older daemons still save drafts; unsupported batch bookkeeping cannot poison that lane.
            if ((op.kind === 'stageBatch' || op.kind === 'finishBatch') && /invalid chat operation|unknown.*operation|unsupported/i.test(String(error))) this.legacy = true;
            else { console.warn('[Tether chat] Background save failed', error); throw error; }
          }
          this.journal.shift();
        }
        for (const [id, op] of this.cleanup) {
          try { if (!this.legacy) await this.rpc(op); this.cleanup.delete(id); }
          catch (error) { console.warn('[Tether chat] Acceptance cleanup deferred', error); }
        }
        // Keep edits made while a read is in flight authoritative.
        const clean = new Set(this.dirty);
        const versions = new Map(this.state.drafts.map(d => [d.id, JSON.stringify(d)]));
        let remote: ChatState;
        try { remote = await this.rpc({ kind: 'read' }); } catch (error) { throw new Error('Couldn’t load comments', { cause: error }); }
        for (const id of clean) if (!this.journal.some(op => op.kind === 'save' && op.draft.id === id || op.kind === 'remove' && op.id === id)
          && versions.get(id) === JSON.stringify(this.state.drafts.find(d => d.id === id))) this.dirty.delete(id);
        this.merge(remote);
        if (!this.journal.length) break;
      }
    })().finally(() => { this.syncing = undefined; });
    return this.syncing;
  }
  get pending(): boolean { return !!(this.journal.length || this.cleanup.size || this.state.submission?.messageId || [...this.batches.values()].some(batch => batch.messageId)); }
  refresh() { return this.sync(); }
  save(draft: Draft) {
    this.dirty.add(draft.id);
    const index = this.state.drafts.findIndex(d => d.id === draft.id);
    if (index < 0) this.state.drafts.push(draft); else this.state.drafts[index] = draft;
    this.changed(); this.enqueue({ kind: 'save', draft });
    return Promise.resolve(this.state);
  }
  remove(id: string) {
    this.dirty.add(id); this.state.drafts = this.state.drafts.filter(d => d.id !== id);
    this.changed(); this.enqueue({ kind: 'remove', id }); return Promise.resolve(this.state);
  }
  snapshot(prose: string, attachments: unknown[]): LocalBatch | undefined {
    if (!this.state.drafts.length) return;
    const drafts = structuredClone(this.state.drafts);
    return { id: crypto.randomUUID(), prose, text: [prose.trim(), formatDrafts(drafts)].filter(Boolean).join('\n\n'), attachments: structuredClone(attachments), drafts, draftIds: drafts.map(d => d.id), messageId: null, wire: null, state: 'prepared' };
  }
  stage(batch: LocalBatch) {
    this.batches.set(batch.id, batch);
    for (const d of batch.drafts) {
      this.hidden.set(d.id, JSON.stringify(d));
      this.state.drafts = this.state.drafts.filter(current => current.id !== d.id || JSON.stringify(current) !== JSON.stringify(d));
    }
    this.changed(); this.enqueue({ kind: 'stageBatch', batch });
  }
  dispatch(batch: LocalBatch, messageId: string, text: string, options: unknown) {
    batch.state = 'dispatching'; batch.messageId = messageId; batch.text = text; batch.wire = JSON.stringify({ text, options });
    this.stage(batch);
  }
  finish(batch: LocalBatch) {
    if (!this.batches.delete(batch.id)) return;
    this.finished.add(batch.id);
    this.cleanup.set(batch.id, { kind: 'finishBatch', id: batch.id });
    void this.sync().catch(() => {}); this.changed();
  }
  async reconcile(receipt: () => Promise<{ accepted: boolean; state: ChatState }>, client: { fetchAgentTimeline: (agent: string, options: Record<string, unknown>) => Promise<any> }, agent: string) {
    await this.sync();
    const candidates = [...this.batches.values()].filter(b => b.messageId).map(b => ({ id: b.id, messageId: b.messageId }));
    const proof = await receipt();
    const remaining = new Set(proof.state.batches?.map(b => b.id));
    for (const candidate of candidates) {
      const b = this.batches.get(candidate.id);
      if (b && b.messageId === candidate.messageId && !remaining.has(b.id)) this.finish(b);
    }
    // Receipt RPC can lag behind a newer save; the next serialized read merges state.
    for (const b of this.batches.values()) {
      if (!b.messageId) continue;
      let cursor: unknown;
      for (let page = 0; page < 20; page++) {
        const result = await client.fetchAgentTimeline(agent, { projection: 'canonical', limit: 100, ...(cursor ? { direction: 'before', cursor } : { direction: 'tail' }) });
        if (result.entries.some((e: any) => e.item.type === 'user_message' && e.item.clientMessageId === b.messageId)) { this.finish(b); break; }
        if (!result.hasOlder || !result.startCursor) break;
        cursor = result.startCursor;
      }
    }
  }
}
