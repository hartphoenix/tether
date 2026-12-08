import type { Database } from "bun:sqlite";
import { ChatStateError, formatDrafts, parseChatRequest, type ChatState, type Submission, type LocalBatch } from "../../integrations/paseo/chat/model";

/** Only the Tether daemon opens these tables, alongside its private document store. */
export class ChatStore {
  private readonly instance = crypto.randomUUID();
  private readonly revisions = new Map<string, number>();
  private readonly listeners = new Map<string, Set<() => void>>();
  /** Told of every chat that changes: the Paseo plugin's event stream, so its composers learn without waiting on Tether. */
  private readonly watchers = new Set<(change: { host: string; agent: string; revision: string }) => void>();
  subscribe(watcher: (change: { host: string; agent: string; revision: string }) => void): () => void {
    this.watchers.add(watcher);
    return () => { this.watchers.delete(watcher); };
  }
  close(): void { for (const listeners of this.listeners.values()) for (const listener of [...listeners]) listener(); }
  private revision(scope: string) { return `${this.instance}:${this.revisions.get(scope) ?? 0}`; }
  async wait(value: unknown, signal: AbortSignal): Promise<ChatState> {
    const { host, agent, operation } = parseChatRequest(value);
    if (operation.kind !== "wait") throw new ChatStateError("Invalid wait operation.");
    const scope = JSON.stringify([host, agent]);
    if (this.revision(scope) === operation.after && !signal.aborted) {
      await new Promise<void>(resolve => {
        const finish = () => { clearTimeout(timer); listeners.delete(finish); if (!listeners.size) this.listeners.delete(scope); signal.removeEventListener("abort", finish); resolve(); };
        const listeners = this.listeners.get(scope) ?? new Set<() => void>();
        this.listeners.set(scope, listeners); listeners.add(finish);
        const timer = setTimeout(finish, 20_000);
        signal.addEventListener("abort", finish, { once: true });
      });
    }
    return { ...this.read(scope), revision: this.revision(scope) };
  }
  constructor(private db: Database) {}
  read(scope: string): ChatState {
    const rows = this.db.query("SELECT payload FROM chat_drafts WHERE scope=? ORDER BY ordinal").all(scope) as { payload: string }[];
    const row = this.db.query("SELECT payload FROM chat_submissions WHERE scope=?").get(scope) as { payload: string } | null;
    const batches = (this.db.query("SELECT payload FROM chat_local_batches WHERE scope=?").all(scope) as { payload: string }[]).map(r => JSON.parse(r.payload) as LocalBatch);
    const removed = (this.db.query("SELECT id FROM chat_removed_drafts WHERE scope=?").all(scope) as { id: string }[]).map(r => r.id);
    return { drafts: rows.map(r => JSON.parse(r.payload)), submission: row ? JSON.parse(row.payload) : null, ...(batches.length ? { batches } : {}), ...(removed.length ? { removed } : {}) };
  }
  operate(value: unknown): ChatState {
    const { host, agent, operation: op } = parseChatRequest(value);
    const scope = JSON.stringify([host, agent]);
    const result = this.db.transaction(() => {
      if (op.kind !== "read" && op.kind !== "wait" && op.kind !== "deleteChat" && this.db.query("SELECT scope FROM chat_deleted WHERE scope=?").get(scope)) throw new ChatStateError("This chat was permanently deleted.");
      const current = this.read(scope), pending = current.submission;
      const requirePending = (id: string): Submission => {
        if (!pending || pending.id !== id) throw new ChatStateError("Submission identity mismatch.");
        return pending;
      };
      switch (op.kind) {
        case "read": case "wait": return current;
        case "stageBatch": {
          this.db.query("INSERT INTO chat_local_batches VALUES (?,?,?) ON CONFLICT(scope,id) DO UPDATE SET payload=excluded.payload").run(scope, op.batch.id, JSON.stringify(op.batch));
          for (const draft of op.batch.drafts) {
            // Remove only the version actually included; another view may have edited it.
            this.db.query("DELETE FROM chat_drafts WHERE scope=? AND id=? AND payload=?").run(scope, draft.id, JSON.stringify(draft));
          }
          break;
        }
        case "finishBatch": {
          if (!current.batches?.some(b => b.id === op.id)) break; // Idempotent acceptance, including lost replies.
          this.db.query("DELETE FROM chat_local_batches WHERE scope=? AND id=?").run(scope, op.id);
          break;
        }
        case "save": case "remove": {
          const id = op.kind === "save" ? op.draft.id : op.id;
          if (op.kind === "save" && this.db.query("SELECT id FROM chat_accepted_drafts WHERE scope=? AND id=?").get(scope, id)) throw new ChatStateError("This annotation was delivered. Create a new annotation for further feedback.");
          if (pending?.draftIds.includes(id)) throw new ChatStateError("This annotation is awaiting delivery. Recover the batch before editing.");
          if (op.kind === "save") this.db.query("INSERT INTO chat_drafts(scope,id,payload) VALUES (?,?,?) ON CONFLICT(scope,id) DO UPDATE SET payload=excluded.payload").run(scope, id, JSON.stringify(op.draft));
          else {
            this.db.query("DELETE FROM chat_drafts WHERE scope=? AND id=?").run(scope, id);
            this.db.query("INSERT OR IGNORE INTO chat_removed_drafts VALUES (?,?)").run(scope, id);
          }
          break;
        }
        case "capture": {
          if (pending) {
            if (pending.id === op.id && pending.prose === op.prose && JSON.stringify(pending.attachments) === JSON.stringify(op.attachments)
              && pending.text === [op.prose.trim(), formatDrafts(current.drafts.filter(d => pending.draftIds.includes(d.id))), op.suffix].filter(Boolean).join("\n\n")) return current;
            throw new ChatStateError("An annotation batch is already awaiting delivery.");
          }
          if (!current.drafts.length) return current;
          const submission: Submission = { id: op.id, prose: op.prose, text: [op.prose.trim(), formatDrafts(current.drafts), op.suffix].filter(Boolean).join("\n\n"), attachments: op.attachments, draftIds: current.drafts.map(d => d.id), messageId: null, wire: null, state: "prepared" };
          this.db.query("INSERT INTO chat_submissions(scope,id,payload) VALUES (?,?,?)").run(scope, op.id, JSON.stringify(submission));
          break;
        }
        case "dispatch": {
          const p = requirePending(op.id);
          if (p.state !== "prepared") throw new ChatStateError("Delivery uncertain. Tether keeps checking whether the message arrived and won't resend until it knows.");
          if (p.text !== op.text) throw new ChatStateError("Queued annotation text changed; saved work retained.");
          p.state = "dispatching"; p.messageId = op.messageId; p.wire = JSON.stringify({ text: op.text, options: op.options });
          this.db.query("UPDATE chat_submissions SET payload=? WHERE scope=? AND id=?").run(JSON.stringify(p), scope, p.id);
          break;
        }
        case "accepted": {
          if (!pending) return current;
          const p = requirePending(op.id);
          if (p.state !== "dispatching" || p.messageId !== op.messageId) throw new ChatStateError("Acceptance identity mismatch.");
          for (const id of p.draftIds) {
            this.db.query("INSERT OR IGNORE INTO chat_accepted_drafts VALUES (?,?)").run(scope, id);
            this.db.query("DELETE FROM chat_drafts WHERE scope=? AND id=?").run(scope, id);
          }
          this.db.query("DELETE FROM chat_submissions WHERE scope=? AND id=?").run(scope, p.id);
          break;
        }
        case "cancelPrepared": {
          const p = requirePending(op.id);
          if (p.state !== "prepared") throw new ChatStateError("Delivery uncertain; saved work retained.");
          this.db.query("DELETE FROM chat_submissions WHERE scope=? AND id=?").run(scope, p.id);
          break;
        }
        case "deleteChat":
          this.db.query("INSERT OR IGNORE INTO chat_deleted(scope) VALUES (?)").run(scope);
          this.db.query("DELETE FROM chat_drafts WHERE scope=?").run(scope);
          this.db.query("DELETE FROM chat_submissions WHERE scope=?").run(scope);
          this.db.query("DELETE FROM chat_local_batches WHERE scope=?").run(scope);
      }
      return this.read(scope);
    })();
    // Every answer names its revision, so a composer told of a change over the plugin's stream can tell it has it.
    if (op.kind === "read" || op.kind === "wait") return { ...result, revision: this.revision(scope) };
    return { ...this.changed(scope), revision: this.revision(scope) };
  }
  /**
   * A Go's send was proven absent and requeued: its submission may be dispatched again. Server-only;
   * a composer send whose delivery is uncertain keeps refusing a retry.
   */
  requeued(host: string, agent: string, id: string): void {
    const scope = JSON.stringify([host, agent]), pending = this.read(scope).submission;
    if (pending?.id !== id || pending.state !== "dispatching") return;
    pending.state = "prepared"; pending.messageId = null; pending.wire = null;
    this.db.query("UPDATE chat_submissions SET payload=? WHERE scope=? AND id=?").run(JSON.stringify(pending), scope, id);
    this.changed(scope);
  }
  private changed(scope: string): ChatState {
    this.revisions.set(scope, (this.revisions.get(scope) ?? 0) + 1);
    for (const listener of [...this.listeners.get(scope) ?? []]) listener();
    const [host, agent] = JSON.parse(scope) as [string, string];
    for (const watcher of [...this.watchers]) watcher({ host, agent, revision: this.revision(scope) });
    return this.read(scope);
  }
}
