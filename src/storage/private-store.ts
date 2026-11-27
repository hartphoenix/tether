import { hostname, tmpdir } from "node:os";
import { Machines } from "./machines";
import { Identities } from "./identities";
import { DocumentSeen } from "./document-seen";
import { BodyRevisions, REVIEW_CURSOR_LIFETIME_MS } from "./body-revisions";
import { Database } from "bun:sqlite";
import { chmodSync, mkdirSync, rmSync } from "node:fs";
import { STORE_FORMAT, createSchema } from "./schema";
import { resolveConfig, type TetherConfig } from "../server/config";
import { isOlderStore, StoreNeedsConversionError } from "./conversion";
import { dirname, join } from "node:path";
import {
  appendAnnotationEvent,
  createAnnotationLedger,
  deriveAnnotationState,
  ledgerRevision,
  type AnnotationEvent,
  type AnnotationLedger,
} from "../core/index";

export type PrivateDocumentRow = {
  id: string;
  machine_id: string;
  location_version: number;
  path: string;
  title: string | null;
  added_at: number;
  opened_at: number;
  conversation_at: number | null;
  body_mtime_ms: number | null;
  created_at_ms: number | null;
  active: number;
  pinned: number;
  archived_at: number | null;
  expires_at: number | null;
};

/** A string is a path on this profile's original local file machine. */
export type DocumentReference = string | { documentId: string };

export type MutationReceipt = {
  operationId: string;
  appliedEventId: string | null;
  appliedSequence: number;
  /** Short aliases retained for direct repository consumers. */
  eventId: string | null;
  sequence: number;
  replayed: boolean;
};

export type ReviewObservation = {
  cursor: string;
  documentId: string;
  consumer: string;
  throughSequence: number;
  bodyRevision: string;
  observationOrder: number;
};

export { REVIEW_CURSOR_LIFETIME_MS };

export class PrivateStoreConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PrivateStoreConflictError";
  }
}

export class PrivateStoreDocumentNotFoundError extends Error {
  constructor() {
    super("The private document record no longer exists.");
    this.name = "PrivateStoreDocumentNotFoundError";
  }
}

type EventRow = { payload_json: string };
type MutationRow = { payload_hash: string; result_json: string };

export class PrivateStore {
  readonly db: Database;
  readonly path: string;
  readonly localMachineId: string;
  readonly machines: Machines;
  readonly identities: Identities;
  readonly bodyRevisions: BodyRevisions;
  readonly seen: DocumentSeen;

  constructor(path = ":memory:", config?: TetherConfig) {
    this.path = path;
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new Database(path, { create: true, strict: true });
    try { this.open(config); }
    catch (cause) { this.db.close(); throw cause; }
    this.localMachineId = (this.db.query("SELECT value FROM settings WHERE key='local_machine_id'").get() as {value:string}).value;
    this.machines = new Machines(this.db);
    this.identities = new Identities(this.db);
    this.bodyRevisions = new BodyRevisions(this.db);
    this.seen = new DocumentSeen(this.db);
    if (path !== ":memory:") chmodSync(path, 0o600);
  }

  /** Create a new store, open one in the current format, or refuse anything else. */
  private open(config?: TetherConfig): void {
    const format = (this.db.query("PRAGMA user_version").get() as { user_version: number }).user_version;
    if (isOlderStore(this.db)) throw new StoreNeedsConversionError({ config: config ?? resolveConfig({ configDir: dirname(this.path) }) });
    if (format !== 0 && format !== STORE_FORMAT) throw Object.assign(new Error(`This Tether data has an unsupported format (${format}).`), { code: "store_format_unsupported", status: 409 });
    this.db.exec("PRAGMA foreign_keys = ON");
    if (this.path !== ":memory:") this.db.exec("PRAGMA journal_mode = WAL");
    if (format === STORE_FORMAT) return;
    this.db.transaction(() => {
      createSchema(this.db);
      const machineId = crypto.randomUUID();
      this.db.query("INSERT INTO settings(key,value) VALUES ('local_machine_id',?),('library_id',?),('identity_revision','0')").run(machineId, crypto.randomUUID());
      new Machines(this.db).set(machineId, hostname());
    }).immediate();
  }

