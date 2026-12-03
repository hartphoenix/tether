import { resolveAnchor, type AnnotationAnchor } from "../core/annotation-ledger";
import { bodyRevision } from "../core/index";
import { markdownProjection, markdownProjectionDetails } from "../server/quote-anchor";
import { locateVisualBlock } from "../core/visual-anchor";
import { isHumanId } from "../shared/agent-identity";
import { follow, trace, unifiedBlocks } from "./line-diff";
import { PrivateStore, PrivateStoreConflictError, PrivateStoreDocumentNotFoundError, REVIEW_CURSOR_LIFETIME_MS, type DocumentReference } from "../storage/private-store";
export type AgentPageOptions = {
    limit?: number;
    maxBytes?: number;
    continuation?: string;
    beforeSequence?: number;
};
/** A continued read: the snapshot it was taken at, and how far earlier pages reached. */
type PageState = {
    kind: string;
    revision: string;
    snapshot: number;
    after: number;
    shown: number;
    identity: string;
};
type Message = { id: string; seq: number; actor: string; body: string; edit?: { id: string; seq: number; actor: string } };
/** A message in a review is cut here; `thread` returns it whole. */
const MESSAGE_BYTES = 4096;
/** A quoted passage is cut here. */
const QUOTE_BYTES = 240;
/** A repeat of an agent's reply or note this soon after it, with the same text, is not applied again. */
export const REPEAT_WINDOW_MS = 10 * 60 * 1000;
/**
 * How far the agent has handled a thread: each of its replies as far as it had been shown the
 * thread when it replied (a reply recorded before that bound existed, up to itself), and what it
 * acknowledged of the thread after reading it whole. Parameters: document, actor, snapshot,
 * then document, actor; `thread` is a column or a parameter placed in both.
 */
const handled = (thread: string) => `MAX(
  COALESCE((SELECT MAX(COALESCE(r.through_seq, r.seq)) FROM annotation_events r WHERE r.document_id=? AND r.actor=? AND r.type='reply' AND r.seq<=? AND r.thread_id=${thread}), 0),
  COALESCE((SELECT v.acknowledged_seq FROM thread_views v WHERE v.document_id=? AND v.consumer=? AND v.thread_id=${thread}), 0))`;
/** What a review carries when the version the agent last acknowledged wasn't kept. */
export const CHANGES_MISSING = "The document changed, but the version you last acknowledged wasn't kept, so the changed lines can't be shown. Read the file.";
/** Context around a change, in lines with text: the blank lines between them come along. */
const CONTEXT_LINES = 1;
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
function fail(message: string, code = "invalid_request", status = 400): never { throw Object.assign(new Error(message), { code, status }); }
/** An agent's refusal for a thread the document doesn't have, naming the read that lists them. */
export const noSuchThread: () => never = () => fail("This document has no such thread. `review` with `all` lists its threads.", "thread_not_found", 404);
function bound(value: number | undefined, fallback: number, min: number, max: number): number {
    const number = value ?? fallback;
    if (!Number.isSafeInteger(number) || number < min || number > max)
        fail(`Expected an integer from ${min} to ${max}.`);
    return number;
}
function budget(options: { maxBytes?: number }): number { return bound(options.maxBytes, 16384, 2048, 65536); }
/** Prefix by UTF-16 offset without splitting surrogate pairs. */
function fitText(text: string, maxBytes: number): string {
    let lo = 0, hi = text.length;
    while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        if (bytes(text.slice(0, mid)) <= maxBytes)
            lo = mid;
        else
            hi = mid - 1;
    }
    if (lo > 0 && /[\uD800-\uDBFF]/.test(text[lo - 1]!))
        lo--;
    return text.slice(0, lo);
}
/** An item cut to fit a budget: its longest strings are shortened, and it says `truncated`. */
export function fitItem(item: Record<string, any>, maxBytes: number): Record<string, any> {
    if (bytes(item) <= maxBytes) return item;
    const result = structuredClone(item);
    const strings: Array<{ parent: Record<string, any>; key: string }> = [];
    const visit = (value: Record<string, any>) => {
        for (const [key, child] of Object.entries(value)) {
            if (typeof child === "string" && ["body", "quote"].includes(key)) strings.push({ parent: value, key });
            else if (child && typeof child === "object") visit(child);
        }
    };
    visit(result);
    result.truncated = true;
    for (const { parent, key } of strings.sort((a, b) => b.parent[b.key].length - a.parent[a.key].length)) {
        const excess = bytes(result) - maxBytes + 100;
        if (excess <= 0) break;
        parent[key] = fitText(parent[key], Math.max(2, bytes(parent[key]) - excess));
    }
    if (bytes(result) > maxBytes) fail("The response budget is too small for this item.");
    return result;
}

