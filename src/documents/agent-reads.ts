import { visualStatus } from "./visual-evidence";
import { resolveAnchor, type AnnotationAnchor } from "../core/annotation-ledger";
import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkGfm from 'remark-gfm';
import GithubSlugger from 'github-slugger';
import { prepareMarkdown } from '../core/markdown-codec';
import { bodyRevision, type ReviewEvent } from "../core/index";
import { markdownProjection, markdownProjectionDetails } from "../server/quote-anchor";
import { locateVisualBlock } from "../core/visual-anchor";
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
const MESSAGE_BYTES = 4096;
/**
 * How far the agent's replies in a thread acknowledge it: each reply as far as the agent had been
 * shown the thread when it replied, recorded with the reply; a reply recorded before that bound
 * existed, up to itself. Parameters: document, actor, snapshot.
 */
const replied = (thread: string) => `COALESCE((SELECT MAX(COALESCE(r.through_seq, r.seq)) FROM annotation_events r WHERE r.document_id=? AND r.actor=? AND r.type='reply' AND r.seq<=? AND r.thread_id=${thread}), 0)`;
/** What a review carries when the version the agent last acknowledged wasn't kept. */
export const CHANGES_MISSING = "The document changed, but the version you last acknowledged wasn't kept, so the changed lines can't be shown. Read the file.";
/** Context around a change, in lines with text: the blank lines between them come along. */
const CONTEXT_LINES = 1;
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
function fail(message: string): never { throw Object.assign(new Error(message), { code: message === "Annotation thread not found." ? "thread_not_found" : "invalid_request", status: message === "Annotation thread not found." ? 404 : 400 }); }
function bound(value: number | undefined, fallback: number, min: number, max: number): number {
    const number = value ?? fallback;
    if (!Number.isSafeInteger(number) || number < min || number > max)
        fail(`Expected an integer from ${min} to ${max}.`);
    return number;
}
function budget(options: {
    maxBytes?: number;
}): number { return bound(options.maxBytes, 16384, 2048, 65536); }
/** Prefix by UTF-16 offset without splitting surrogate pairs. Offsets are returned, never inferred by callers. */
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
/** Whole objects on MCP; only oversized string fields are cut, never JSON encoded fragments. */
export function wholeItem(item: Record<string, any>, maxBytes: number, offset = 0): Record<string, any> {
    const result = structuredClone(item);
    const original = typeof result.body === "string" ? result.body : undefined;
    if (offset > (original?.length ?? 0)) fail("Offset is beyond this item.");
    if (original !== undefined) result.body = original.slice(offset);
    if (bytes(result) <= maxBytes) return result;
    const strings: Array<{ parent: Record<string, any>; key: string }> = [];
    const visit = (value: Record<string, any>) => {
        for (const [key, child] of Object.entries(value)) {
            if (typeof child === "string" && ["body", "selectedText", "exact", "before", "after", "text"].includes(key)) strings.push({ parent: value, key });
            else if (child && typeof child === "object") visit(child);
        }
    };
    visit(result);
    result.truncated = true;
    result.offset = null;
    for (const { parent, key } of strings.sort((a, b) => b.parent[b.key].length - a.parent[a.key].length)) {
        const excess = bytes(result) - maxBytes + 100;
        if (excess <= 0) break;
        parent[key] = fitText(parent[key], Math.max(2, bytes(parent[key]) - excess));
    }
    if (original !== undefined) result.offset = offset + result.body.length < original.length ? offset + result.body.length : null;
    if (bytes(result) > maxBytes) fail("The response budget is too small for this item.");
    return result;
}