  close(): void { this.db.close(); }

  ensureDocument(path: string, now = Date.now()): PrivateDocumentRow {
    return this.ensureLocation(this.localMachineId, path, now);
  }

  ensureLocation(machineId: string, path: string, now = Date.now(), id: string = crypto.randomUUID()): PrivateDocumentRow {
    this.db.query(`INSERT OR IGNORE INTO documents
      (id,machine_id,path,title,added_at,opened_at,active,pinned)
      VALUES ($id,$machineId,$path,NULL,$now,$now,1,0)`).run({ id, machineId, path, now });
    return this.documentForPath(path, machineId)!;
  }

  documentForPath(path: string, machineId = this.localMachineId): PrivateDocumentRow | null {
    return this.db.query("SELECT * FROM documents WHERE machine_id=? AND path=?").get(machineId, path) as PrivateDocumentRow | null;
  }

  documentById(id: string): PrivateDocumentRow | null {
    return this.db.query("SELECT * FROM documents WHERE id=?").get(id) as PrivateDocumentRow | null;
  }

  document(reference: DocumentReference): PrivateDocumentRow | null {
    return typeof reference === "string" ? this.documentForPath(reference) : this.documentById(reference.documentId);
  }

  private requireDocument(path: DocumentReference): PrivateDocumentRow {
    const document = this.document(path);
    if (!document) throw new PrivateStoreDocumentNotFoundError();
    return document;
  }

  listDocuments(): PrivateDocumentRow[] {
    return this.db.query("SELECT * FROM documents ORDER BY opened_at DESC, path").all() as PrivateDocumentRow[];
  }

  events(path: DocumentReference): AnnotationEvent[] {
    const document = this.document(path);
    if (!document) return [];
    return (this.db.query("SELECT payload_json FROM annotation_events WHERE document_id = ? ORDER BY seq").all(document.id) as EventRow[])
      .map((row) => JSON.parse(row.payload_json) as AnnotationEvent);
  }

  ledger(path: DocumentReference, baseBodyRevision: string): AnnotationLedger {
    const document = this.requireDocument(path);
    return createAnnotationLedger({
      type: "ledger",
      documentId: document.id,
      baseBodyRevision,
      createdAt: new Date(document.added_at).toISOString(),
    }, this.events(path));
  }

  annotationState(path: DocumentReference, revision: string) {
    return deriveAnnotationState(this.ledger(path, revision), undefined, this.acknowledgements(path));
  }

  acknowledgementRevision(path: DocumentReference): string {
    return ledgerRevision(JSON.stringify(this.acknowledgements(path)));
  }

  conversationRevision(path: DocumentReference): string {
    return ledgerRevision(JSON.stringify(this.events(path)));
  }

  mutationReceipt(path: DocumentReference, operationId: string, payloadHash: string): MutationReceipt | null {
    const document = this.document(path);
    if (!document) return null;
    const prior = this.db.query("SELECT payload_hash,result_json FROM mutations WHERE document_id = ? AND operation_id = ?")
      .get(document.id, operationId) as MutationRow | null;
    if (!prior) return null;
    if (prior.payload_hash !== payloadHash) throw new PrivateStoreConflictError("The operation ID was already used with a different payload.");
    return { ...(JSON.parse(prior.result_json) as MutationReceipt), replayed: true };
  }

  /** Receipts remain available for the lifetime of this conversation. */


