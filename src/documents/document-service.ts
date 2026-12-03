import { isHumanId } from "../shared/agent-identity";
import { locateVisualBlock } from "../core/visual-anchor";
import { saveEvidence, readEvidence, visualOverview } from "./visual-evidence";
import { resolveAnchor } from "../core/annotation-ledger";
import { markdownProjection, markdownProjectionDetails } from "../server/quote-anchor";
import { createHash } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import { basename, extname, resolve } from "node:path";
import { bodyRevision, validateAnnotationEvent, type AnnotationAnchor, type AnnotationEvent, type DerivedThread, type PendingAnnotation, type ReviewEvent, type Revision, validateAnnotationLedger } from "../core/index";
import type { DocumentSnapshot, SerializableAnnotationState } from "../shared/contracts";
import { PrivateStore, PrivateStoreConflictError, type MutationReceipt, type DocumentReference, type PrivateDocumentRow } from "../storage/index";
import { RealPathMutationQueue } from "./mutation-queue";
import { readSafe } from "./safe-files";
import { withPathLock } from "./path-lock";
import { DocumentMoves } from "./document-move";
import { importPackageItems, type PackageImportResult } from "./package-import";
import { AgentReads, type AgentPageOptions } from "./agent-reads";
import type { ImageUpload } from "./image-upload";
import { LocalFileAccess, FileAccessError, linkCandidates, type FileAccess, type FileLocation } from "./file-access";
import { INPUT_LIMITS, invalidRequest } from "../shared/control-input";

/** A document as one operation found it: its ID and the location its one record held. Never kept between operations. */
export type OpenedDocument = { documentId: string; machineId: string; path: string; locationVersion: number };
export type OpenOptions = { restoreArchived?: boolean; existingReader?: boolean };
export type DocumentServiceOptions = {
  now?: () => number; queue?: RealPathMutationQueue; readText?: (path: string) => Promise<string>;
  store?: PrivateStore; storePath?: string;
  /** File access for documents on other machines, by machine ID; none ships until a release reaches other machines. */
  fileAccess?: Map<string, FileAccess>;
  /** Test seam for an external writer landing after the temporary file is complete. */
  beforeBodyReplace?: (path: string) => void | Promise<void>;
};
export type AnnotationEventInput = { type: AnnotationEvent["type"]; actor: string; body?: string; anchor?: AnnotationAnchor; threadId?: string; targetId?: string; throughSeq?: number; bodyRevision?: string; [key: string]: unknown };
/** A save names the body revision it was edited from and the locator generation it was aimed at. */
/** `baseline`, from the reader, is the text it would have saved with no edit. */
export type SaveBodyInput = { documentId: string; authorId?: string | null; body: string; expectedBodyRevision: string; expectedLocationVersion: number; baseline?: string | null };
export type BodyTurn = { agentId: string; signalId: string };
export type AppendEventInput = {
  documentId: string; event?: AnnotationEventInput;
  expectedBodyRevision?: string; expectedConversationRevision?: string; expectedLedgerRevision?: string; expectedThreadSequence?: number;
  operationId?: string; mutationId?: string; cursor?: string; reviewedCursor?: string; consumer?: string;
  /** For a reply: how far it acknowledges its thread. */
  acknowledgesThrough?: number;
  /** Stable caller payload used when validation derives transient fields such as an anchor. */
  type?: AnnotationEvent["type"]; actor?: string; body?: string; anchor?: AnnotationAnchor; threadId?: string; targetId?: string; throughSeq?: number; bodyRevision?: string;
  [key: string]: unknown;
};
export type PendingRead = {
  path: string; documentId: string; bodyRevision: Revision; conversationRevision: Revision; ledgerRevision: Revision; cursor: string;
  annotations: SerializableAnnotationState; pending: PendingAnnotation[]; events: PendingAnnotation[]; maxSequence: number; acknowledgement: unknown; bodyChangedSinceAck: boolean;
};
export type ThreadRead = { path: string; thread: DerivedThread; sequence: number };
export type MutationDocumentSnapshot = DocumentSnapshot & { mutation: MutationReceipt };
export type PortableThread = {
  note: { actor: string; createdAt: string; anchor: AnnotationAnchor; body: string };
  replies: Array<{ actor: string; createdAt: string; body: string }>;
  status: "open";
};
export type ReviewPackage = { format: "tether-review"; version: 3; documents: Array<{ name: string; body: string; threads: PortableThread[]; events?: AnnotationEvent[]; evidence?: Record<string, string> }> };
/**
 * A package as this version reads it. Versions 1 and 2 came from Tether before notes were called
 * notes: a thread's first message was `comment` and its event type "comment". They are mapped to
 * version 3's names here, the one place the old names are read; anything else passes unchanged.
 */