/** Saved text survives orphaning; current offsets are rendered-projection UTF-16 offsets. */
export function selection(anchor: AnnotationAnchor, body: string | null) {
    const text = fitText(anchor.exact, 240);
    const revision = body === null ? null : bodyRevision(body);
    let status = "unavailable", start: number | null = null, end: number | null = null;
    if (body !== null) {
        if (anchor.visual) {
            const details = markdownProjectionDetails(body);
            const block = locateVisualBlock(anchor, details.projection, details.blocks, revision!);
            status = block ? "located" : "orphaned";
            start = block?.start ?? null; end = block?.end ?? null;
        } else {
            const resolved = resolveAnchor(anchor, markdownProjection(body), revision!);
            status = resolved.status === "resolved" ? "located" : resolved.reason === "ambiguous" ? "ambiguous" : "orphaned";
            if (resolved.status === "resolved") { start = resolved.projectionStart; end = resolved.projectionEnd; }
        }
    }
    return { text, truncated: text.length < anchor.exact.length, status, projectionStart: start, projectionEnd: end,
        ...(status !== "located" ? { lastKnown: { projectionStart: anchor.projectionStart, projectionEnd: anchor.projectionEnd } } : {}) };
}
/** Agent DTOs deliberately omit the browser snapshot and historic aliases. All reads require an already authorized path/body. */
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
            throw new PrivateStoreConflictError("The continuation is invalid or expired; restart this read.");
        const state = JSON.parse(row.payload_json) as PageState;
        if (state.kind !== kind || state.identity !== identity || state.revision !== revision)
            throw new PrivateStoreConflictError("The continuation does not match this read or the document changed; restart this read.");
        return state;
    }
    private continuation(path: DocumentReference, state: PageState): string {
        const cursor = `p-${crypto.randomUUID()}`;
        this.store.db.query("DELETE FROM agent_continuations WHERE created_at < ?").run(Date.now() - REVIEW_CURSOR_LIFETIME_MS);
        this.store.db.query("INSERT INTO agent_continuations VALUES(?,?,?,?)").run(cursor, this.document(path).id, JSON.stringify(state), Date.now());
        return cursor;
    }
    private payload(documentId: string, id: string): string {
        const row = this.store.db.query("SELECT payload_json FROM annotation_events WHERE document_id=? AND id=?").get(documentId, id) as {
            payload_json: string;
        } | null;
        if (!row)
            fail("Annotation event not found.");
        return row.payload_json;
    }
    /** A thread's live messages at a snapshot, each with its current text and the edit that set it. */
    private messages(documentId: string, threadId: string, snapshot: number): Message[] {
        const rows = this.store.db.query(`SELECT m.id,m.seq,m.actor,m.body,
      (SELECT e.id FROM annotation_events e WHERE e.document_id=m.document_id AND e.target_id=m.id AND e.type='edit' AND e.seq<=? ORDER BY e.seq DESC LIMIT 1) AS editId
      FROM annotation_events m WHERE m.document_id=? AND (m.id=? OR m.thread_id=?) AND m.type IN ('comment','reply') AND m.seq<=?
      AND NOT EXISTS(SELECT 1 FROM annotation_events d WHERE d.document_id=m.document_id AND d.target_id=m.id AND d.type='delete' AND d.seq<=?) ORDER BY m.seq`)
            .all(snapshot, documentId, threadId, threadId, snapshot, snapshot) as Array<{ id: string; seq: number; actor: string; body: string; editId: string | null }>;
        return rows.map(({ editId, ...row }) => {
            if (!editId) return row;
            const edit = this.store.db.query("SELECT id,seq,actor,body FROM annotation_events WHERE document_id=? AND id=?").get(documentId, editId) as { id: string; seq: number; actor: string; body: string };
            return { ...row, body: edit.body, edit: { id: edit.id, seq: edit.seq, actor: edit.actor } };
        });
    }
    /** A message as an agent reads it. A long one is cut, unless whole; `read` mode event continues it from `offset`, in `event` when it was edited. */
    private message(message: Message, whole = false) {
        const body = whole ? message.body : fitText(message.body, MESSAGE_BYTES), cut = body.length < message.body.length;
        return { id: message.id, actor: message.actor, body,
            ...(message.edit ? { edited: true } : {}),
            ...(cut ? { truncated: true, offset: body.length, ...(message.edit ? { event: message.edit.id } : {}) } : {}) };
    }
    /**
     * The review: the lines others changed since the agent's acknowledged body, as `changes`, and
     * each thread with events the agent has not acknowledged, in the order those events began. A
     * resolved or deleted thread is one line. An open thread carries its passage once and its new
     * messages, after the one message they follow. A thread's events are acknowledged by the
     * agent's own replies in it (see `replied`). `whole` is the review a Go carries: every thread
     * and every message uncut, on one page. `changes` comes on the first page, outside its budget.
     *
     * Returns the review and what it showed: the events through `through` and the body `revision`.
     * The caller records that as shown (`pending` does at once; a Go does once it arrives).
     */
    review(path: DocumentReference, body: string, options: AgentPageOptions & {
        actor?: string;
        consumer?: string;
        whole?: boolean;
    } = {}) {
        const whole = options.whole === true;
        const maxBytes = whole ? Infinity : budget(options), limit = whole ? Infinity : bound(options.limit, 50, 1, 200), actor = options.actor ?? "assistant", consumer = options.consumer ?? actor;
        const doc = this.document(path), acknowledgement = this.store.acknowledgement(path, consumer) as {
            throughSeq: number;
            bodyRevision: string;
        } | null;
        const state = this.state(path, body, "review", JSON.stringify([actor, consumer]), options, acknowledgement?.throughSeq ?? 0);
        const changes = options.continuation || !acknowledgement ? undefined : this.changes(doc.id, acknowledgement.bodyRevision, body, actor);
        const starts = this.store.db.query(`SELECT thread, MIN(seq) AS seq FROM (SELECT CASE WHEN e.type='comment' THEN e.id ELSE e.thread_id END AS thread, e.seq
      FROM annotation_events e WHERE e.document_id=? AND e.seq>? AND e.seq<=? AND e.type!='ack' AND e.actor!=?) n
      WHERE n.seq > ${replied("n.thread")} GROUP BY thread ORDER BY seq`).all(doc.id, state.after, state.snapshot, actor, doc.id, actor, state.snapshot) as Array<{ thread: string; seq: number }>;
        const threads: unknown[] = [];
        let available = maxBytes - 300, index = state.shown;
        for (; index < starts.length && threads.length < limit; index++) {
            let item: Record<string, unknown> = this.reviewThread(doc.id, starts[index]!.thread, state, actor, body, whole);
            if (bytes(item) + 1 > available) {
                if (threads.length) break;
                item = wholeItem(item, available - 1);
            }
            threads.push(item);
            available -= bytes(item) + 1;
        }
        // What was shown covers only events that began before the first thread left for a later page.
        const through = index < starts.length ? starts[index]!.seq - 1 : state.snapshot;
        // A version an agent was shown stays a usable base for its next changes.
        this.store.bodyRevisions.publish(doc.id, state.revision);
        const continuation = index < starts.length ? this.continuation(path, { ...state, shown: index }) : null;
        return { result: { ...(changes ? { changes } : {}), threads, ...(continuation ? { continuation } : {}) }, through, revision: state.revision };
    }
    /** The review, recorded as shown to the agent. */
    pending(path: DocumentReference, body: string, options: Parameters<AgentReads["review"]>[2] = {}) {
        const { result, through, revision } = this.review(path, body, options);
        this.store.observe(path, options.consumer ?? options.actor ?? "assistant", through, revision);
        return result;
    }
    /**
     * A reply's news: the thread's messages from others that its author hadn't been shown when it
     * replied, up to the reply, as recorded with the reply. They stay new until a later reply or
     * acknowledgement. A repeated reply returns the same.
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
        const summary = this.summary(documentId, threadId, state.snapshot, body);
        if (!summary) return { id: threadId, status: "deleted" };
        const deleted = this.store.db.query("SELECT 1 FROM annotation_events WHERE document_id=? AND target_id=? AND type='delete' AND seq<=?").get(documentId, threadId, state.snapshot);
        if (deleted || summary.status === "resolved") return { id: threadId, status: deleted ? "deleted" : "resolved" };
        const messages = this.messages(documentId, threadId, state.snapshot);
        const reply = (this.store.db.query(`SELECT ${replied("?")} AS seq`).get(documentId, actor, state.snapshot, threadId) as { seq: number }).seq;
        const after = Math.max(state.after, reply);
        const isNew = (message: Message) => message.seq > after && message.actor !== actor || !!message.edit && message.edit.seq > after && message.edit.actor !== actor;
        const first = messages.findIndex(isNew), from = first < 0 ? Math.max(0, messages.length - 1) : Math.max(0, first - 1);
        return { id: threadId, status: "open", selection: summary.selection,
            ...(summary.anchorKind ? { anchorKind: summary.anchorKind, visualRevision: summary.visualRevision, verification: summary.verification, retrieval: "visual" } : {}),
            ...(from ? { earlier: from } : {}), messages: messages.slice(from).map(message => this.message(message, whole)) };
    }
    private summary(documentId: string, id: string, snapshot: number, body: string | null) {
        const result = this.store.db.query(`SELECT c.id,substr(c.actor,1,128) AS actor,c.created_at AS createdAt,
      substr(COALESCE((SELECT e.body FROM annotation_events e WHERE e.document_id=c.document_id AND e.target_id=c.id AND e.type='edit' AND e.seq<=? ORDER BY e.seq DESC LIMIT 1),c.body),1,160) AS excerpt,
      CASE COALESCE((SELECT s.type FROM annotation_events s WHERE s.document_id=c.document_id AND s.thread_id=c.id AND s.type IN ('resolve','reopen') AND s.seq<=? ORDER BY s.seq DESC LIMIT 1),'reopen') WHEN 'resolve' THEN 'resolved' ELSE 'open' END AS status,
      (SELECT MAX(e.seq) FROM annotation_events e WHERE e.document_id=c.document_id AND (e.thread_id=c.id OR e.id=c.id) AND e.seq<=?) AS sequence,
      (SELECT COUNT(*) FROM annotation_events r WHERE r.document_id=c.document_id AND r.thread_id=c.id AND r.type='reply' AND r.seq<=? AND NOT EXISTS(SELECT 1 FROM annotation_events d WHERE d.document_id=c.document_id AND d.target_id=r.id AND d.type='delete' AND d.seq<=?)) AS replyCount
      FROM annotation_events c WHERE c.document_id=? AND c.id=? AND c.type='comment'`).get(snapshot, snapshot, snapshot, snapshot, snapshot, documentId, id) as {
            id: string;
            actor: string;
            createdAt: string;
            excerpt: string;
            status: string;
            sequence: number;
            replyCount: number;
        } | null;
        if (!result) return result;
        const anchorRow = this.store.db.query("SELECT anchor_json FROM annotation_events WHERE document_id=? AND (id=? OR thread_id=?) AND type IN ('comment','reanchor') AND seq<=? ORDER BY seq DESC LIMIT 1").get(documentId,id,id,snapshot) as {anchor_json:string}|null;
        const anchor = anchorRow ? JSON.parse(anchorRow.anchor_json) as AnnotationAnchor : undefined;
        return { ...result, ...(anchor ? { selection: selection(anchor, body) } : {}), ...(anchor?.visual ? { anchorKind: anchor.visual.kind, visualRevision: anchor.visual.layoutRevision, verification: 'unverified', retrieval: 'visual' } : {}) };
    }
    threads(path: DocumentReference, body: string | null, options: AgentPageOptions & {
        status?: "open" | "resolved";
    } = {}) {
        const maxBytes = budget(options), limit = bound(options.limit, 50, 1, 200), doc = this.document(path);
        const before = bound(options.beforeSequence, Number.MAX_SAFE_INTEGER, 1, Number.MAX_SAFE_INTEGER);
        const state = this.state(path, body, "threads", JSON.stringify([options.status ?? "all", before]), options, before);
        const threads: NonNullable<ReturnType<AgentReads["summary"]>>[] = [];
        let after = state.after, more = false, available = maxBytes - 600;
        // Keyset by latest event, stable within the captured sequence snapshot. SQL returns only IDs.
        const refs = this.store.db.query(`SELECT * FROM (SELECT c.id, (SELECT MAX(e.seq) FROM annotation_events e WHERE e.document_id=c.document_id AND (e.thread_id=c.id OR e.id=c.id) AND e.seq<=?) AS latest FROM annotation_events c
      WHERE c.document_id=? AND c.type='comment' AND c.seq<=? AND NOT EXISTS(SELECT 1 FROM annotation_events d WHERE d.document_id=c.document_id AND d.target_id=c.id AND d.type='delete' AND d.seq<=?)) WHERE latest<? ORDER BY latest DESC LIMIT ?`).all(state.snapshot, doc.id, state.snapshot, state.snapshot, state.after, 201) as {
            id: string;
            latest: number;
        }[];
        for (const ref of refs) {
            const summary = this.summary(doc.id, ref.id, state.snapshot, body)!;
            if (options.status && summary.status !== options.status) {
                after = ref.latest;
                continue;
            }
            if (bytes(summary) > 1200)
                throw Object.assign(new Error("Thread metadata exceeds the response budget. Retrieve its root event with event."), { code: "item_too_large", eventId: ref.id });
            if (threads.length >= limit || bytes(summary) + 1 > available) {
                more = true;
                break;
            }
            threads.push(summary);
            available -= bytes(summary) + 1;
            after = ref.latest;
        }
        if (refs.length === 201)
            more = true;
        return { bodyRevision: body === null ? null : state.revision, threads, continuation: more ? this.continuation(path, { ...state, after }) : null };
    }
    thread(path: DocumentReference, body: string | null, threadId: string, options: AgentPageOptions = {}) {
        const maxBytes = budget(options), limit = bound(options.limit, 50, 1, 200), doc = this.document(path);
        const before = bound(options.beforeSequence, Number.MAX_SAFE_INTEGER, 1, Number.MAX_SAFE_INTEGER);
        const state = this.state(path, body, "thread", JSON.stringify([threadId, before]), options, 0);
        const summary = this.summary(doc.id, threadId, state.snapshot, body);
        if (!summary)
            fail("Annotation thread not found.");
        const thread = { id: summary.id, status: summary.status, selection: summary.selection, ...(summary.anchorKind ? { anchorKind: summary.anchorKind, visualRevision: summary.visualRevision, verification: summary.verification, retrieval: "visual" } : {}) };
        const all = this.messages(doc.id, threadId, state.snapshot).filter(message => message.seq > state.after && message.seq < before);
        const messages: unknown[] = [];
        let available = maxBytes - bytes(thread) - 400, after = state.after;
        for (const source of all) {
            let message: Record<string, unknown> = this.message(source);
            if (messages.length >= limit || messages.length && bytes(message) + 1 > available) break;
            if (bytes(message) + 1 > available) message = wholeItem(message, available - 1);
            messages.push(message);
            available -= bytes(message) + 1;
            after = source.seq;
        }
        const more = messages.length < all.length;
        return { thread, messages, ...(more ? { continuation: this.continuation(path, { ...state, after }) } : {}) };
    }
    /** One stored event, whole; a long body is paged by `offset`. */
    event(path: DocumentReference, eventId: string, options: {
        offset?: number;
        maxBytes?: number;
    } = {}) {
        const offset = bound(options.offset, 0, 0, Number.MAX_SAFE_INTEGER), doc = this.document(path);
        return { event: wholeItem(JSON.parse(this.payload(doc.id, eventId)), budget(options) - 200, offset) };
    }
    body(document: Record<string, unknown> & { body: string }, options: { offset?: number; maxBytes?: number } = {}) {
        const offset = bound(options.offset, 0, 0, Number.MAX_SAFE_INTEGER);
        return wholeItem(document, budget(options) - 400, offset);
    }
    outline(path: DocumentReference, body: string, options: {
        offset?: number;
        maxBytes?: number;
    } = {}) {
        const revision = bodyRevision(body), maxBytes = budget(options), offset = bound(options.offset, 0, 0, Number.MAX_SAFE_INTEGER);
        type Node = {
            type: string;
            depth?: number;
            value?: string;
            alt?: string;
            children?: Node[];
            position?: {
                start: {
                    line: number;
                };
            };
        };
        const prepared = prepareMarkdown(body);
        const lineOffset = prepared.frontmatter.split('\n').length - 1;
        const slugger = new GithubSlugger();
        const tree = unified().use(remarkParse).use(remarkGfm).parse(prepared.editorMarkdown) as Node, headings: {
            level: number;
            title: string;
            line: number;
            anchor: string;
        }[] = [];
        const text = (n: Node): string => n.value ?? n.alt ?? (n.children ?? []).map(text).join("");
        const visit = (n: Node) => { if (n.type === "heading")
            headings.push({ level: n.depth!, title: fitText(text(n), 400), line: n.position!.start.line + lineOffset, anchor: slugger.slug(text(n).trim()) }); for (const c of n.children ?? [])
            visit(c); };
        visit(tree);
        const page: typeof headings = [];
        let available = maxBytes - 300, index = offset;
        for (; index < headings.length; index++) {
            if (bytes(headings[index]) + 1 > available)
                break;
            page.push(headings[index]!);
            available -= bytes(headings[index]) + 1;
        }
        return { bodyRevision: revision, headings: page, nextOffset: index < headings.length ? index : null, totalHeadings: headings.length, maxBytes };
    }
    context(path: DocumentReference, body: string, threadId: string, options: {
        radius?: number;
        maxBytes?: number;
    } = {}) {
        const maxBytes = budget(options), doc = this.document(path), revision = bodyRevision(body);
        const row = this.store.db.query("SELECT anchor_json FROM annotation_events WHERE document_id=? AND (id=? OR thread_id=?) AND type IN ('comment','reanchor') ORDER BY seq DESC LIMIT 1").get(doc.id, threadId, threadId) as {
            anchor_json: string;
        } | null;
        if (!row)
            fail("Annotation thread not found.");
        const anchor = JSON.parse(row.anchor_json) as AnnotationAnchor, projection = markdownProjection(body);
        const radius = bound(options.radius, 300, 1, 10000);
        if (anchor.visual) {
            // Visual anchors share the text contract: nearby prose plus the block's source.
            const details = markdownProjectionDetails(body), block = locateVisualBlock(anchor, details.projection, details.blocks, revision);
            const contextStart = block ? Math.max(0, block.start - radius) : 0, text = block ? fitText(details.projection.slice(contextStart, block.end + radius), maxBytes - 900 - JSON.stringify(anchor.visual.targets ?? []).length) : "";
            return { bodyRevision: revision, threadId, anchorStatus: block ? "located" : "orphaned", ...visualStatus(anchor,body,revision), projectionStart: block?.start ?? null, contextStart: block ? contextStart : null, text, truncated: Boolean(block) && contextStart + text.length < details.projection.length, visualRevision: anchor.visual.layoutRevision, region: anchor.visual.region, ...(anchor.visual.targets ? { targets: anchor.visual.targets } : {}), retrieval: "visual", maxBytes };
        }
        let start = projection.indexOf(anchor.exact), count = 0, located = -1;
        // Context distinguishes repeated quotes using stored surrounding text when possible.
        while (start >= 0 && anchor.exact) {
            count++;
            if ((!anchor.prefix || projection.slice(0, start).endsWith(anchor.prefix)) && (!anchor.suffix || projection.slice(start + anchor.exact.length).startsWith(anchor.suffix)))
                located = located === -1 ? start : -2;
            start = projection.indexOf(anchor.exact, start + 1);
        }
        const status = count === 0 ? "orphaned" : count === 1 || located >= 0 ? "located" : "ambiguous";
        const position = status === "located" ? (located >= 0 ? located : projection.indexOf(anchor.exact)) : null;
        const contextStart = position === null ? 0 : Math.max(0, position - radius), text = position === null ? "" : fitText(projection.slice(contextStart, position + anchor.exact.length + radius), maxBytes - 600);
        return { bodyRevision: revision, threadId, anchorStatus: status, occurrences: count, projectionStart: position, contextStart: position === null ? null : contextStart, text, truncated: position !== null && contextStart + text.length < projection.length, ...(anchor.before ? { before: anchor.before } : {}), maxBytes };
    }
    /**
     * The lines that differ from `fromRevision`, with a line of context, as a unified diff.
     * Following the stored versions from `fromRevision`, a line whose every change came from a
     * reader save's respelling is left out. A version that wasn't kept is named as unavailable.
     */
    diff(path: DocumentReference, body: string, fromRevision: string, options: {
        maxBytes?: number;
    } = {}) {
        const id = this.document(path).id, revision = bodyRevision(body), maxBytes = budget(options);
        if (fromRevision === revision)
            return { bodyRevision: revision, fromRevision, status: "unchanged" };
        const blocks = this.blocks(id, fromRevision, body);
        if (!blocks) return { bodyRevision: revision, fromRevision, status: "revision_unavailable" };
        if (!blocks.length)
            return { bodyRevision: revision, fromRevision, status: "unchanged" };
        // Whole hunks while they fit; a first hunk too large for the budget is cut at a line.
        let diff = "", shown = 0;
        for (const block of blocks) {
            if (bytes(diff + block) > maxBytes - 300) break;
            diff += block;
            shown++;
        }
        if (!shown) diff = fitText(blocks[0]!, maxBytes - 300).replace(/[^\n]*$/, "");
        return { bodyRevision: revision, fromRevision, status: "changed", diff, ...(shown < blocks.length ? { truncated: true } : {}) };
    }
}