  appendEvent(input: {
    path: DocumentReference;
    event: AnnotationEvent;
    operationId: string;
    payloadHash: string;
    expectedConversationRevision?: string;
    expectedThreadSequence?: number;
    /** For a reply: how far it acknowledges its thread, the most of it its author had been shown. */
    acknowledgesThrough?: number;
    now?: number;
  }): MutationReceipt {
    const transact = this.db.transaction((): MutationReceipt => {
      const document = this.requireDocument(input.path);
      const prior = this.db.query("SELECT payload_hash,result_json FROM mutations WHERE document_id = ? AND operation_id = ?")
        .get(document.id, input.operationId) as MutationRow | null;
      if (prior) {
        if (prior.payload_hash !== input.payloadHash) throw new PrivateStoreConflictError("The operation ID was already used with a different payload.");
        return { ...(JSON.parse(prior.result_json) as MutationReceipt), replayed: true };
      }
      const events = this.events(input.path);
      if (input.expectedConversationRevision !== undefined && input.expectedConversationRevision !== ledgerRevision(JSON.stringify(events))) {
        throw new PrivateStoreConflictError("The conversation changed before this mutation was applied.");
      }
      if (input.expectedThreadSequence !== undefined) {
        const threadId = input.event.type === "comment" || input.event.type === "ack" ? null : input.event.threadId;
        const latest = threadId ? deriveAnnotationState(events).byThread.get(threadId)?.latestEvent.seq : undefined;
        if (latest !== input.expectedThreadSequence) throw new PrivateStoreConflictError("The thread changed before this mutation was applied.");
      }
      const event = { ...input.event, seq: (events.at(-1)?.seq ?? 0) + 1 } as AnnotationEvent;
      appendAnnotationEvent(this.ledger(input.path, event.type === "ack" ? event.bodyRevision : "sha256:" + "0".repeat(64)), event);
      this.db.query(`INSERT INTO annotation_events
        (document_id,seq,id,type,actor,created_at,thread_id,target_id,body,anchor_json,through_seq,body_revision,payload_json)
        VALUES ($documentId,$seq,$id,$type,$actor,$createdAt,$threadId,$targetId,$body,$anchorJson,$throughSeq,$bodyRevision,$payloadJson)`)
        .run({
          documentId: document.id, seq: event.seq, id: event.id, type: event.type, actor: event.actor, createdAt: event.createdAt,
          threadId: "threadId" in event ? event.threadId : null, targetId: "targetId" in event ? event.targetId : null,
          body: "body" in event ? event.body : null, anchorJson: "anchor" in event ? JSON.stringify(event.anchor) : null,
          throughSeq: event.type === "ack" ? event.throughSeq : event.type === "reply" ? input.acknowledgesThrough ?? null : null,
          bodyRevision: event.type === "ack" ? event.bodyRevision : null,
          payloadJson: JSON.stringify(event),
        });
      const receipt: MutationReceipt = { operationId: input.operationId, appliedEventId: event.id, appliedSequence: event.seq, eventId: event.id, sequence: event.seq, replayed: false };
      this.db.query("INSERT INTO mutations(document_id,operation_id,payload_hash,result_json,created_at) VALUES (?,?,?,?,?)")
        .run(document.id, input.operationId, input.payloadHash, JSON.stringify(receipt), input.now ?? Date.now());
      this.db.query("UPDATE documents SET conversation_at = ? WHERE id = ?").run(input.now ?? Date.now(), document.id);
      return receipt;
    });
    return transact.immediate();
  }

  replaceEvents(path: DocumentReference, events: AnnotationEvent[], now = Date.now()): void {
    const document = this.requireDocument(path);
    createAnnotationLedger({
      type: "ledger", documentId: document.id,
      baseBodyRevision: "sha256:" + "0".repeat(64), createdAt: new Date(document.added_at).toISOString(),
    }, events);
    const transact = this.db.transaction(() => {
      const existing = this.db.query("SELECT COUNT(*) AS count FROM annotation_events WHERE document_id = ?").get(document.id) as { count: number };
      if (existing.count > 0) throw new PrivateStoreConflictError("The destination already has a conversation.");
      const insert = this.db.query(`INSERT INTO annotation_events
        (document_id,seq,id,type,actor,created_at,thread_id,target_id,body,anchor_json,through_seq,body_revision,payload_json)
        VALUES ($documentId,$seq,$id,$type,$actor,$createdAt,$threadId,$targetId,$body,$anchorJson,$throughSeq,$bodyRevision,$payloadJson)`);
      for (const event of events) insert.run({
        documentId: document.id, seq: event.seq, id: event.id, type: event.type, actor: event.actor, createdAt: event.createdAt,
        threadId: "threadId" in event ? event.threadId : null, targetId: "targetId" in event ? event.targetId : null,
        body: "body" in event ? event.body : null, anchorJson: "anchor" in event ? JSON.stringify(event.anchor) : null,
        throughSeq: event.type === "ack" ? event.throughSeq : null, bodyRevision: event.type === "ack" ? event.bodyRevision : null,
        payloadJson: JSON.stringify(event),
      });
      this.db.query("UPDATE documents SET conversation_at = ? WHERE id = ?").run(events.length ? now : null, document.id);
    });
    transact.immediate();
  }