function currentPackage(value: unknown): ReviewPackage {
  const old = value as { format?: unknown; version?: unknown; documents?: unknown } | null;
  if (!old || typeof old !== "object" || old.format !== "tether-review" || (old.version !== 1 && old.version !== 2) || !Array.isArray(old.documents)) return value as ReviewPackage;
  const event = (item: unknown) => item && typeof item === "object" && (item as { type?: unknown }).type === "comment" ? { ...item, type: "note" } : item;
  const thread = (item: unknown) => item && typeof item === "object" && "comment" in item ? (({ comment, ...rest }) => ({ ...rest, note: comment }))(item as { comment: unknown }) : item;
  const documents = old.documents.map(item => {
    if (!item || typeof item !== "object") return item;
    const document = item as { threads?: unknown; events?: unknown };
    return {
      ...document,
      ...(Array.isArray(document.threads) ? { threads: document.threads.map(thread) } : {}),
      ...(old.version === 2 && Array.isArray(document.events) ? { events: document.events.map(event) } : { events: undefined }),
    };
  });
  return { ...old, version: 3, documents } as unknown as ReviewPackage;
}

export class DocumentConflictError extends Error { readonly code = "conflict"; readonly status = 409; constructor(message = "The document changed before this mutation was applied.", readonly details?: unknown) { super(message); this.name = "DocumentConflictError"; } }
export class DocumentReadOnlyError extends Error { readonly code = "ledger_invalid"; readonly status = 422; readonly ledgerError?: string; constructor(message = "This Markdown document is read-only.", ledgerError?: string) { super(message); this.name = "DocumentReadOnlyError"; this.ledgerError = ledgerError; } }
export class DocumentNotFoundError extends Error { readonly code = "document_not_found"; readonly status = 404; constructor(message = "The Markdown document does not exist. Pass the path of a file that exists; for a new document, write the file first, then add it.") { super(message); this.name = "DocumentNotFoundError"; } }

function isMarkdown(path: string): boolean { return [".md", ".markdown"].includes(extname(path).toLowerCase()); }
function sourceEvent(input: AppendEventInput): AnnotationEventInput {
  const candidate = input.event ?? input;
  if (typeof candidate.type !== "string" || !["note", "reply", "resolve", "reopen", "edit", "delete", "reanchor", "ack"].includes(candidate.type)) throw invalidRequest("Invalid annotation event type.");
  if (typeof candidate.actor !== "string" || !candidate.actor.trim()) throw invalidRequest("An asserted actor is required.");
  const event = { ...candidate, type: candidate.type as AnnotationEvent["type"], actor: candidate.actor } as AnnotationEventInput;
  if (event.body === undefined && typeof event.text === "string") event.body = event.text;
  for (const key of ["id", "seq", "createdAt", "documentId", "event", "expectedBodyRevision", "expectedConversationRevision", "expectedLedgerRevision", "expectedThreadSequence", "expectedRevision", "operationId", "mutationId", "cursor", "reviewedCursor", "consumer", "acknowledgesThrough", "evidenceData", "currentVisualRevision"]) delete event[key];
  return event;
}
function fingerprint(value: unknown): string {
  const canonical = (input: unknown): unknown => Array.isArray(input) ? input.map(canonical) : input && typeof input === "object"
    ? Object.fromEntries(Object.entries(input as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)).map(([key, child]) => [key, canonical(child)])) : input;
  return createHash("sha256").update(JSON.stringify(canonical(value))).digest("hex");
}

export type DocumentObservation = { bodyRevision: string; stamp?: string } | { error: unknown };

export class DocumentService {
  private readonly now: () => number;
  private readonly readText: (path: string) => Promise<string>;
  private readonly adapters = new Map<string, FileAccess>();
  /** One ordering point per document: every operation on it, moves and relinks included, runs in its queue. */
  readonly queue: RealPathMutationQueue;
  readonly store: PrivateStore;
  private readonly moves: DocumentMoves;
  private recovery?: Promise<void>;
  private bodyTurns = new Map<string, BodyTurn[]>();
  /** What this process last read of each document's file: its body revision and metadata, or why it could not be read. */
  private readonly observations = new Map<string, DocumentObservation>();
  private readonly changeListeners = new Set<(documentId: string) => void>();