/** A passage as an agent reads it: its quoted text, and whether it can still be found. */
function passage(anchor: AnnotationAnchor, body: string | null) {
    const cut = fitText(anchor.exact, QUOTE_BYTES), quote = cut.length < anchor.exact.length ? `${cut}…` : cut;
    let located = false;
    if (body !== null) {
        const revision = bodyRevision(body);
        if (anchor.visual) {
            const details = markdownProjectionDetails(body);
            located = !!locateVisualBlock(anchor, details.projection, details.blocks, revision);
        } else located = resolveAnchor(anchor, markdownProjection(body), revision).status === "resolved";
    }
    return { quote, ...(located ? {} : { orphaned: true }), ...(anchor.visual ? { visual: anchor.visual.kind } : {}) };
}
/** Agent results carry only news: a name for each author, "you" for the human, and a field only when it says something. */
export class AgentReads {
    constructor(readonly store: PrivateStore) { }
    private document(path: DocumentReference) { const doc = this.store.document(path); if (!doc)
        throw new PrivateStoreDocumentNotFoundError(); return doc; }
    private latest(documentId: string): number { return (this.store.db.query("SELECT COALESCE(MAX(seq),0) AS seq FROM annotation_events WHERE document_id=?").get(documentId) as {
        seq: number;
    }).seq; }
    private state(path: DocumentReference, body: string | null, kind: string, identity: string, options: AgentPageOptions, after: number): PageState {
        const doc = this.document(path), revision = body === null ? "unavailable" : bodyRevision(body);
        if (!options.continuation)
            return { kind, identity, revision, snapshot: this.latest(doc.id), after, shown: 0 };
        const row = this.store.db.query("SELECT payload_json,created_at FROM agent_continuations WHERE cursor=? AND document_id=?").get(options.continuation, doc.id) as {
            payload_json: string;
            created_at: number;
        } | null;
        if (!row || row.created_at < Date.now() - REVIEW_CURSOR_LIFETIME_MS)
            throw new PrivateStoreConflictError("The continuation has expired. Call this again without it.");
        const state = JSON.parse(row.payload_json) as PageState;
        if (state.kind !== kind || state.identity !== identity || state.revision !== revision)
            throw new PrivateStoreConflictError("The document changed since this continuation, or it belongs to another call. Call this again without it.");
        return state;
    }
    private continuation(path: DocumentReference, state: PageState): string {
        const cursor = `p-${crypto.randomUUID()}`;
        this.store.db.query("DELETE FROM agent_continuations WHERE created_at < ?").run(Date.now() - REVIEW_CURSOR_LIFETIME_MS);
        this.store.db.query("INSERT INTO agent_continuations VALUES(?,?,?,?)").run(cursor, this.document(path).id, JSON.stringify(state), Date.now());
        return cursor;
    }
    /** A thread's live messages at a snapshot, each with its current text and the edit that set it. */
    private messages(documentId: string, threadId: string, snapshot: number): Message[] {
        const rows = this.store.db.query(`SELECT m.id,m.seq,m.actor,m.body,
      (SELECT e.id FROM annotation_events e WHERE e.document_id=m.document_id AND e.target_id=m.id AND e.type='edit' AND e.seq<=? ORDER BY e.seq DESC LIMIT 1) AS editId
      FROM annotation_events m WHERE m.document_id=? AND (m.id=? OR m.thread_id=?) AND m.type IN ('note','reply') AND m.seq<=?
      AND NOT EXISTS(SELECT 1 FROM annotation_events d WHERE d.document_id=m.document_id AND d.target_id=m.id AND d.type='delete' AND d.seq<=?) ORDER BY m.seq`)
            .all(snapshot, documentId, threadId, threadId, snapshot, snapshot) as Array<{ id: string; seq: number; actor: string; body: string; editId: string | null }>;
        return rows.map(({ editId, ...row }) => {
            if (!editId) return row;
            const edit = this.store.db.query("SELECT id,seq,actor,body FROM annotation_events WHERE document_id=? AND id=?").get(documentId, editId) as { id: string; seq: number; actor: string; body: string };
            return { ...row, body: edit.body, edit: { id: edit.id, seq: edit.seq, actor: edit.actor } };
        });
    }
    /** An author as an agent reads it: the human is "you"; an agent, its name. */
    private author(actor: string): string {
        return isHumanId(actor) ? "you" : this.store.identities.find(actor)?.name ?? actor;
    }
    /** A message as an agent reads it. A long one is cut, unless whole; `thread` returns it whole. */
    private message(message: Message, whole = false) {
        const body = whole ? message.body : fitText(message.body, MESSAGE_BYTES);
        return { author: this.author(message.actor), body, ...(message.edit ? { edited: true } : {}), ...(body.length < message.body.length ? { truncated: true } : {}) };
    }
    /**
     * The review: the lines others changed since the agent's acknowledged body, as `changes`, and
     * each thread with events the agent has not handled, in the order those events began; with
     * `all`, every thread. A resolved or deleted thread is one line. An open thread carries its
     * passage once and its new messages, after the one message they follow. `whole` is the review
     * a Go carries: every thread and every message uncut, on one page. `changes` comes on the first
     * page, outside its budget.
     *
     * Returns the review and what it showed: the events through `through` and the body `revision`.
     * The caller records that as shown (`shownReview` does at once; a Go does once it arrives).
     */
    review(path: DocumentReference, body: string, options: AgentPageOptions & { actor: string; all?: boolean; whole?: boolean }) {
        const whole = options.whole === true, all = options.all === true, actor = options.actor;
        const maxBytes = whole ? Infinity : budget(options), limit = whole ? Infinity : bound(options.limit, 50, 1, 200);
        const doc = this.document(path), acknowledgement = this.store.acknowledgement(path, actor) as {
            throughSeq: number;
            bodyRevision: string;
        } | null;
        const state = this.state(path, body, "review", JSON.stringify([actor, all]), options, acknowledgement?.throughSeq ?? 0);
        const changes = options.continuation || !acknowledgement ? undefined : this.changes(doc.id, acknowledgement.bodyRevision, body, actor);
        const starts = (all
            ? this.store.db.query("SELECT id AS thread, seq FROM annotation_events WHERE document_id=? AND type='note' AND seq<=? ORDER BY seq").all(doc.id, state.snapshot)
            : this.store.db.query(`SELECT thread, MIN(seq) AS seq FROM (SELECT CASE WHEN e.type='note' THEN e.id ELSE e.thread_id END AS thread, e.seq
      FROM annotation_events e WHERE e.document_id=? AND e.seq>? AND e.seq<=? AND e.type!='ack' AND e.actor!=?) n
      WHERE n.seq > ${handled("n.thread")} GROUP BY thread ORDER BY seq`).all(doc.id, state.after, state.snapshot, actor, doc.id, actor, state.snapshot, doc.id, actor)) as Array<{ thread: string; seq: number }>;
        const threads: unknown[] = [];
        let available = maxBytes - 300, index = state.shown;
        for (; index < starts.length && threads.length < limit; index++) {
            let item: Record<string, unknown> = this.reviewThread(doc.id, starts[index]!.thread, state, actor, body, whole);
            if (bytes(item) + 1 > available) {
                if (threads.length) break;
                item = fitItem(item, available - 1);
            }
            threads.push(item);
            available -= bytes(item) + 1;
        }
        // What was shown covers only events that began before the first thread left for a later page.
        const through = index < starts.length && !all ? starts[index]!.seq - 1 : state.snapshot;
        // A version an agent was shown stays a usable base for its next changes.
        this.store.bodyRevisions.publish(doc.id, state.revision);
        const continuation = index < starts.length ? this.continuation(path, { ...state, shown: index }) : null;
        return { result: { ...(changes ? { changes } : {}), threads, ...(continuation ? { continuation } : {}) }, through, revision: state.revision };
    }
    /** The review, recorded as shown to the agent. */
    shownReview(path: DocumentReference, body: string, options: Parameters<AgentReads["review"]>[2]) {
        const { result, through, revision } = this.review(path, body, options);
        this.store.observe(path, options.actor, through, revision);
        return result;
    }
    /**
     * A reply's news: the thread's messages from others that its author hadn't been shown when it
     * replied, up to the reply, as recorded with the reply. They stay new until a later reply or
     * acknowledgement.
     */
    unseen(path: DocumentReference, replyId: string) {
        const doc = this.document(path);
        const reply = this.store.db.query("SELECT thread_id AS threadId, actor, seq, through_seq AS shown FROM annotation_events WHERE document_id=? AND id=? AND type='reply'")
            .get(doc.id, replyId) as { threadId: string; actor: string; seq: number; shown: number | null } | null;
        if (reply?.shown == null) return [];
        const { actor, shown } = reply;
        const isNew = (message: Message) => message.actor !== actor && (message.seq > shown || !!message.edit && message.edit.seq > shown && message.edit.actor !== actor);
        return this.messages(doc.id, reply.threadId, reply.seq - 1).filter(isNew).map(message => this.message(message, true));
    }
    /** Whether `actor` replied in `threadId` with this text since `since`: a repeat of it isn't applied. */
    repeatedReply(path: DocumentReference, actor: string, threadId: string, text: string, since: number): boolean {
        return !!this.store.db.query("SELECT 1 FROM annotation_events WHERE document_id=? AND actor=? AND type='reply' AND thread_id=? AND body=? AND created_at>=?")
            .get(this.document(path).id, actor, threadId, text, new Date(since).toISOString());
    }
    /** The thread `actor` started on the same passage with this text since `since`, if any: a repeat of it isn't applied. */
    repeatedNote(path: DocumentReference, actor: string, anchor: AnnotationAnchor, text: string, body: string, since: number): string | undefined {
        const rows = this.store.db.query("SELECT id, anchor_json FROM annotation_events WHERE document_id=? AND actor=? AND type='note' AND body=? AND created_at>=?")
            .all(this.document(path).id, actor, text, new Date(since).toISOString()) as Array<{ id: string; anchor_json: string }>;
        const projection = markdownProjection(body), revision = bodyRevision(body);
        return rows.find(row => {
            const earlier = JSON.parse(row.anchor_json) as AnnotationAnchor;
            if (earlier.exact !== anchor.exact || earlier.visual) return false;
            const resolved = resolveAnchor(earlier, projection, revision);
            return resolved.status === "resolved" && resolved.projectionStart === anchor.projectionStart;
        })?.id;
    }
    /**
     * The lines that anyone other than `own` changed between the agent's acknowledged body and
     * `body`, as unified-diff hunks; undefined when none did, and a sentence when that version
     * wasn't kept. Each stored version names who wrote it. A reader save's respelling is left out;
     * a change found on disk counts as the agent's own only when its turn alone was running then.
     */
    private changes(documentId: string, from: string, body: string, own?: string): string | undefined {
        if (from === bodyRevision(body)) return undefined;
        const blocks = this.blocks(documentId, from, body, own);
        return blocks === null ? CHANGES_MISSING : blocks.join("") || undefined;
    }
    /** Unified-diff hunks from `from` to `body`, following the stored versions; null when `from` wasn't kept. */
    private blocks(documentId: string, from: string, body: string, own?: string): string[] | null {
        const versions = this.store.bodyRevisions.since(documentId, from);
        if (!versions) return null;
        let lines = versions[0]!.body.split("\n"), result = trace(lines);
        for (const version of versions.slice(1)) {
            const next = version.body.split("\n");
            if (own !== undefined && version.author === own) result = follow(lines, next, result, "own");
            else if (version.baseline !== null) {
                const baseline = version.baseline.split("\n");
                result = follow(baseline, next, follow(lines, baseline, result, "respelling"), "other");
            } else result = follow(lines, next, result, "other");
            lines = next;
        }
        // A body read after the last stored version shows as it is.
        const to = body.split("\n");
        if (lines.join("\n") !== body) result = follow(lines, to, result, "other");
        return unifiedBlocks(to, result, CONTEXT_LINES);
    }
    private reviewThread(documentId: string, threadId: string, state: PageState, actor: string, body: string, whole: boolean): Record<string, unknown> {
        const summary = this.summary(documentId, threadId, state.snapshot);
        if (!summary || summary.status !== "open") return { id: threadId, status: summary?.status ?? "deleted" };
        const messages = this.messages(documentId, threadId, state.snapshot);
        const reply = (this.store.db.query(`SELECT ${handled("?")} AS seq`).get(documentId, actor, state.snapshot, threadId, documentId, actor, threadId) as { seq: number }).seq;
        const after = Math.max(state.after, reply);
        const isNew = (message: Message) => message.seq > after && message.actor !== actor || !!message.edit && message.edit.seq > after && message.edit.actor !== actor;
        const first = messages.findIndex(isNew), from = first < 0 ? Math.max(0, messages.length - 1) : Math.max(0, first - 1);
        return { id: threadId, ...(summary.anchor ? passage(summary.anchor, body) : {}),
            ...(from ? { earlier: from } : {}), messages: messages.slice(from).map(message => this.message(message, whole)) };
    }
    /** A thread's status at a snapshot (open, resolved or deleted) and its current anchor; null when there is no such thread. */
    private summary(documentId: string, id: string, snapshot: number) {
        const result = this.store.db.query(`SELECT
      CASE WHEN EXISTS(SELECT 1 FROM annotation_events d WHERE d.document_id=c.document_id AND d.target_id=c.id AND d.type='delete' AND d.seq<=?1) THEN 'deleted'
        WHEN COALESCE((SELECT s.type FROM annotation_events s WHERE s.document_id=c.document_id AND s.thread_id=c.id AND s.type IN ('resolve','reopen') AND s.seq<=?1 ORDER BY s.seq DESC LIMIT 1),'reopen')='resolve' THEN 'resolved' ELSE 'open' END AS status,
      (SELECT a.anchor_json FROM annotation_events a WHERE a.document_id=c.document_id AND (a.id=c.id OR a.thread_id=c.id) AND a.type IN ('note','reanchor') AND a.seq<=?1 ORDER BY a.seq DESC LIMIT 1) AS anchor
      FROM annotation_events c WHERE c.document_id=?2 AND c.id=?3 AND c.type='note'`).get(snapshot, documentId, id) as { status: string; anchor: string | null } | null;
        return result && { status: result.status, anchor: result.anchor ? JSON.parse(result.anchor) as AnnotationAnchor : undefined };
    }
    /**
     * One thread with every message whole, paged by messages when they don't fit. What it returns
     * counts as shown to `actor`: a reply acknowledges that far, and so does `acknowledge`.
     */
    thread(path: DocumentReference, body: string | null, threadId: string, options: AgentPageOptions & { actor: string }) {
        const maxBytes = budget(options), limit = bound(options.limit, 50, 1, 200), doc = this.document(path);
        const before = bound(options.beforeSequence, Number.MAX_SAFE_INTEGER, 1, Number.MAX_SAFE_INTEGER);
        const state = this.state(path, body, "thread", JSON.stringify([threadId, before, options.actor]), options, 0);
        const summary = this.summary(doc.id, threadId, state.snapshot);
        if (!summary || summary.status === "deleted") noSuchThread();
        const thread = { id: threadId, ...(summary.anchor ? passage(summary.anchor, body) : {}), ...(summary.status === "resolved" ? { status: "resolved" } : {}) };
        const all = this.messages(doc.id, threadId, state.snapshot).filter(message => message.seq > state.after && message.seq < before);
        const messages: unknown[] = [];
        let available = maxBytes - bytes(thread) - 400, after = state.after;
        for (const source of all) {
            const message = this.message(source, true);
            if (messages.length >= limit || messages.length && bytes(message) + 1 > available) break;
            messages.push(message);
            available -= bytes(message) + 1;
            after = source.seq;
        }
        const more = messages.length < all.length;
        this.store.viewThread(path, options.actor, threadId, more ? after : state.snapshot);
        return { ...thread, messages, ...(more ? { continuation: this.continuation(path, { ...state, after }) } : {}) };
    }
}