  /** The next place in the order reviews are taken; a Go takes one when pressed and is recorded as shown later. */
  observationOrder(): number {
    return (this.db.query("UPDATE observation_clock SET value=value+1 WHERE id=1 RETURNING value").get() as { value: number }).value;
  }

  /**
   * Record a review shown to `consumer`. A Go's review passes the order it took when pressed and
   * its own cursor, so recording it again changes nothing.
   */
  observe(path: DocumentReference, consumer: string, throughSequence: number, bodyRevision: string, now = Date.now(), taken?: { order: number; cursor: string }): ReviewObservation {
    const document = this.requireDocument(path);
    const cursor = taken?.cursor ?? `r-${crypto.randomUUID()}`;
    this.db.query("DELETE FROM review_observations WHERE created_at < ?").run(now - REVIEW_CURSOR_LIFETIME_MS);
    this.db.query("DELETE FROM agent_continuations WHERE created_at < ?").run(now - REVIEW_CURSOR_LIFETIME_MS);
    const order = taken?.order ?? this.observationOrder();
    this.db.query("INSERT OR IGNORE INTO review_observations(cursor,document_id,consumer,through_seq,body_revision,created_at,observation_order) VALUES (?,?,?,?,?,?,?)")
      .run(cursor, document.id, consumer, throughSequence, bodyRevision, now, order);
    return { cursor, documentId: document.id, consumer, throughSequence, bodyRevision, observationOrder: order };
  }

  /** The cursor of the last review shown to `consumer`, or null when none was. */
  lastObservation(path: DocumentReference, consumer: string, now = Date.now()): string | null {
    const document = this.document(path);
    const row = document && this.db.query("SELECT cursor FROM review_observations WHERE document_id=? AND consumer=? AND created_at>=? ORDER BY observation_order DESC LIMIT 1")
      .get(document.id, consumer, now - REVIEW_CURSOR_LIFETIME_MS) as { cursor: string } | null;
    return row?.cursor ?? null;
  }

  /**
   * How far `consumer` has been shown a thread: every event up to this sequence was in a review
   * it was shown, or before its acknowledgement, or before its own latest reply in the thread,
   * whose result returned what it hadn't seen, or in the thread as it last read it whole.
   */
  shownThrough(path: DocumentReference, consumer: string, threadId: string): number {
    const document = this.requireDocument(path);
    return (this.db.query(`SELECT MAX(
        COALESCE((SELECT through_seq FROM acknowledgements WHERE document_id=?1 AND consumer=?2),0),
        COALESCE((SELECT MAX(through_seq) FROM review_observations WHERE document_id=?1 AND consumer=?2),0),
        COALESCE((SELECT MAX(seq) FROM annotation_events WHERE document_id=?1 AND actor=?2 AND type='reply' AND thread_id=?3),0),
        COALESCE((SELECT shown_seq FROM thread_views WHERE document_id=?1 AND consumer=?2 AND thread_id=?3),0)) AS seq`)
      .get(document.id, consumer, threadId) as { seq: number }).seq;
  }

  /** Record that `consumer` read a thread whole, through `throughSequence`. */
  viewThread(path: DocumentReference, consumer: string, threadId: string, throughSequence: number): void {
    const document = this.requireDocument(path);
    this.db.query(`INSERT INTO thread_views(document_id,consumer,thread_id,shown_seq) VALUES (?,?,?,?)
      ON CONFLICT(document_id,consumer,thread_id) DO UPDATE SET shown_seq=MAX(shown_seq,excluded.shown_seq)`).run(document.id, consumer, threadId, throughSequence);
  }