  constructor(options: DocumentServiceOptions = {}) {
    this.now = options.now ?? Date.now;
    this.readText = options.readText ?? readSafe;
    this.queue = options.queue ?? new RealPathMutationQueue();
    this.store = options.store ?? new PrivateStore(options.storePath);
    this.moves = new DocumentMoves(this.store);
    this.adapters.set(this.store.localMachineId, new LocalFileAccess({ readText: options.readText, beforeBodyReplace: options.beforeBodyReplace }));
    for (const [machineId, adapter] of options.fileAccess ?? []) this.adapters.set(machineId, adapter);
  }
  recoverMoves(): Promise<void> { return this.recovery ??= this.moves.recover(); }
  /** Called after every operation on a document finishes, whatever it changed; a listener compares with what it last saw. */
  onChange(listener: (documentId: string) => void): () => void {
    this.changeListeners.add(listener);
    return () => { this.changeListeners.delete(listener); };
  }
  /** Run in the document's queue, then tell listeners the document may have changed. */
  private run<T>(documentId: string, operation: () => Promise<T>): Promise<T> {
    return this.queue.run(documentId, operation).finally(() => {
      for (const listener of [...this.changeListeners]) {
        try { listener(documentId); } catch { /* A listener's failure cannot fail the operation. */ }
      }
    });
  }
  /** The last read of the document's file, or undefined when nothing has read it in this process. */
  observed(documentId: string): DocumentObservation | undefined { return this.observations.get(documentId); }
  /**
   * Compare the file's metadata with the last read, and read it only when they differ.
   * The metadata is taken before the read, so a write landing between the two is read again next time.
   */
  async reconcile(documentId: string): Promise<void> {
    await this.run(documentId, async () => {
      const location = this.location(documentId);
      let stamp: string;
      try { stamp = await this.fileAccess(location.machineId).stamp(location); }
      catch (error) { this.observations.set(documentId, { error }); return; }
      const known = this.observations.get(documentId);
      if (known && "stamp" in known && known.stamp === stamp) return;
      try { await this.readSource(documentId, true); } catch { return; }
      const read = this.observations.get(documentId);
      if (read && "bodyRevision" in read) read.stamp = stamp;
    });
  }
  fileAccess(machineId: string): FileAccess {
    const adapter = this.adapters.get(machineId);
    if (!adapter) throw new FileAccessError("connector_disconnected", "The file machine's connector is disconnected.");
    return adapter;
  }
  /** Register a path, or find its record, and return the document. Opening grants nothing; it only names the file. */
  async open(requestedPath: string, options: OpenOptions = {}): Promise<OpenedDocument> {
    return this.openLocation(this.store.localMachineId, requestedPath, options);
  }
  async openLocation(machineId: string, path: string, options: OpenOptions = {}): Promise<OpenedDocument> {
    if (machineId === this.store.localMachineId) await this.recoverMoves();
    const adapter = this.fileAccess(machineId);
    const inspection = await adapter.inspect(path).catch(error => {
      if (machineId === this.store.localMachineId && (error as FileAccessError).code === "file_missing") throw new DocumentNotFoundError();
      throw error;
    });
    return this.queue.run(`register:${machineId}:${inspection.path}`, async () => {
      const existing = this.store.documentForPath(inspection.path,machineId);
      if (existing && !existing.active && !options.restoreArchived && !options.existingReader) throw new FileAccessError("restore_required", "This document is archived. Adding it again restores it.", 409, {documentId:existing.id});
      const document = this.store.ensureLocation(machineId,inspection.path,this.now());
      this.store.db.query("UPDATE documents SET body_mtime_ms=?,created_at_ms=COALESCE(created_at_ms,?) WHERE id=?")
        .run(inspection.mtimeMs,inspection.createdAtMs,document.id);
      return this.openById(document.id,options);
    });
  }
  /** The document's current record, restoring it from the archive when asked. */
  async openById(documentId: string, options: OpenOptions = {}): Promise<OpenedDocument> {
    const document = this.store.documentById(documentId);
    if (!document) throw new DocumentNotFoundError("The document record no longer exists.");
    if (!document.active) {
      if (!options.restoreArchived && !options.existingReader) throw new FileAccessError("restore_required", "This document is archived. Adding it again restores it.", 409, {documentId});
      if (options.restoreArchived) this.store.db.query("UPDATE documents SET active=1,archived_at=NULL,expires_at=NULL WHERE id=?").run(documentId);
    }
    return this.opened(documentId);
  }
  private opened(documentId: string): OpenedDocument {
    const location = this.location(documentId);
    return { documentId, machineId: location.machineId, path: location.path, locationVersion: location.version };
  }
  /** Read the one record that holds the document's location, fresh for this operation. */
  private location(documentId: string): FileLocation {
    const record = this.store.documentById(documentId);
    if (!record) throw new DocumentNotFoundError("The document record no longer exists.");
    return { documentId, machineId: record.machine_id, path: record.path, version: record.location_version };
  }
  /** The record can be deleted while its file is read; nothing is recorded or written for a document that is gone. */
  private present(documentId: string): void {
    if (!this.store.documentById(documentId)) throw new DocumentNotFoundError("The document record was deleted.");
  }
  /** Folio already reads local files for titles; record the same observation. */
  async readFolioBody(document: PrivateDocumentRow): Promise<string> {
    return this.run(document.id, async () => {
      const current = this.store.documentById(document.id);
      if (!current || current.path !== document.path || current.machine_id !== this.store.localMachineId) throw new DocumentNotFoundError("The document record changed.");
      const source = await this.readText(document.path);
      this.observeBody(document.id, source);
      return source;
    });
  }
  private observeBody(documentId: string, source: string): void {
    const revision = bodyRevision(source), known = this.observations.get(documentId);
    if (!known || !("bodyRevision" in known) || known.bodyRevision !== revision) this.observations.set(documentId, { bodyRevision: revision });
    const turns = this.bodyTurns.get(documentId) ?? [];
    const sole = turns.length === 1 ? turns[0] : undefined;
    this.store.bodyRevisions.record(documentId, source, sole?.agentId ?? null, this.now(), sole?.signalId ?? null);
  }
  private async readSource(documentId: string, locked = false): Promise<{ path: string; source: string; reference: {documentId: string} }> {
    const read = async () => {
      const location = this.location(documentId);
      let source: string;
      try { ({source} = await this.fileAccess(location.machineId).read(location)); }
      catch (error) { this.observations.set(documentId, { error }); throw error; }
      this.present(documentId);
      this.observeBody(documentId, source);
      return {path: location.path, source, reference: {documentId}};
    };
    return locked ? read() : this.run(documentId, read);
  }
  /** Flush the departing turn before switching writers, including its final unpolled write. */
  async setBodyTurns(documentId: string, turns: BodyTurn[]): Promise<void> {
    await this.run(documentId, async () => {
      let observed = false;
      try { await this.readSource(documentId, true); observed = true; }
      finally {
        const previous = this.bodyTurns.get(documentId) ?? [];
        if (JSON.stringify(previous) !== JSON.stringify(turns)) this.store.bodyRevisions.finish(documentId);
        if (observed && turns.length) this.bodyTurns.set(documentId, turns);
        else this.bodyTurns.delete(documentId);
      }
    });
  }
  async markSeen(documentId: string, marker: { bodyRevision: string; threadSequence: number }): Promise<boolean> {
    return this.run(documentId, async () => { this.location(documentId); return this.store.seen.advance(documentId, marker); });
  }
  async revisionChain(documentId: string, from: string) {
    await this.readSource(documentId);
    return this.store.bodyRevisions.chain(documentId, from);
  }
  resetBodyTurns(): void {
    this.bodyTurns.clear();
    this.store.bodyRevisions.finishAll();
  }
  private annotationState(path: DocumentReference, revision: string): SerializableAnnotationState {
    const state = this.store.annotationState(path, revision);
    return { header: state.header, events: state.events, threads: state.threads, acknowledgements: this.store.acknowledgements(path), maxSequence: state.maxSequence, unresolvedCount: state.unresolvedCount };
  }
  private snapshot(reference: DocumentReference, source: string): DocumentSnapshot {
    const document = this.store.document(reference);
    if (!document) throw new DocumentNotFoundError("The private document record was deleted.");
    const revision = bodyRevision(source);
    return { seenThreadSequence: this.store.seen.marker(document.id)?.threadSequence ?? 0, documentId:document.id,machineId:document.machine_id,locationVersion:document.location_version,path: document.path, body: source, content: source, bodyRevision: revision, revision, ledgerRevision: this.store.conversationRevision(reference) as Revision, annotations: this.annotationState(reference, revision) };
  }
  /** Resolves once every operation already queued on the document has finished. */
  settled(documentId: string): Promise<void> { return this.run(documentId, async () => {}); }
  async imageRevision(documentId: string, source: string): Promise<string | undefined> {
    if (/^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(source)) return undefined;
    const asset = await this.image(documentId, source);
    return `sha256:${asset.etag.slice(1, -1)}`;
  }
  /** An upload writes beside the file, so like a save it names the locator generation it was aimed at. */
  async uploadImage(documentId: string, input: ImageUpload, expectedLocationVersion: number): Promise<string> {
    return this.run(documentId, async () => {
      const location = this.aimed(documentId, expectedLocationVersion);
      return this.fileAccess(location.machineId).uploadImage(location, input);
    });
  }
  /** Refuse a write aimed at a location the record no longer holds: after a relink an old view's edit must not land in the newly chosen file. */
  private aimed(documentId: string, expectedLocationVersion: number): FileLocation {
    const location = this.location(documentId);
    if (expectedLocationVersion !== location.version) throw new FileAccessError("stale_location", "This document now points at a different file. Reopen it to edit.", 409, {outcome:"not_applied",currentLocationVersion:location.version});
    return location;
  }
  async image(documentId: string, source: string) {
    const location = this.location(documentId);
    return this.fileAccess(location.machineId).image(location, source);
  }
  async resolveLink(documentId: string, target: string, format: "wikilink" | "markdown" = "wikilink", options: OpenOptions = {}): Promise<OpenedDocument> {
    const location = this.location(documentId);
    const resolved = await this.fileAccess(location.machineId).resolveLink(location, target, format);
    return this.openLocation(location.machineId, resolved.path, options);
  }
  /** Point the record at a different file. The locator generation changes, so a save aimed at the old file is refused. */
  async relink(documentId: string, machineId: string, path: string): Promise<OpenedDocument> {
    return this.run(documentId, async () => {
      const record = this.store.documentById(documentId);
      if (!record) throw new DocumentNotFoundError("The document record no longer exists.");
      const target = await this.fileAccess(machineId).inspect(path), collision = this.store.documentForPath(target.path, machineId);
      if (collision && collision.id !== documentId) throw new DocumentConflictError("The destination already has a Tether record.");
      try { this.store.relinkLocation(documentId,record.location_version,machineId,target.path); }
      catch (error) {
        if (error instanceof PrivateStoreConflictError) throw new DocumentConflictError(error.message,{outcome:"not_applied",documentId});
        throw error;
      }
      return this.opened(documentId);
    });
  }
  /**
   * Follow a file an agent moved itself: the record points at `path` only when that file holds the
   * text Tether last read for the document. Nothing on disk changes, and the locator generation
   * stays, since the file is the same one: an edit aimed at it before the move belongs at its new path.
   */
  async follow(documentId: string, path: string): Promise<void> {
    return this.run(documentId, async () => {
      const record = this.store.documentById(documentId);
      if (!record) throw new DocumentNotFoundError("The document record no longer exists.");
      const target = await this.fileAccess(record.machine_id).inspect(path);
      if (target.path === record.path) return;
      const collision = this.store.documentForPath(target.path, record.machine_id);
      if (collision) throw new DocumentConflictError(`${target.path} is already a separate document in Tether. Nothing changed.`);
      const last = this.store.bodyRevisions.latest(documentId)?.body;
      const text = await this.fileAccess(record.machine_id).read({ documentId, machineId: record.machine_id, path: target.path, version: record.location_version });
      if (last === undefined || text.source !== last) throw new DocumentConflictError(`${target.path} doesn't hold the text Tether last read from ${record.path}, so Tether didn't follow it. To review it as a new document, run add ${target.path}.`);
      this.store.db.query("UPDATE documents SET path=? WHERE id=?").run(target.path, documentId);
    });
  }
  async read(documentId: string): Promise<DocumentSnapshot> {
    const value = await this.readSource(documentId);
    this.store.bodyRevisions.publish(documentId, bodyRevision(value.source));
    return this.snapshot(value.reference, value.source);
  }
  async visual(documentId: string, threadId: string, mode: "overview" | "crop" | "clean" = "overview", offset = 0, history?: number) {
    const { reference, source } = await this.readSource(documentId);
    return visualOverview(this.store, reference, source, bodyRevision(source), threadId, mode, offset, history, source => this.imageRevision(documentId, source));
  }
  async evidence(documentId: string, threadId: string) {
    const { reference, source } = await this.readSource(documentId);
    const thread = this.store.annotationState(reference, bodyRevision(source)).byThread.get(threadId);
    if (!thread?.anchor.visual) throw new Error("Thread has no visual evidence.");
    return readEvidence(this.store, reference, thread.anchor.visual.evidence);
  }
  /** The file's exact bytes as text. */
  async source(documentId: string): Promise<string> { return (await this.readSource(documentId)).source; }