  /**
   * A document an agent adds counts as reviewed by it as of the add: its acknowledged body becomes
   * the current one. Its acknowledged threads stay as they were.
   */
  reviewedBody(path: DocumentReference, consumer: string, bodyRevision: string, now = Date.now()): void {
    const document = this.requireDocument(path);
    this.db.query(`INSERT INTO acknowledgements(document_id,consumer,actor,cursor,through_seq,body_revision,updated_at,observation_order)
      VALUES (?,?,?,'added',0,?,?,0) ON CONFLICT(document_id,consumer) DO UPDATE SET body_revision=excluded.body_revision,updated_at=excluded.updated_at`)
      .run(document.id, consumer, consumer, bodyRevision, now);
    this.bodyRevisions.prune(document.id, now);
  }

  observation(path: DocumentReference, consumer: string, cursor: string, now = Date.now()): ReviewObservation {
    const document = this.document(path);
    const row = document && this.db.query("SELECT * FROM review_observations WHERE cursor = ? AND document_id = ? AND consumer = ?")
      .get(cursor, document.id, consumer) as { cursor: string; document_id: string; consumer: string; through_seq: number; body_revision: string; created_at:number; observation_order:number } | null;
    if (!row || row.created_at < now - REVIEW_CURSOR_LIFETIME_MS) throw new PrivateStoreConflictError("The reviewed cursor is invalid or expired; run pending again.");
    return { cursor: row.cursor, documentId: row.document_id, consumer: row.consumer, throughSequence: row.through_seq, bodyRevision: row.body_revision, observationOrder:row.observation_order };
  }

  acknowledgement(path: DocumentReference, consumer: string): Record<string, unknown> | null {
    const document = this.document(path);
    if (!document) return null;
    const row = this.db.query("SELECT consumer,actor,cursor,through_seq,body_revision,updated_at FROM acknowledgements WHERE document_id = ? AND consumer = ?")
      .get(document.id, consumer) as Record<string, unknown> | null;
    return row ? { consumer: row.consumer, actor: row.actor, cursor: row.cursor, throughSeq: row.through_seq, bodyRevision: row.body_revision, updatedAt: row.updated_at } : null;
  }

  acknowledgements(path: DocumentReference): Array<{ consumer: string; actor: string; cursor: string; throughSeq: number; bodyRevision: string; updatedAt: number }> {
    const document = this.document(path);
    if (!document) return [];
    return (this.db.query("SELECT consumer,actor,cursor,through_seq,body_revision,updated_at FROM acknowledgements WHERE document_id = ? ORDER BY consumer")
      .all(document.id) as Array<{ consumer: string; actor: string; cursor: string; through_seq: number; body_revision: string; updated_at: number }>).map((row) => ({
        consumer: row.consumer, actor: row.actor, cursor: row.cursor, throughSeq: row.through_seq,
        bodyRevision: row.body_revision, updatedAt: row.updated_at,
      }));
  }

  acknowledge(path: DocumentReference, consumer: string, actor: string, cursor: string, now = Date.now()): ReviewObservation {
    const observation = this.observation(path, consumer, cursor, now);
    const document = this.document(path)!;
    const prior = this.acknowledgement(path, consumer) as { throughSeq?: number } | null;
    if ((prior?.throughSeq ?? 0) > observation.throughSequence) throw new PrivateStoreConflictError("A reviewed cursor cannot move acknowledgement backwards.");
    const priorOrder = this.db.query("SELECT observation_order FROM acknowledgements WHERE document_id=? AND consumer=?").get(document.id,consumer) as {observation_order:number}|null;
    if ((priorOrder?.observation_order ?? 0) > observation.observationOrder) throw new PrivateStoreConflictError("An older observation cannot replace a newer body acknowledgement.");
    this.db.query(`INSERT INTO acknowledgements(document_id,consumer,actor,cursor,through_seq,body_revision,updated_at,observation_order)
      VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(document_id,consumer) DO UPDATE SET actor=excluded.actor,cursor=excluded.cursor,
      through_seq=excluded.through_seq,body_revision=excluded.body_revision,updated_at=excluded.updated_at,observation_order=excluded.observation_order`)
      .run(document.id, consumer, actor, cursor, observation.throughSequence, observation.bodyRevision, now, observation.observationOrder);
    this.bodyRevisions.prune(document.id, now);
    return observation;
  }