  async saveBody(input: SaveBodyInput): Promise<DocumentSnapshot> {
    if (typeof input.body !== "string") throw new Error("A body and expected body revision are required.");
    if (Buffer.byteLength(input.body) > INPUT_LIMITS.markdown) throw invalidRequest("Markdown exceeds its byte limit.");
    if (!Number.isSafeInteger(input.expectedLocationVersion)) throw invalidRequest("A save names the location generation it was aimed at.");
    const documentId = input.documentId;
    return this.run(documentId, async () => {
      const location = this.aimed(documentId, input.expectedLocationVersion);
      const adapter = this.fileAccess(location.machineId);
      try {
        const before = await adapter.read(location);
        this.present(documentId);
        this.observeBody(documentId, before.source);
        const saved = await adapter.save(location, {body: input.body, expectedBodyRevision: input.expectedBodyRevision});
        const revisions = this.store.bodyRevisions, read = revisions.lastRead(documentId);
        revisions.finish(documentId);
        revisions.record(documentId, saved.source, input.authorId ?? null, this.now(), null, input.baseline ?? null);
        // The human's own save never shows in his review: with none pending, it is what he last read.
        if (input.authorId && isHumanId(input.authorId) && (!read || read.revision === input.expectedBodyRevision)) revisions.reviewed(documentId, saved.bodyRevision);
        this.observations.set(documentId, { bodyRevision: saved.bodyRevision });
        return this.snapshot({documentId}, saved.source);
      } catch (error) {
        if ((error as FileAccessError).code === "stale_revision") throw new DocumentConflictError((error as Error).message, (error as FileAccessError).details);
        throw error;
      }
    });
  }

  async appendEvent(input: AppendEventInput): Promise<MutationDocumentSnapshot> {
    const eventInput = sourceEvent(input);
    if (typeof eventInput.body === "string" && Buffer.byteLength(eventInput.body) > INPUT_LIMITS.review) throw invalidRequest("Review text exceeds its byte limit.");
    const operationId = input.operationId ?? input.mutationId ?? crypto.randomUUID();
    const documentId = input.documentId, path: DocumentReference = {documentId};
    return this.run(documentId, async () => {
      const {source} = await this.readSource(documentId, true);
      const revision = bodyRevision(source);
      const expectedBody = input.expectedBodyRevision ?? (typeof input.expectedRevision === "string" ? input.expectedRevision : undefined);
      const payloadHash = eventInput.type === "ack"
        ? fingerprint({ type: "ack", actor: eventInput.actor, consumer: input.consumer ?? eventInput.actor, cursor: input.cursor ?? input.reviewedCursor })
        : fingerprint({ event: eventInput, expectedBody, expectedConversationRevision: input.expectedConversationRevision ?? input.expectedLedgerRevision, expectedThreadSequence: input.expectedThreadSequence });
      try {
        const replay = this.store.mutationReceipt(path, operationId, payloadHash);
        if (replay) return { ...this.snapshot(path, source), mutation: replay };
      } catch (error) { if (error instanceof PrivateStoreConflictError) throw new DocumentConflictError(error.message); throw error; }
      if (eventInput.type === "reanchor" && input.expectedThreadSequence === undefined) throw new DocumentConflictError("Reanchoring requires the current thread sequence.");
      if (eventInput.type === "note" || eventInput.type === "reanchor") {
        if (!expectedBody) throw new DocumentConflictError("A note requires the body revision returned by its completed save.");
        if (!eventInput.anchor || eventInput.anchor.bodyRevision !== revision) throw new DocumentConflictError("The note's anchor does not match the current body revision.");
      }
      if (expectedBody !== undefined && expectedBody !== revision) throw new DocumentConflictError("The document body changed before this annotation was appended.", { currentBodyRevision: revision });
      if (eventInput.type === "reanchor" && !eventInput.anchor?.visual && resolveAnchor(eventInput.anchor!, markdownProjection(source), revision).status !== "resolved") throw new DocumentConflictError("The replacement quote is missing or ambiguous.");
      if (eventInput.type === "ack") {
        const cursor = input.cursor ?? input.reviewedCursor;
        const consumer = input.consumer ?? eventInput.actor;
        try {
          const mutation = this.store.acknowledgeWithReceipt({ path, actor: eventInput.actor, consumer, cursor, operationId, payloadHash, now: this.now() });
          return { ...this.snapshot(path, source), mutation };
        } catch (error) { if (error instanceof PrivateStoreConflictError) throw new DocumentConflictError(error.message); throw error; }
      }
      if ((eventInput.type === "note" || eventInput.type === "reanchor") && eventInput.anchor?.visual) {
        const visual = eventInput.anchor.visual;
        if (visual.kind === "image") {
          const current = await this.imageRevision(documentId, visual.source);
          if (current && current !== visual.sourceRevision) throw new DocumentConflictError("The image changed since it was loaded. Reopen it and select again.");
        } else if (eventInput.anchor.exact !== visual.source) throw new DocumentConflictError("The Mermaid source changed. Select again.");
        if (input.currentVisualRevision !== eventInput.anchor.visual.layoutRevision) throw new DocumentConflictError("The selected visual revision must be verified before saving.");
        const details = markdownProjectionDetails(source);
        const block = locateVisualBlock(eventInput.anchor, details.projection, details.blocks, revision);
        if (!block || block.start !== eventInput.anchor.projectionStart || block.end !== eventInput.anchor.projectionEnd || block.source !== visual.source) throw new DocumentConflictError("The visual block is missing or ambiguous.");
      }
      const event = validateAnnotationEvent({ ...eventInput, id: `a-${crypto.randomUUID()}`, seq: 1, createdAt: new Date(this.now()).toISOString() });
      try {
        const mutation = this.store.db.transaction(() => {
          if ("anchor" in event) saveEvidence(this.store, path, event.anchor, input.evidenceData);
          return this.store.appendEvent({
          path, event, operationId,
          payloadHash,
          expectedConversationRevision: input.expectedConversationRevision ?? input.expectedLedgerRevision,
          expectedThreadSequence: input.expectedThreadSequence, acknowledgesThrough: input.acknowledgesThrough, now: this.now(),
        });
        }).immediate();
        return { ...this.snapshot(path, source), mutation };
      } catch (error) {
        if (error instanceof PrivateStoreConflictError) {
          const document = this.store.document(path)!;
          const latest = this.store.db.query("SELECT MAX(seq) AS sequence FROM annotation_events WHERE document_id=? AND (id=? OR thread_id=?)").get(document.id, eventInput.threadId ?? "", eventInput.threadId ?? "") as { sequence: number | null };
          throw new DocumentConflictError(error.message, { currentBodyRevision: revision, currentConversationRevision: this.store.conversationRevision(path), currentThreadSequence: latest.sequence });
        }
        throw error;
      }
    });
  }