  /** Acknowledge a review; without a cursor, the last one shown to `consumer`. */
  acknowledgeWithReceipt(input: {
    path: DocumentReference; consumer: string; actor: string; cursor?: string;
    operationId: string; payloadHash: string; now?: number;
  }): MutationReceipt {
    const transact = this.db.transaction((): MutationReceipt => {
      const document = this.requireDocument(input.path);
      const prior = this.db.query("SELECT payload_hash,result_json FROM mutations WHERE document_id = ? AND operation_id = ?")
        .get(document.id, input.operationId) as MutationRow | null;
      if (prior) {
        if (prior.payload_hash !== input.payloadHash) throw new PrivateStoreConflictError("The operation ID was already used with a different payload.");
        return { ...(JSON.parse(prior.result_json) as MutationReceipt), replayed: true };
      }
      const cursor = input.cursor ?? this.lastObservation(input.path, input.consumer, input.now);
      // Threads the agent read whole are acknowledged as far as it read them.
      const viewed = this.db.query("UPDATE thread_views SET acknowledged_seq=shown_seq WHERE document_id=? AND consumer=? AND acknowledged_seq<shown_seq").run(document.id, input.consumer).changes;
      if (!cursor && !viewed) throw new PrivateStoreConflictError("Nothing to acknowledge: Tether hasn't shown you a review of this document. `review` shows one.");
      const through = cursor ? this.acknowledge(input.path, input.consumer, input.actor, cursor, input.now).throughSequence : 0;
      const receipt: MutationReceipt = { operationId: input.operationId, appliedEventId: null, appliedSequence: through, eventId: null, sequence: through, replayed: false };
      this.db.query("INSERT INTO mutations(document_id,operation_id,payload_hash,result_json,created_at) VALUES (?,?,?,?,?)")
        .run(document.id, input.operationId, input.payloadHash, JSON.stringify(receipt), input.now ?? Date.now());
      return receipt;
    });
    return transact.immediate();
  }

  relinkLocation(documentId: string, expectedVersion: number, machineId: string, path: string): PrivateDocumentRow {
    return this.db.transaction(() => {
      const source = this.documentById(documentId);
      if (!source || source.location_version !== expectedVersion) throw new PrivateStoreConflictError("The document location changed; reopen it.");
      const destination = this.documentForPath(path, machineId);
      if (destination && destination.id !== documentId) throw new PrivateStoreConflictError("The destination already has a Tether record.");
      if (source.machine_id === machineId && source.path === path) return source;
      this.db.query("UPDATE documents SET machine_id=?,path=?,location_version=location_version+1,title=NULL,body_mtime_ms=NULL,created_at_ms=NULL WHERE id=? AND location_version=?")
        .run(machineId,path,documentId,expectedVersion);
      return this.documentById(documentId)!;
    }).immediate();
  }

  deleteConversation(path: DocumentReference): boolean {
    const document = this.document(path);
    if (!document) return false;
    const transact = this.db.transaction(() => {
      this.db.query("DELETE FROM visual_evidence WHERE document_id = ?").run(document.id);
      this.db.query("DELETE FROM body_revisions WHERE document_id = ?").run(document.id);
      this.db.query("DELETE FROM body_reviews WHERE document_id = ?").run(document.id);
      this.db.query("DELETE FROM review_marks WHERE document_id = ?").run(document.id);
      this.db.query("DELETE FROM document_seen WHERE document_id = ?").run(document.id);
      this.db.query("DELETE FROM document_body_activity WHERE document_id = ?").run(document.id);
      this.db.query("DELETE FROM mutations WHERE document_id = ?").run(document.id);
      this.db.query("DELETE FROM review_observations WHERE document_id = ?").run(document.id);
      this.db.query("DELETE FROM agent_continuations WHERE document_id = ?").run(document.id);
      this.db.query("DELETE FROM acknowledgements WHERE document_id = ?").run(document.id);
      this.db.query("DELETE FROM annotation_events WHERE document_id = ?").run(document.id);
      this.db.query("UPDATE documents SET conversation_at = NULL WHERE id = ?").run(document.id);
    });
    transact.immediate();
    rmSync(join(this.path === ":memory:" ? tmpdir() : dirname(this.path), "visual-artifacts", document.id), { recursive: true, force: true });
    return true;
  }
}