  async pending(documentId: string, actor = "assistant", consumer = actor): Promise<PendingRead> {
    const { path, source, reference } = await this.readSource(documentId);
    const revision = bodyRevision(source);
    const document = this.store.document(reference)!;
    const events = this.store.events(reference);
    const state = this.store.annotationState(reference, revision);
    const acknowledgement = this.store.acknowledgement(reference, consumer);
    const watermark = (acknowledgement as { throughSeq?: number } | null)?.throughSeq ?? 0;
    const acknowledgedBodyRevision = (acknowledgement as { bodyRevision?: string } | null)?.bodyRevision;
    const pending = events.filter((event): event is ReviewEvent => event.type !== "ack" && event.seq > watermark && event.actor !== actor).flatMap((event) => {
      const threadId = event.type === "note" ? event.id : event.threadId;
      const thread = state.byThread.get(threadId);
      return thread ? [{ event, thread }] : [];
    });
    const cursor = this.store.observe(reference, consumer, state.maxSequence, revision, this.now()).cursor;
    const conversationRevision = this.store.conversationRevision(reference) as Revision;
    return { path, documentId: document.id, bodyRevision: revision, conversationRevision, ledgerRevision: conversationRevision, cursor, annotations: this.annotationState(reference, revision), pending, events: pending, maxSequence: state.maxSequence, acknowledgement, bodyChangedSinceAck: acknowledgedBodyRevision !== undefined && acknowledgedBodyRevision !== revision };
  }
  async thread(documentId: string, threadId: string): Promise<ThreadRead> {
    const { path, source, reference } = await this.readSource(documentId);
    const thread = this.store.annotationState(reference, bodyRevision(source)).byThread.get(threadId);
    if (!thread) throw Object.assign(new Error("Annotation thread not found."), { code: "thread_not_found", status: 404 });
    return { path, thread, sequence: thread.latestEvent.seq };
  }

  async move(sourcePath: string, targetPath: string): Promise<{ path: string; previousPath: string; documentId: string; outcome: "applied" }> {
    await this.recoverMoves();
    const source = await realpath(resolve(sourcePath));
    const target = await this.moves.target(targetPath);
    if (source === target) throw new DocumentConflictError("Source and destination are the same path.");
    const record = this.store.documentForPath(source);
    if (!record) throw new DocumentNotFoundError("The document record no longer exists.");
    const paths = [source, target].sort();
    return this.run(record.id, () => this.queue.run(paths[0]!, () => this.queue.run(paths[1]!, () =>
      withPathLock(paths[0]!, () => withPathLock(paths[1]!, async () => {
        await this.readText(source);
        await this.moves.move(source, target);
        return { path: target, previousPath: source, documentId: this.store.documentForPath(target)!.id, outcome: "applied" as const };
      })))));
  }

  async deleteConversation(reference: DocumentReference, onlyWithoutConversation = false): Promise<boolean> {
    if (typeof reference === "string") {
      let path = resolve(reference); if (!this.store.documentForPath(path)) { try { path = await realpath(path); } catch {} }
      reference = path;
    }
    const document = this.store.document(reference);
    if (!document) return false;
    return this.run(document.id, async () => {
      if (onlyWithoutConversation && this.store.db.query("SELECT 1 FROM annotation_events WHERE document_id=? AND type IN ('note','reply') LIMIT 1").get(document.id)) throw Object.assign(new Error("This entry has conversation history. Archive it to keep the conversation."), {code:"conversation_present",status:409});
      return this.store.deleteConversation({documentId:document.id});
    });
  }
  async exportReviews(documentIds: string[]): Promise<ReviewPackage> {
    const documents: ReviewPackage["documents"] = [];
    const names = new Set<string>();
    for (const documentId of documentIds) {
      const { path, source, reference } = await this.readSource(documentId);
      const threads = this.store.annotationState(reference, bodyRevision(source)).threads.filter((thread) => !thread.deleted && thread.status === "open");
      const original = basename(path); const extension = extname(original); const stem = original.slice(0, -extension.length);
      let name = original;
      for (let suffix = 2; names.has(name.toLocaleLowerCase()); suffix++) name = `${stem} (${suffix})${extension}`;
      names.add(name.toLocaleLowerCase());
      const retained = new Set(threads.map(t => t.id));
      const events = this.store.events(reference).filter(e => e.type !== "ack" && retained.has(e.type === "note" ? e.id : e.threadId));
      const modern = events.some(e => e.type === "reanchor" || ("anchor" in e && e.anchor.visual));
      const evidence: Record<string, string> = {};
      if(modern) for(const event of events) if("anchor" in event && event.anchor.visual) evidence[event.anchor.visual.evidence] = readEvidence(this.store,reference,event.anchor.visual.evidence).toString('base64');
      documents.push({ name, body: source, ...(modern ? { events, evidence } : {}), threads: threads.map((thread) => ({
        note: { actor: thread.note.actor, createdAt: thread.note.createdAt, anchor: thread.note.anchor, body: thread.note.body },
        replies: thread.replies.map((reply) => ({ actor: reply.actor, createdAt: reply.createdAt, body: reply.body })), status: "open",
      })) });
    }
    return { format: "tether-review", version: 3, documents };
  }
  async importReviews(value: unknown, directory: string): Promise<string[]> {
    const result = await this.importReviewsResult(value, directory);
    if (result.failed.length) {
      if (result.failed[0]!.code === "destination_record_exists") throw new DocumentConflictError(result.failed[0]!.message, result);
      throw Object.assign(new Error(result.failed[0]!.message), { code: "import_incomplete", details: result });
    }
    return result.paths;
  }
  async importReviewsResult(value: unknown, directory: string): Promise<PackageImportResult> {
    if (Buffer.byteLength(JSON.stringify(value) ?? "") > INPUT_LIMITS.package) throw invalidRequest("Package exceeds its aggregate byte limit.");
    const packageValue = currentPackage(value);
    if (!value || typeof value !== "object" || packageValue.format !== "tether-review" || packageValue.version !== 3 || !Array.isArray(packageValue.documents) || packageValue.documents.length > 1_000) throw invalidRequest("Invalid Tether review package.");
    const names = new Set<string>();
    const validated = packageValue.documents.map((item) => {
      const nameKey = typeof item?.name === "string" ? item.name.toLocaleLowerCase() : "";
      if (!item || typeof item.name !== "string" || basename(item.name) !== item.name || !isMarkdown(item.name) || names.has(nameKey) || typeof item.body !== "string" || Buffer.byteLength(item.body) > INPUT_LIMITS.markdown || !Array.isArray(item.threads) || item.threads.length > 10_000) throw invalidRequest("Invalid Tether review package document.");
      names.add(nameKey);
      if (item.events) {
        if (!Array.isArray(item.events) || item.events.length > 100_000) throw invalidRequest("Invalid package event count.");
        for (const event of item.events) if (!event || typeof event.actor !== "string" || event.actor.length > 1_000 || ("body" in event && (typeof event.body !== "string" || Buffer.byteLength(event.body) > INPUT_LIMITS.review))) throw invalidRequest("Invalid package review event.");
        const ledger = validateAnnotationLedger({ header: { type: "ledger", documentId: "import", createdAt: new Date(this.now()).toISOString(), baseBodyRevision: bodyRevision(item.body) }, events: item.events });
        const ids = new Map(ledger.events.map(e => [e.id, `a-${crypto.randomUUID()}`]));
        const events = ledger.events.map(e => ({ ...e, id: ids.get(e.id)!, ...("threadId" in e ? {threadId:ids.get(e.threadId)!} : {}), ...("targetId" in e ? {targetId:ids.get(e.targetId)!} : {}) }));
        return { name: item.name, body: item.body, events, evidence: item.evidence };
      }
      const events: AnnotationEvent[] = [];
      for (const thread of item.threads) {
        if (!thread || thread.status !== "open" || !thread.note || !Array.isArray(thread.replies) || thread.replies.length > 10_000) throw invalidRequest("Invalid Tether review package thread.");
        if (typeof thread.note.body !== "string" || Buffer.byteLength(thread.note.body) > INPUT_LIMITS.review || typeof thread.note.actor !== "string" || thread.note.actor.length > 1_000 || typeof thread.note.createdAt !== "string" || thread.note.createdAt.length > 1_000) throw invalidRequest("Invalid Tether review package note.");
        const id = `a-${crypto.randomUUID()}`;
        events.push(validateAnnotationEvent({
          type: "note", id, seq: events.length + 1, actor: thread.note.actor,
          createdAt: thread.note.createdAt, anchor: thread.note.anchor, body: thread.note.body,
        }));
        for (const reply of thread.replies) {
          if (!reply || typeof reply.body !== "string" || Buffer.byteLength(reply.body) > INPUT_LIMITS.review || typeof reply.actor !== "string" || reply.actor.length > 1_000 || typeof reply.createdAt !== "string" || reply.createdAt.length > 1_000) throw invalidRequest("Invalid Tether review package reply.");
          events.push(validateAnnotationEvent({
            type: "reply", id: `a-${crypto.randomUUID()}`, seq: events.length + 1, threadId: id,
            actor: reply.actor, createdAt: reply.createdAt, body: reply.body,
          }));
        }
      }
      return { name: item.name, body: item.body, events };
    });
    return importPackageItems(validated, directory, this.store, this.now);
  }
  async resolveWikilink(currentPath: string, rawTarget: string, format: "wikilink" | "markdown" = "wikilink"): Promise<string> {
    const candidates = linkCandidates(await realpath(resolve(currentPath)), rawTarget, format);
    for (const candidate of candidates) try { if ((await stat(candidate)).isFile()) return await realpath(candidate); } catch {}
    throw new DocumentNotFoundError("Wikilink target does not exist.");
  }
}
