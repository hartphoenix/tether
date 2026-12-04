import { Database, type SQLQueryBindings } from "bun:sqlite";
import { createHash } from "node:crypto";
import { chmodSync, linkSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { resolveConfig, acquireStartupLock, type TetherConfig } from "../src/server/config";
import { statusDaemon } from "../src/server/lifecycle";
import { addFormatFour, addFormatThree, createSchema, STORE_FORMAT } from "../src/storage/schema";
import { BodyRevisions, REVIEW_CURSOR_LIFETIME_MS } from "../src/storage/body-revisions";
import { unsettledSql } from "../integrations/paseo/shared/turns";

const databaseName = "tether.sqlite";
const carriedFiles = ["preferences.json", "launch.json", "updates.json"];
const discardedFiles = ["recent-files.json", "shared-profile.json", "owner-passkey.json", "authority-transfer.json"];
const stateFiles = [...carriedFiles, ...discardedFiles];
const managedDocument = (name: string) => /^documents\/[^/]+\.md$/.test(name);
const digest = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");

// Columns from v0.1.5 and 39b73a2, plus the two retained tables from the
// reverted chat feature (a3ac6b9). This describes the source, never the target.
const oldColumns: Readonly<Record<string, string>> = {
  acknowledgements: "actor body_revision consumer cursor document_id observation_order through_seq updated_at",
  agent_continuations: "created_at cursor document_id payload_json",
  annotation_events: "actor anchor_json body body_revision created_at document_id id payload_json seq target_id thread_id through_seq type",
  body_reviews: "document_id reviewed_seq",
  body_revisions: "author body document_id parent published revision saved_at seq turn",
  ceremonies: "id namespace value",
  chat_accepted_drafts: "id scope",
  chat_accepted_versions: "message_id scope version",
  chat_deleted: "scope",
  chat_drafts: "id ordinal payload scope",
  chat_local_batches: "id payload scope",
  chat_probe_drafts: "feedback id ordinal quote scope",
  chat_probe_submissions: "id payload scope",
  chat_removed_drafts: "id scope",
  chat_submissions: "id payload scope",
  chat_view_sends: "id payload scope",
  document_body_activity: "document_id other_seq",
  document_moves: "dev document_id id ino source target",
  document_seen: "body_revision body_seq document_id thread_seq",
  documents: "active added_at archived_at body_mtime_ms conversation_at created_at_ms expires_at id location_version machine_id opened_at path pinned title",
  file_machines: "id name name_key qualify_paths",
  host_turn_behaviors: "behavior id",
  host_turn_meta: "id revision",
  host_turn_signals: "id operation_id payload",
  host_turn_subscriptions: "id payload",
  identities: "color_slot created_at icon id kind last_seen_at name name_source",
  mutations: "created_at document_id operation_id payload_hash result_json",
  observation_clock: "id value",
  owner_password: "failures id retry_at verifier",
  package_import_receipts: "created_at document_id fingerprint path",
  reader_drafts: "base_revision body scroll updated_at view_id",
  reader_positions: "scroll view_id",
  reader_state: "consumer document_id updated_at value_json",
  reader_table_layouts: "layouts view_id",
  reader_views: "created_at id kind parent_dev parent_ino path target verifier",
  reader_zoom: "view_id zoom",
  retired_role_sessions: "session_id",
  review_observations: "body_revision consumer created_at cursor document_id observation_order through_seq",
  role_receivers: "role_id session_id",
  settings: "key value",
  setup_attempts: "answers contact created_at expires_at id phase report verification",
  shared_clients: "created_at expires_at id kind machine_id name revoked_at token_hash",
  shared_state: "key value",
  turn_handoffs: "expires_at id payload",
  turn_registrations: "agent_id path payload",
  turn_signals: "id payload",
  visual_evidence: "document_id hash png",
};

const carriedTables = [
  "documents", "annotation_events", "body_revisions", "body_reviews", "document_body_activity", "document_seen",
  "review_observations", "acknowledgements", "observation_clock", "mutations", "visual_evidence", "identities",
  "retired_role_sessions", "file_machines", "document_moves", "chat_drafts", "chat_submissions", "chat_local_batches",
  "chat_removed_drafts", "chat_deleted", "chat_accepted_drafts",
] as const;
const discardedTables = [
  "agent_continuations", "ceremonies", "chat_accepted_versions", "chat_probe_drafts", "chat_probe_submissions",
  "chat_view_sends", "host_turn_behaviors", "host_turn_meta", "host_turn_signals", "owner_password", "reader_state",
  "setup_attempts", "shared_clients", "shared_state", "turn_handoffs", "turn_signals",
];
const viewChildren = ["reader_drafts", "reader_positions", "reader_table_layouts", "reader_zoom"];
const knownSettings = ["local_machine_id", "library_id", "identity_revision", "archive_retention", "folio_filters", "folio_recents_imported"];

type Counts = Record<string, number | string>;
type Pairs = Record<string, { before: Counts[string]; after: Counts[string] }>;
type RefusalCode = "usage_output_exists" | "invalid_backup" | "service_running" | "not_old_store" | "runtime_unknown" | "source_changed" | "leftover_conversion";
type Step = "backup" | "check" | "convert" | "counts" | "retention" | "copy" | "replace" | "cleanup";
export type Progress = { step: Step };
type Failure =
  | { ok: false; error: "unknown_schema"; unknown: string[] }
  | { ok: false; error: "counts_differ"; message: string; counts: Pairs }
  | { ok: false; error: "versions_differ"; message: string; missing: number[]; unexpected: number[]; changed: number[] }
  | { ok: false; error: RefusalCode; message: string };
class Refusal extends Error {
  constructor(readonly report: Failure) { super(report.error); }
}
function refuse(error: RefusalCode, message: string): never {
  throw new Refusal({ ok: false, error, message });
}
export function compareCounts(before: Counts, after: Counts): string[] {
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(key => before[key] !== after[key]).sort();
}

type Row = Record<string, SQLQueryBindings>;
type Schema = Map<string, Set<string>>;
type DocumentRow = {
  id: string; machine_id: string; path: string; opened_at: bigint | number; location_version?: bigint | number;
  active: bigint; pinned: bigint; archived_at: bigint | null; expires_at: bigint | null;
};

function inspectSchema(db: Database): Schema {
  const schema: Schema = new Map();
  const unknown: string[] = [];
  const tables = db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='table' AND name NOT GLOB 'sqlite_*'").all();
  for (const { name } of tables) {
    if (!Object.hasOwn(oldColumns, name)) {
      unknown.push(`table ${name}`);
      continue;
    }
    const actual = db.query<{ name: string }, [string]>("SELECT name FROM pragma_table_info(?)").all(name);
    const known = new Set(oldColumns[name]!.split(" "));
    schema.set(name, new Set(actual.map(column => column.name)));
    for (const column of actual) {
      if (!known.has(column.name)) unknown.push(`column ${name}.${column.name}`);
    }
  }
  if (schema.get("settings")?.has("key")) {
    for (const { key } of db.query<{ key: string }, []>("SELECT key FROM settings").all()) {
      if (!knownSettings.includes(key)) unknown.push(`settings key ${key}`);
    }
  }
  if (unknown.length) throw new Refusal({ ok: false, error: "unknown_schema", unknown: unknown.sort() });
  return schema;
}

function rows<T extends Row>(db: Database, schema: Schema, table: string): T[] {
  return schema.has(table) ? db.query<T, []>(`SELECT * FROM ${table}`).all() : [];
}

function rowCount(db: Database, table: string): number {
  return Number(db.query<{ n: bigint }, []>(`SELECT count(*) AS n FROM ${table}`).get()!.n);
}

function insert(db: Database, table: string, row: Row): void {
  const fields = Object.keys(row);
  db.query(`INSERT INTO ${table} (${fields.map(field => `"${field}"`).join(",")}) VALUES (${fields.map(() => "?").join(",")})`)
    .run(...Object.values(row));
}

function copyTable(source: Database, target: Database, schema: Schema, table: string): void {
  if (!schema.has(table)) return;
  for (const row of source.query<Row, []>(`SELECT * FROM ${table}`).iterate()) insert(target, table, row);
}

function recentEntries(bytes: Uint8Array | undefined): { path: string; createdAt: number }[] {
  if (!bytes) return [];
  const value = parseBackupJson(Buffer.from(bytes).toString("utf8"), "Invalid recent-files.json.");
  if (!Array.isArray(value)) refuse("invalid_backup", "Invalid recent-files.json.");
  return value.map(entry => {
    if (!entry || typeof entry.path !== "string" || !entry.path) refuse("invalid_backup", "Invalid recent-files.json entry.");
    return { path: entry.path, createdAt: Number.isFinite(entry.createdAt) ? entry.createdAt : 0 };
  });
}

function folioCounts(counts: Counts, documents: DocumentRow[], stable: Set<string>, mintedMachine: string | null) {
  counts["folio.active"] = documents.filter(doc => doc.active === 1n).length;
  counts["folio.archived"] = documents.filter(doc => doc.active === 0n).length;
  counts["folio.pinned"] = documents.filter(doc => doc.pinned === 1n).length;
  for (const doc of documents) {
    if (!stable.has(doc.id)) continue;
    const machine = doc.machine_id === mintedMachine ? "<minted>" : doc.machine_id;
    counts[`folio.${doc.id}`] = digest([doc.id, machine, doc.path, doc.active, doc.pinned, doc.archived_at, doc.expires_at].join("|"));
  }
}

function eventCounts(counts: Counts, db: Database, ids: Set<string>) {
  const events = db.query<{ payload_json: string; thread_root: string | null }, [string]>(`SELECT payload_json,
    CASE WHEN type='comment' THEN COALESCE(thread_id,id) END AS thread_root
    FROM annotation_events WHERE document_id=? ORDER BY seq`);
  for (const id of ids) {
    const list = events.all(id);
    counts[`events.${id}`] = digest(list.map(event => event.payload_json).join("\n"));
    counts[`threads.${id}`] = new Set(list.map(event => event.thread_root).filter(id => id !== null)).size;
  }
}

type HostSubscription = { documentId: string; agentId: string; label?: string; hostId: string; owner: string; recipientId?: string };
type SavedTurn = { label?: string; state: string };
type Endpoint = { participant_id: string; receiver_id: string | null; host_id: string | null; owner: string | null };

function carryRegistrations(source: Database, target: Database, schema: Schema, byId: Map<string, DocumentRow>, byPath: Map<string, string>) {
  const endpoints = new Map<string, Endpoint>();
  const held = new Set<string>();
  for (const { role_id, session_id } of rows<{ role_id: string; session_id: string }>(source, schema, "role_receivers")) {
    endpoints.set(role_id, { participant_id: role_id, receiver_id: session_id, host_id: null, owner: null });
    held.add(session_id);
  }

  const host = rows<{ payload: string }>(source, schema, "host_turn_subscriptions").map(row => JSON.parse(row.payload) as HostSubscription);
  const present = host.filter(sub => byId.has(sub.documentId)).sort((a, b) => {
    const left = byId.get(a.documentId)!.opened_at;
    const right = byId.get(b.documentId)!.opened_at;
    return left === right ? (a.documentId < b.documentId ? -1 : a.documentId > b.documentId ? 1 : 0) : left > right ? -1 : 1;
  });

  let collisions = 0;
  const hosted = new Set<string>();
  const register = target.query("INSERT INTO registrations(document_id,participant_id,label) VALUES (?,?,?)");
  const key = (document: string, agent: string) => JSON.stringify([document, agent]);
  for (const sub of present) {
    const { documentId, agentId, hostId, owner, label, recipientId = agentId } = sub;
    register.run(documentId, agentId, label ?? null);
    hosted.add(key(documentId, agentId));
    const prior = endpoints.get(agentId);
    if (prior?.host_id != null) continue;
    let receiver = prior?.receiver_id ?? null;
    if (!prior && recipientId !== agentId) {
      if (held.has(recipientId)) collisions++;
      else {
        receiver = recipientId;
        held.add(recipientId);
      }
    }
    endpoints.set(agentId, { participant_id: agentId, receiver_id: receiver, host_id: hostId, owner });
  }
  const mismatches = present.filter(sub => {
    const endpoint = endpoints.get(sub.agentId)!;
    return sub.hostId !== endpoint.host_id || sub.owner !== endpoint.owner
      || (sub.recipientId ?? sub.agentId) !== (endpoint.receiver_id ?? sub.agentId);
  }).length;
  for (const endpoint of endpoints.values()) insert(target, "endpoints", endpoint);

  let missing = host.length - present.length, duplicates = 0, hostDelivered = 0, pull = 0;
  let unfinished = rows<{ payload: string }>(source, schema, "host_turn_signals").filter(({ payload }) =>
    !["completed", "failed"].includes(JSON.parse(payload).state)).length;
  for (const { path, agent_id, payload } of rows<{ path: string; agent_id: string; payload: string }>(source, schema, "turn_registrations")) {
    const turn = JSON.parse(payload) as SavedTurn;
    if (turn.state === "queued" || turn.state === "working") unfinished++;
    const documentId = byPath.get(path);
    if (documentId === undefined) {
      missing++;
      continue;
    }
    pull++;
    if (hosted.has(key(documentId, agent_id))) {
      duplicates++;
      continue;
    }
    register.run(documentId, agent_id, turn.label ?? null);
    if (endpoints.get(agent_id)?.host_id != null) hostDelivered++;
  }
  return { expected: present.length + pull - duplicates, missing, duplicates, mismatches, collisions, hostDelivered, unfinished };
}

function carryViews(source: Database, target: Database, schema: Schema, byPath: Map<string, string>, before: Counts) {
  let missing = 0;
  const carried = new Set<string>();
  for (const row of rows<{ id: string; kind: string; path: string | null; verifier: string; created_at: bigint; target?: string }>(
    source, schema, "reader_views")) {
    const documentId = row.path === null ? null : byPath.get(row.path) ?? null;
    if (row.kind === "document" && documentId === null) {
      missing++;
      continue;
    }
    insert(target, "reader_views", { id: row.id, kind: row.kind, document_id: row.kind === "folio" ? null : documentId,
      verifier: row.verifier, created_at: row.created_at, target: row.target ?? null });
    carried.add(row.id);
  }
  for (const table of viewChildren) {
    const children = rows<Row & { view_id: string }>(source, schema, table).filter(row => carried.has(row.view_id));
    before[`viewChildren.${table}`] = children.length;
    for (const row of children) insert(target, table, row);
  }
  return missing;
}

function carryState(source: Database, target: Database, schema: Schema, recentFile: Uint8Array | undefined, progress: Progress) {
  const before: Counts = {}, after: Counts = {};
  for (const table of carriedTables) before[`rows.${table}`] = schema.has(table) ? rowCount(source, table) : 0;

  const settings = new Map(rows<{ key: string; value: string }>(source, schema, "settings").map(row => [row.key, row.value]));
  const mintedMachine = settings.has("local_machine_id") ? null : crypto.randomUUID();
  const localMachine = settings.get("local_machine_id") ?? mintedMachine!;
  const hadImported = settings.delete("folio_recents_imported");
  settings.set("local_machine_id", localMachine);
  if (!settings.has("library_id")) settings.set("library_id", crypto.randomUUID());
  if (!settings.has("identity_revision")) settings.set("identity_revision", "0");
  for (const [key, value] of settings) insert(target, "settings", { key, value });

  const documents: DocumentRow[] = rows<DocumentRow>(source, schema, "documents").map(doc => ({
    ...doc, machine_id: doc.machine_id ?? localMachine, location_version: doc.location_version ?? 1,
  }));
  const stable = new Set(documents.map(doc => doc.id));
  const byId = new Map(documents.map(doc => [doc.id, doc]));
  const byPath = new Map(documents.filter(doc => doc.machine_id === localMachine).map(doc => [doc.path, doc.id]));
  let imported = 0, skipped = 0;
  for (const { path, createdAt } of hadImported ? [] : recentEntries(recentFile)) {
    if (byPath.has(path)) {
      skipped++;
      continue;
    }
    const row = { id: crypto.randomUUID(), machine_id: localMachine, path, title: basename(path),
      added_at: createdAt, opened_at: createdAt, active: 1n, pinned: 0n, archived_at: null, expires_at: null };
    documents.push(row);
    byId.set(row.id, row);
    byPath.set(path, row.id);
    imported++;
  }
  before["rows.documents"] = documents.length;
  folioCounts(before, documents, stable, mintedMachine);
  if (schema.has("annotation_events")) eventCounts(before, source, stable);
  else for (const id of stable) {
    before[`events.${id}`] = digest("");
    before[`threads.${id}`] = 0;
  }
  for (const doc of documents) insert(target, "documents", doc);

  const machines = rows<{ id: string; name: string; name_key: string; qualify_paths: bigint }>(source, schema, "file_machines");
  if (!machines.some(machine => machine.id === localMachine)) {
    const names = new Set(machines.map(machine => machine.name.toLowerCase()));
    const host = hostname();
    let name = host, suffix = 2;
    while (names.has(name.toLowerCase())) name = `${host} (${suffix++})`;
    machines.push({ id: localMachine, name, name_key: name.toLowerCase(), qualify_paths: 0n });
  }
  before["rows.file_machines"] = machines.length;
  for (const machine of machines) insert(target, "file_machines", machine);

  const orders = new Map<string, bigint>();
  let lastOrder = 0n;
  if (schema.has("review_observations")) {
    for (const { legacy_rowid, ...row } of source.query<Row & { legacy_rowid: bigint; cursor: string; observation_order?: bigint }, []>(
      "SELECT rowid AS legacy_rowid, * FROM review_observations").iterate()) {
      const order = row.observation_order || legacy_rowid;
      orders.set(row.cursor, order);
      if (order > lastOrder) lastOrder = order;
      insert(target, "review_observations", { ...row, observation_order: order });
    }
  }
  for (const row of rows<Row & { cursor: string; observation_order?: bigint }>(source, schema, "acknowledgements")) {
    insert(target, "acknowledgements", { ...row, observation_order: row.observation_order || orders.get(row.cursor) || 0 });
  }
  target.run("DELETE FROM observation_clock");
  if (schema.has("observation_clock")) copyTable(source, target, schema, "observation_clock");
  else {
    before["rows.observation_clock"] = 1;
    target.run("INSERT INTO observation_clock VALUES (1,?)", [lastOrder]);
  }

  const mappedTables = new Set(["documents", "file_machines", "review_observations", "acknowledgements", "observation_clock", "document_body_activity"]);
  for (const table of carriedTables) if (!mappedTables.has(table)) copyTable(source, target, schema, table);
  if (schema.has("document_body_activity")) copyTable(source, target, schema, "document_body_activity");
  else if (schema.has("body_revisions")) {
    const activity = source.query<Row, []>(`SELECT document_id, MAX(seq) AS other_seq FROM body_revisions
      WHERE parent IS NOT NULL AND (author IS NULL OR lower(trim(author))!='human') GROUP BY document_id`).all();
    before["rows.document_body_activity"] = activity.length;
    for (const row of activity) insert(target, "document_body_activity", row);
  }

  for (const { path: _path, ...receipt } of rows(source, schema, "package_import_receipts")) {
    insert(target, "package_import_receipts", receipt);
  }
  const missingViews = carryViews(source, target, schema, byPath, before);
  const registrations = carryRegistrations(source, target, schema, byId, byPath);
  before.registrations = registrations.expected;

  progress.step = "counts";
  for (const table of carriedTables) after[`rows.${table}`] = rowCount(target, table);
  eventCounts(after, target, stable);
  folioCounts(after, target.query<DocumentRow, []>("SELECT * FROM documents").all(), stable, mintedMachine);
  after.registrations = rowCount(target, "registrations");
  for (const table of viewChildren) after[`viewChildren.${table}`] = rowCount(target, table);
  const counts = Object.fromEntries(Object.keys(before).sort().map(key => [key, { before: before[key]!, after: after[key]! }]));
  const differences = compareCounts(before, after);
  if (differences.length) throw new Refusal({ ok: false, error: "counts_differ",
    message: `Conversion checks differ: ${differences.join(", ")}.`, counts });
  const notCarried = Object.fromEntries(discardedTables.map(table => [table, schema.has(table) ? rowCount(source, table) : 0]));
  const notes: string[] = [];
  if (hadImported) notes.push("Dropped settings key folio_recents_imported.");
  if (missingViews) notes.push(`Reader views not carried (no matching document): ${missingViews}.`);
  if (registrations.missing) notes.push(`Registrations not carried (no document): ${registrations.missing}.`);
  if (registrations.duplicates) notes.push(`Duplicate registrations merged (host subscription won): ${registrations.duplicates}.`);
  if (registrations.mismatches) notes.push(`Subscriptions whose host, owner or recipient differed from the endpoint chosen: ${registrations.mismatches}.`);
  if (registrations.collisions) notes.push(`Receivers left NULL because another participant held them: ${registrations.collisions}.`);
  if (registrations.hostDelivered) notes.push(`Turn registrations made host-delivered: ${registrations.hostDelivered}.`);
  if (imported || skipped) notes.push(`Recent-files entries imported: ${imported}, skipped: ${skipped}.`);
  if (registrations.unfinished) notes.push(`Go presses unfinished at conversion: ${registrations.unfinished}.`);
  return { counts, notCarried, notes };
}

/**
 * Format 2's schema, frozen as the first rebuild (af3e1c3) created it. A format-2 store must match
 * it exactly before it is converted; this describes the source, never the target.
 */
export const formatTwoSchema = `
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE file_machines (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, name_key TEXT NOT NULL UNIQUE,
      qualify_paths INTEGER NOT NULL DEFAULT 0 CHECK(qualify_paths IN (0,1))
    );

    -- Artifact, its locator (machine, path, generation) and its Folio membership.
    CREATE TABLE documents (
      id TEXT PRIMARY KEY,
      path TEXT NOT NULL,
      machine_id TEXT NOT NULL,
      location_version INTEGER NOT NULL DEFAULT 1,
      title TEXT,
      added_at INTEGER NOT NULL,
      opened_at INTEGER NOT NULL,
      conversation_at INTEGER,
      body_mtime_ms REAL,
      created_at_ms REAL,
      active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
      pinned INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
      archived_at INTEGER,
      expires_at INTEGER,
      UNIQUE(machine_id, path)
    );
    CREATE TABLE document_moves (
      id TEXT PRIMARY KEY, document_id TEXT NOT NULL UNIQUE, source TEXT NOT NULL UNIQUE,
      target TEXT NOT NULL UNIQUE, dev INTEGER NOT NULL, ino INTEGER NOT NULL
    );

    -- Versions.
    CREATE TABLE body_revisions (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
      revision TEXT NOT NULL, parent TEXT, author TEXT, saved_at INTEGER NOT NULL,
      body TEXT NOT NULL, turn TEXT, published INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX body_revision_document ON body_revisions(document_id, seq);

    -- Conversations, their image evidence, and operation receipts.
    CREATE TABLE annotation_events (
      document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
      seq INTEGER NOT NULL,
      id TEXT NOT NULL UNIQUE,
      type TEXT NOT NULL,
      actor TEXT NOT NULL,
      created_at TEXT NOT NULL,
      thread_id TEXT,
      target_id TEXT,
      body TEXT,
      anchor_json TEXT,
      through_seq INTEGER,
      body_revision TEXT,
      payload_json TEXT NOT NULL,
      PRIMARY KEY (document_id, seq)
    );
    CREATE INDEX annotation_events_thread ON annotation_events(document_id, thread_id, seq);
    CREATE INDEX annotation_events_target ON annotation_events(document_id, target_id, seq);
    CREATE TABLE visual_evidence (
      document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
      hash TEXT NOT NULL, png BLOB NOT NULL, PRIMARY KEY(document_id, hash)
    );
    CREATE TABLE mutations (
      document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
      operation_id TEXT NOT NULL,
      payload_hash TEXT NOT NULL,
      result_json TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (document_id, operation_id)
    );
    CREATE TABLE package_import_receipts (
      fingerprint TEXT PRIMARY KEY,
      document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
      created_at INTEGER NOT NULL
    );

    -- Progress: handled by an agent, seen by the reader, changes reviewed.
    CREATE TABLE acknowledgements (
      document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
      consumer TEXT NOT NULL,
      actor TEXT NOT NULL,
      cursor TEXT NOT NULL,
      through_seq INTEGER NOT NULL,
      body_revision TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      observation_order INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (document_id, consumer)
    );
    CREATE TABLE review_observations (
      cursor TEXT PRIMARY KEY,
      document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
      consumer TEXT NOT NULL,
      through_seq INTEGER NOT NULL,
      body_revision TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      observation_order INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX review_observations_expiry ON review_observations(created_at);
    CREATE TABLE observation_clock (id INTEGER PRIMARY KEY CHECK(id=1), value INTEGER NOT NULL);
    INSERT INTO observation_clock VALUES (1, 0);
    CREATE TABLE agent_continuations (
      cursor TEXT PRIMARY KEY,
      document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
      payload_json TEXT NOT NULL, created_at INTEGER NOT NULL
    );
    CREATE INDEX agent_continuations_expiry ON agent_continuations(created_at);
    CREATE TABLE document_seen (
      document_id TEXT PRIMARY KEY REFERENCES documents(id) ON DELETE CASCADE,
      body_revision TEXT NOT NULL, body_seq INTEGER NOT NULL, thread_seq INTEGER NOT NULL
    );
    CREATE TABLE body_reviews (
      document_id TEXT PRIMARY KEY REFERENCES documents(id) ON DELETE CASCADE,
      reviewed_seq INTEGER NOT NULL
    );
    CREATE TABLE document_body_activity (
      document_id TEXT PRIMARY KEY REFERENCES documents(id) ON DELETE CASCADE,
      other_seq INTEGER NOT NULL
    );

    -- Participants and the one place each receives.
    CREATE TABLE identities (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, name_source TEXT NOT NULL CHECK(name_source IN ('agent','human')),
      icon TEXT NOT NULL, color_slot INTEGER NOT NULL, kind TEXT NOT NULL DEFAULT 'agent' CHECK(kind IN ('agent','human')),
      created_at INTEGER NOT NULL, last_seen_at INTEGER
    );
    CREATE TABLE endpoints (
      participant_id TEXT PRIMARY KEY,
      receiver_id TEXT UNIQUE,
      host_id TEXT,
      owner TEXT
    );
    CREATE TABLE retired_role_sessions (session_id TEXT PRIMARY KEY);

    -- Go: registrations link a participant to a document. Their invitation and
    -- availability columns, and the tables after them, are working state that
    -- the conversion does not carry.
    CREATE TABLE registrations (
      document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
      participant_id TEXT NOT NULL,
      label TEXT,
      invitation_id TEXT,
      availability TEXT,
      PRIMARY KEY (document_id, participant_id)
    );
    CREATE TABLE host_turn_signals (id TEXT PRIMARY KEY, operation_id TEXT UNIQUE NOT NULL, payload TEXT NOT NULL);
    -- Go reads only unsettled invitations; settled ones accumulate as receipts.
    CREATE INDEX host_turn_signals_state ON host_turn_signals(json_extract(payload, '$.state'));
    CREATE TABLE host_turn_meta (id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL);
    INSERT INTO host_turn_meta VALUES (1, 0);
    CREATE TABLE turn_handoffs (id TEXT PRIMARY KEY, expires_at INTEGER NOT NULL, payload TEXT NOT NULL);

    -- Reader views, under IDs the client mints.
    CREATE TABLE reader_views (
      id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK(kind IN ('document','folio')),
      document_id TEXT REFERENCES documents(id) ON DELETE CASCADE,
      verifier TEXT NOT NULL, created_at INTEGER NOT NULL, target TEXT,
      CHECK ((kind = 'document') = (document_id IS NOT NULL))
    );
    -- location_version: the locator generation the draft's base came from, so a draft never lands in a
    -- newly chosen file after a relink. NULL for a draft carried from before the rebuild.
    CREATE TABLE reader_drafts (
      view_id TEXT PRIMARY KEY REFERENCES reader_views(id) ON DELETE CASCADE,
      body TEXT NOT NULL, base_revision TEXT NOT NULL, scroll REAL NOT NULL, updated_at INTEGER NOT NULL,
      location_version INTEGER
    );
    CREATE TABLE reader_positions (view_id TEXT PRIMARY KEY REFERENCES reader_views(id) ON DELETE CASCADE, scroll REAL NOT NULL);
    CREATE TABLE reader_table_layouts (view_id TEXT PRIMARY KEY REFERENCES reader_views(id) ON DELETE CASCADE, layouts TEXT NOT NULL);
    CREATE TABLE reader_zoom (view_id TEXT PRIMARY KEY REFERENCES reader_views(id) ON DELETE CASCADE, zoom REAL NOT NULL);

    -- Paseo chat feedback: prepared messages and their delivery states.
    CREATE TABLE chat_drafts (scope TEXT NOT NULL, id TEXT NOT NULL, payload TEXT NOT NULL, ordinal INTEGER PRIMARY KEY AUTOINCREMENT, UNIQUE(scope, id));
    CREATE TABLE chat_submissions (scope TEXT PRIMARY KEY, id TEXT NOT NULL, payload TEXT NOT NULL);
    CREATE TABLE chat_local_batches (scope TEXT NOT NULL, id TEXT NOT NULL, payload TEXT NOT NULL, PRIMARY KEY(scope, id));
    CREATE TABLE chat_removed_drafts (scope TEXT NOT NULL, id TEXT NOT NULL, PRIMARY KEY(scope, id));
    CREATE TABLE chat_deleted (scope TEXT PRIMARY KEY);
    CREATE TABLE chat_accepted_drafts (scope TEXT NOT NULL, id TEXT NOT NULL, PRIMARY KEY(scope, id));
  `;

/** Each table and index a store defines, with its stored definition, whitespace collapsed. */
function definitions(db: Database): Map<string, string> {
  return new Map(db.query<{ type: string; name: string; sql: string | null }, []>("SELECT type, name, sql FROM sqlite_master WHERE name NOT GLOB 'sqlite_*' ORDER BY type, name").all()
    .map(({ type, name, sql }) => [`${type} ${name}`, (sql ?? "").replace(/\s+/g, " ").trim()]));
}

/** The format of a store to convert: 0, from before the rebuild, or 2, 3 or 4, from the rebuild's earlier formats. */
function sourceFormat(db: Database): 0 | 2 | 3 | 4 {
  const format = Number(db.query("PRAGMA user_version").values()[0]?.[0]);
  if (format === 0) return 0;
  if (format !== 2 && format !== 3 && format !== 4) refuse("not_old_store", "Expected a tether.sqlite database from an earlier version.");
  // Each later format is format 2 plus its additions, which no later change edits.
  const expected = withDatabase(new Database(":memory:"), fresh => {
    fresh.exec(formatTwoSchema);
    if (format >= 3) addFormatThree(fresh);
    if (format >= 4) addFormatFour(fresh);
    return definitions(fresh);
  });
  const actual = definitions(db);
  const unknown = [...new Set([...expected.keys(), ...actual.keys()])].filter(name => expected.get(name) !== actual.get(name)).sort();
  if (unknown.length) throw new Refusal({ ok: false, error: "unknown_schema", unknown });
  return format;
}

/** Format 2, 3 or 4 to the current format's tables: the copied store gains the later formats' tables, and every row it held stays as it was. */
function addTables(source: Database, target: Database, format: 2 | 3 | 4, progress: Progress) {
  const tables = source.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='table' AND name NOT GLOB 'sqlite_*' ORDER BY name").all().map(({ name }) => name);
  const count = (db: Database) => Object.fromEntries(tables.map(table => [`rows.${table}`, rowCount(db, table)]));
  const before = count(source);
  if (format === 2) addFormatThree(target);
  if (format !== 4) addFormatFour(target);
  target.exec(`PRAGMA user_version = ${STORE_FORMAT}`);
  progress.step = "counts";
  const after = Object.fromEntries(target.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='table' AND name NOT GLOB 'sqlite_*'").all()
    .map(({ name }) => [`rows.${name}`, rowCount(target, name)]));
  // The later formats' tables start empty.
  for (const key of Object.keys(after)) before[key] ??= 0;
  const counts = Object.fromEntries(Object.keys(before).sort().map(key => [key, { before: before[key]!, after: after[key]! }]));
  const differences = compareCounts(before, after);
  if (differences.length) throw new Refusal({ ok: false, error: "counts_differ", message: `Conversion checks differ: ${differences.join(", ")}.`, counts });
  return { counts, notCarried: {}, notes: [] as string[] };
}

/**
 * Format 5: Tether's annotation event type "comment" becomes "note", in each event's `type` column
 * and its payload's `type`; nothing else in the store is touched. Checked against the backup apart
 * from the UPDATE: every event row, keyed by document and sequence from each side on its own, must
 * equal the backup's in every column once only those two type values are mapped, and each row's
 * column must name the same type as its payload.
 */
function renameNotes(source: Database, target: Database): { counts: Pairs; byType: { before: Record<string, number>; after: Record<string, number> } } {
  target.exec(`UPDATE annotation_events SET type='note', payload_json=json_set(payload_json,'$.type','note') WHERE type='comment'`);
  const columns = target.query<{ name: string }, []>("PRAGMA table_info(annotation_events)").all().map(column => column.name);
  const hasEvents = !!source.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='annotation_events'").get();
  const renamed = (type: unknown) => type === "comment" ? "note" : type;
  const read = (db: Database, map: boolean) => new Map(db.query<Row, []>(`SELECT ${columns.join(",")} FROM annotation_events ORDER BY document_id, seq`).all().map(row => {
    const payload = JSON.parse(String(row.payload_json));
    const value: Record<string, unknown> = { ...row, payload_json: map ? { ...payload, type: renamed(payload.type) } : payload, type: map ? renamed(row.type) : row.type };
    return [`${row.document_id}:${row.seq}`, value] as const;
  }));
  const old = hasEvents ? read(source, false) : new Map(), expected = hasEvents ? read(source, true) : new Map(), now = read(target, false);
  const differing = [...new Set([...expected.keys(), ...now.keys()])].filter(key => !Bun.deepEquals(expected.get(key), now.get(key), true)).sort();
  // Every converted event's column names the same type as its payload.
  const disagreeing = [...now].filter(([, row]) => row.type !== (row.payload_json as { type?: unknown }).type).map(([key]) => key).sort();
  const tally = (rows: Map<string, Record<string, unknown>>) => {
    const byType: Record<string, number> = {};
    for (const row of rows.values()) byType[String(row.type)] = (byType[String(row.type)] ?? 0) + 1;
    return byType;
  };
  const byType = { before: tally(old), after: tally(now) };
  const left = [...now.values()].filter(row => row.type === "comment" || (row.payload_json as { type?: unknown }).type === "comment").length;
  const counts = { "events.renamedToNote": { before: byType.before.comment ?? 0, after: byType.after.note ?? 0 }, "events.namingComment": { before: 0, after: left } };
  const failing = [...differing.map(key => `annotation_events ${key}`), ...disagreeing.map(key => `annotation_events ${key} type`), ...Object.entries(counts).filter(([, pair]) => pair.before !== pair.after).map(([key]) => key)];
  if (failing.length) throw new Refusal({ ok: false, error: "counts_differ", message: `Conversion checks differ: ${failing.join(", ")}.`, counts });
  return { counts, byType };
}

/**
 * Format 5's preference: the note text size, stored as `commentTextSize`, becomes `noteTextSize`
 * (a value already under the new name wins). Checked apart from the change: the parsed result
 * equals the original with only that key renamed. Bytes that aren't a JSON object, or that lack
 * the old key, are carried unchanged.
 */
export function renamePreference(bytes: Buffer): { bytes: Buffer; renamed: number } {
  let value: unknown;
  try { value = JSON.parse(bytes.toString("utf8")); } catch { return { bytes, renamed: 0 }; }
  if (!value || typeof value !== "object" || Array.isArray(value) || !("commentTextSize" in value)) return { bytes, renamed: 0 };
  const { commentTextSize, ...rest } = value as Record<string, unknown>;
  const output = Buffer.from(JSON.stringify({ ...rest, noteTextSize: rest.noteTextSize ?? commentTextSize }));
  const expected = { ...(value as Record<string, unknown>) };
  expected.noteTextSize = expected.noteTextSize ?? expected.commentTextSize;
  delete expected.commentTextSize;
  if (!Bun.deepEquals(JSON.parse(output.toString("utf8")), expected, true)) {
    throw new Refusal({ ok: false, error: "counts_differ", message: "Conversion checks differ: preferences.json.", counts: {} });
  }
  return { bytes: output, renamed: 1 };
}

/**
 * The versions the retention rule keeps, computed in SQL apart from the pruning code, so the
 * conversion checks one against the other. Pointers: each document's last read; each agent's
 * acknowledged version; each unexpired review shown to an agent after its acknowledgement, and each
 * unsettled Go; each version a reader view was served. A hash names its latest stored copy, and a
 * pointer to no stored version points at nothing. Kept: from a document's oldest pointer (else its
 * latest version) onward, each version whose next has another author, each pointed-at version,
 * each reader save that respelled the version it replaced (its baseline differs from that body)
 * and the version it replaced, and the latest. A table the store lacks holds no pointers.
 */
function selectVersions(db: Database, now: number): { kept: number[]; pointed: number[]; latest: number[] } {
  const has = (table: string) => !!db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);
  const seqs = (sql: string) => db.query<{ seq: number | bigint }, [number]>(sql).all(now - REVIEW_CURSOR_LIFETIME_MS).map(row => Number(row.seq));
  const latestOf = (document: string, revision: string) => `(SELECT MAX(r.seq) FROM body_revisions r WHERE r.document_id=${document} AND r.revision=${revision})`;
  const sources = [
    ...has("body_reviews") ? ["SELECT document_id, reviewed_seq AS seq FROM body_reviews"] : [],
    ...has("acknowledgements") ? [`SELECT a.document_id, ${latestOf("a.document_id", "a.body_revision")} FROM acknowledgements a`] : [],
    ...has("review_observations") ? [`SELECT o.document_id, ${latestOf("o.document_id", "o.body_revision")}
      FROM review_observations o LEFT JOIN acknowledgements a ON a.document_id=o.document_id AND a.consumer=o.consumer
      WHERE o.created_at>=?1 AND (a.consumer IS NULL OR o.observation_order>a.observation_order)`] : [],
    ...has("host_turn_signals") ? [`SELECT json_extract(g.payload,'$.documentId'), ${latestOf("json_extract(g.payload,'$.documentId')", "json_extract(g.payload,'$.seen.bodyRevision')")}
      FROM host_turn_signals g WHERE ${unsettledSql("g.payload")}`] : [],
    ...has("reader_served") ? ["SELECT v.document_id, s.seq FROM reader_served s JOIN reader_views v ON v.id=s.view_id"] : [],
  ];
  const pointers = `pointers AS (SELECT p.document_id, p.seq FROM (${sources.length ? sources.join(" UNION ") : "SELECT NULL AS document_id, NULL AS seq WHERE 0"}) p
      JOIN body_revisions v ON v.seq=p.seq AND v.document_id=p.document_id)`;
  const baseline = has("body_baselines") ? "(SELECT b.baseline FROM body_baselines b WHERE b.seq=r.seq)" : "NULL";
  return {
    kept: seqs(`WITH ${pointers},
      floors AS (SELECT document_id, MIN(seq) AS floor FROM pointers GROUP BY document_id),
      ordered AS (SELECT r.seq, r.document_id, r.author, LEAD(r.seq) OVER w AS next_seq, LEAD(r.author) OVER w AS next_author,
        MAX(r.seq) OVER (PARTITION BY r.document_id) AS latest,
        (${baseline} IS NOT NULL AND ${baseline} IS NOT LAG(r.body) OVER w) AS respelled
        FROM body_revisions r WINDOW w AS (PARTITION BY r.document_id ORDER BY r.seq)),
      flagged AS (SELECT *, LEAD(respelled) OVER (PARTITION BY document_id ORDER BY seq) AS next_respelled FROM ordered)
      SELECT o.seq FROM flagged o LEFT JOIN floors f ON f.document_id=o.document_id
      WHERE o.seq>=COALESCE(f.floor, o.latest)
        AND (o.next_seq IS NULL OR o.next_author IS NOT o.author OR o.respelled OR o.next_respelled OR o.seq IN (SELECT seq FROM pointers))
      ORDER BY o.seq`),
    pointed: seqs(`WITH ${pointers} SELECT DISTINCT seq FROM pointers ORDER BY seq`),
    latest: seqs("SELECT MAX(seq) AS seq FROM body_revisions WHERE ?1=?1 GROUP BY document_id ORDER BY seq"),
  };
}

/**
 * A store from before the rebuild, as the selection reads it: its versions and pointers taken from
 * the backup's own tables, with review order as the conversion maps it (an observation's order, or
 * its row number; an acknowledgement's order, or its observation's). The converted copy isn't read.
 */
function legacySelection(source: Database, schema: Schema): Database {
  const db = new Database(":memory:");
  db.exec(`CREATE TABLE body_revisions (seq INTEGER PRIMARY KEY, document_id TEXT, revision TEXT, author TEXT, body TEXT);
    CREATE TABLE body_reviews (document_id TEXT, reviewed_seq INTEGER);
    CREATE TABLE acknowledgements (document_id TEXT, consumer TEXT, body_revision TEXT, observation_order INTEGER);
    CREATE TABLE review_observations (document_id TEXT, consumer TEXT, body_revision TEXT, created_at INTEGER, observation_order INTEGER);`);
  const column = (table: string, name: string) => schema.get(table)?.has(name) ? name : `NULL AS ${name}`;
  const copy = (table: string, columns: string[]) => {
    if (!schema.has(table)) return;
    const insert = db.query(`INSERT INTO ${table} VALUES (${columns.map(() => "?").join(",")})`);
    for (const row of source.query<Row, []>(`SELECT ${columns.map(name => column(table, name)).join(",")} FROM ${table}`).iterate()) insert.run(...columns.map(name => row[name] ?? null));
  };
  copy("body_revisions", ["seq", "document_id", "revision", "author", "body"]);
  copy("body_reviews", ["document_id", "reviewed_seq"]);
  const orders = new Map<string, SQLQueryBindings>();
  if (schema.has("review_observations")) {
    const insert = db.query("INSERT INTO review_observations VALUES (?,?,?,?,?)");
    for (const row of source.query<Row, []>(`SELECT rowid AS legacy_rowid, cursor, document_id, consumer, body_revision, created_at, ${column("review_observations", "observation_order")} FROM review_observations`).iterate()) {
      const order = row.observation_order || row.legacy_rowid;
      orders.set(String(row.cursor), order);
      insert.run(row.document_id, row.consumer, row.body_revision, row.created_at, order);
    }
  }
  if (schema.has("acknowledgements")) {
    const insert = db.query("INSERT INTO acknowledgements VALUES (?,?,?,?)");
    for (const row of source.query<Row, []>(`SELECT document_id, consumer, body_revision, cursor, ${column("acknowledgements", "observation_order")} FROM acknowledgements`).iterate()) {
      insert.run(row.document_id, row.consumer, row.body_revision, row.observation_order || orders.get(String(row.cursor)) || 0);
    }
  }
  return db;
}

/** Each listed version's body hash. */
function bodyHashes(db: Database, seqs: number[]): Map<number, string> {
  const body = db.query<{ body: string }, [number]>("SELECT body FROM body_revisions WHERE seq=?");
  return new Map(seqs.flatMap(seq => { const row = body.get(seq); return row ? [[seq, digest(row.body)] as const] : []; }));
}

/**
 * Apply the retention rule to the converted copy with the service's own pruning, then check it:
 * every other table keeps its rows, the versions kept equal the independent selection, and every
 * pointed-at and latest version is present with the same body.
 */
function applyRetention(target: Database, selection: { kept: number[]; pointed: number[]; latest: number[] }, hashes: Map<number, string>, now: number) {
  const tables = target.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='table' AND name NOT GLOB 'sqlite_*' AND name NOT IN ('body_revisions','body_baselines') ORDER BY name").all().map(({ name }) => name);
  const count = () => Object.fromEntries(tables.map(table => [`rows.${table}`, rowCount(target, table)]));
  const before = count(), versionsBefore = rowCount(target, "body_revisions");
  target.transaction(() => {
    const revisions = new BodyRevisions(target);
    for (const { document_id } of target.query<{ document_id: string }, []>("SELECT DISTINCT document_id FROM body_revisions").all()) revisions.prune(document_id, now);
  })();
  const after = count();
  const differences = compareCounts(before, after);
  if (differences.length) throw new Refusal({ ok: false, error: "counts_differ", message: `Retention changed other tables: ${differences.join(", ")}.`,
    counts: Object.fromEntries(Object.keys(before).map(key => [key, { before: before[key]!, after: after[key]! }])) });
  const kept = target.query<{ seq: number }, []>("SELECT seq FROM body_revisions ORDER BY seq").all().map(row => row.seq);
  const keptSet = new Set(kept), expected = new Set(selection.kept);
  const final = bodyHashes(target, [...hashes.keys()]);
  const missing = selection.kept.filter(seq => !keptSet.has(seq)), unexpected = kept.filter(seq => !expected.has(seq));
  const changed = [...hashes].filter(([seq, hash]) => final.get(seq) !== hash).map(([seq]) => seq);
  if (missing.length || unexpected.length || changed.length) throw new Refusal({ ok: false, error: "versions_differ",
    message: "The versions kept differ from the retention rule's selection.", missing, unexpected, changed });
  return { before: versionsBefore, after: kept.length, pointed: selection.pointed.length, latest: selection.latest.length,
    baselines: rowCount(target, "body_baselines") };
}

function fileInfo(path: string) {
  return lstatSync(path, { throwIfNoEntry: false });
}

function parseBackupJson(text: string, message: string): unknown {
  try { return JSON.parse(text); }
  catch { return refuse("invalid_backup", message); }
}

function readBackup(directory: string): Map<string, Buffer> {
  const path = join(directory, "manifest.json");
  if (!fileInfo(path)?.isFile()) refuse("invalid_backup", "Invalid backup manifest.");
  const manifest = parseBackupJson(readFileSync(path, "utf8"), "Invalid backup manifest.") as
    { format?: unknown; files?: Record<string, unknown> } | null;
  if (manifest?.format !== "tether-backup-v1" && manifest?.format !== "tether-backup-v2" || !manifest?.files || typeof manifest.files !== "object"
    || Array.isArray(manifest!.files) || !Object.hasOwn(manifest!.files, databaseName)) {
    refuse("invalid_backup", "Invalid backup manifest.");
  }
  const files = new Map<string, Buffer>();
  for (const name of Object.keys(manifest!.files!).sort()) {
    if (name.includes("..") || !(name === databaseName || stateFiles.includes(name) || managedDocument(name))) {
      refuse("invalid_backup", "Invalid backup file path.");
    }
    const path = join(directory, name);
    if (!fileInfo(path)?.isFile()) refuse("invalid_backup", "Backup files must be regular files.");
    const data = readFileSync(path);
    if (digest(data) !== manifest!.files![name]) refuse("invalid_backup", `Backup checksum mismatch: ${name}.`);
    files.set(name, data);
  }
  return files;
}

function writeBackupFile(directory: string, name: string, bytes: Uint8Array | string): void {
  const path = join(directory, name);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, bytes, { flag: "wx", mode: 0o600 });
}

function writeManifest(directory: string, format: "tether-backup-v1" | "tether-backup-v2", files: Record<string, string>): void {
  writeBackupFile(directory, "manifest.json", JSON.stringify({ format, files }, null, 2) + "\n");
}

function withDatabase<T>(db: Database, action: (db: Database) => T): T {
  try { return action(db); }
  finally { db.close(); }
}

const sqliteParts = [databaseName, databaseName + "-wal"];
const sqliteSidecars = ["-wal", "-shm"];
const observedFiles = [...discardedFiles, ...sqliteParts];
const beforeConversion = databaseName + ".before-conversion";
const walBeforeConversion = databaseName + "-wal.before-conversion";
const notPutBack = "The conversion could not put the old store back, and its files are still in the data folder.";

/** Files an interrupted conversion leaves beside the store: the old store's link and its WAL, moved aside. */
export function conversionLeftovers(directory: string): string[] {
  return (fileInfo(directory) ? readdirSync(directory) : []).filter(name => name.startsWith(beforeConversion) || name === walBeforeConversion).sort();
}

/**
 * Whether an interrupted conversion moved the old store's WAL aside while the old store may still be at its path
 * (its link names the same file, or is gone). Told from the files alone: an open there, even read-only, may start
 * a new WAL that the conversion command can't put the old one back over.
 */
export function walMovedAside(directory: string): boolean {
  return !!fileInfo(join(directory, walBeforeConversion)) && oldStoreInPlace(join(directory, beforeConversion), join(directory, databaseName));
}
const liveSidecars = ["-wal", "-journal"];
const writtenSuffix = ".written-during-conversion";
const writtenDuringPromotion = (kept: string[]) => `Another program wrote to Tether's data while the conversion was replacing it. Nothing was replaced, and the data is as it was before. What that program wrote is kept in the data folder as ${kept.join(" and ")}. Quit every program that uses Tether's data before converting again.`;
const quit = "Quit Tether before converting: tether daemon stop";
const originalCommand = "Run the command exactly as Tether printed it.";

function sourceChanged(): never {
  return refuse("source_changed", "Tether's data changed during the conversion. Quit every Tether service that uses it, then run the command again.");
}

function readStorePart(directory: string, name: string, rechecking = false) {
  const path = join(directory, name);
  const before = fileInfo(path);
  if (!before) return null;
  if (!before.isFile()) {
    if (rechecking) sourceChanged();
    refuse("invalid_backup", `Unsupported state file: ${name}.`);
  }
  let bytes: Buffer;
  try { bytes = readFileSync(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") sourceChanged();
    throw error;
  }
  const after = fileInfo(path);
  if (!after?.isFile() || after.mtimeMs !== before.mtimeMs || after.size !== before.size || bytes.length !== before.size) {
    sourceChanged();
  }
  const checksum = digest(bytes);
  return { bytes, checksum, fingerprint: `${before.size}:${before.mtimeMs}:${checksum}` };
}

function liveBackup(configDir: string, backup: string, progress: Progress): Map<string, string | null> {
  progress.step = "backup";
  const partial = `${backup}.partial-${process.pid}`;
  mkdirSync(partial, { mode: 0o700 });
  try {
    // Opening a WAL database can create its WAL index even in read-only mode.
    const source = join(partial, "source");
    mkdirSync(source, { mode: 0o700 });
    const fingerprints = new Map<string, string | null>();
    for (const name of sqliteParts) {
      const part = readStorePart(configDir, name);
      fingerprints.set(name, part?.fingerprint ?? null);
      if (part) writeBackupFile(source, name, part.bytes);
    }
    if (fingerprints.get(databaseName) === null) sourceChanged();

    const snapshot = join(partial, databaseName);
    const format = withDatabase(new Database(join(source, databaseName), { readonly: true }), db => {
      progress.step = "check";
      const format = sourceFormat(db);
      progress.step = "backup";
      db.query("VACUUM INTO ?").run(snapshot);
      return format;
    });
    rmSync(source, { recursive: true });
    chmodSync(snapshot, 0o600);
    const files: Record<string, string> = { [databaseName]: digest(readFileSync(snapshot)) };
    const documents = join(configDir, "documents");
    const managed = fileInfo(documents) ? readdirSync(documents).map(name => "documents/" + name).filter(managedDocument).sort() : [];
    for (const name of [...stateFiles, ...managed]) {
      const part = readStorePart(configDir, name);
      if (discardedFiles.includes(name)) fingerprints.set(name, part?.fingerprint ?? null);
      if (!part) continue;
      writeBackupFile(partial, name, part.bytes);
      files[name] = part.checksum;
    }
    // A rebuilt store's backup is the backup that release's `tether backup` writes.
    writeManifest(partial, format === 0 ? "tether-backup-v1" : "tether-backup-v2", files);
    renameSync(partial, backup);
    return fingerprints;
  } catch (error) {
    removePartial(partial, progress);
    throw error;
  }
}

function removePartial(partial: string, progress: Progress) {
  try { rmSync(partial, { recursive: true, force: true }); }
  catch (error) {
    progress.step = "cleanup";
    throw error;
  }
}

function convertBackup(directory: string, partial: string, progress: Progress, publish: () => string[], sizeBefore?: number) {
  progress.step = "check";
  const files = readBackup(directory);
  const now = Date.now();
  // Read the exact verified snapshot, isolated from SQLite sidecars beside it.
  const source = Database.deserialize(files.get(databaseName)!, { readonly: true, safeIntegers: true });
  return withDatabase(source, () => {
    const format = sourceFormat(source);
    const schema = format === 0 ? inspectSchema(source) : new Map();
    if (source.query("PRAGMA integrity_check").values()[0]?.[0] !== "ok") {
      refuse("invalid_backup", "Backup database integrity check failed.");
    }

    progress.step = "convert";
    mkdirSync(partial, { mode: 0o700 });
    try {
      const output = join(partial, databaseName), work = join(partial, "work.sqlite");
      if (format !== 0) writeFileSync(work, files.get(databaseName)!, { flag: "wx", mode: 0o600 });
      const result = withDatabase(new Database(work, { safeIntegers: true }), target => {
        target.exec("PRAGMA journal_mode = DELETE");
        target.exec("PRAGMA foreign_keys = ON");
        return target.transaction(() => {
          const result = format !== 0 ? addTables(source, target, format, progress) : (createSchema(target), carryState(source, target, schema, files.get("recent-files.json"), progress));
          if (Number(target.query("PRAGMA user_version").values()[0]?.[0]) !== STORE_FORMAT) throw new Error("Unexpected target format.");
          const notes = renameNotes(source, target);
          Object.assign(result.counts, notes.counts);
          return { ...result, eventsByType: notes.byType };
        })();
      });
      progress.step = "retention";
      const versions = withDatabase(new Database(work), target => {
        target.exec("PRAGMA foreign_keys = ON");
        // Format 4 already follows the retention rule; from it only values change, and every version stays.
        if (format === 4) {
          const stored = rowCount(target, "body_revisions");
          target.query("VACUUM INTO ?").run(output);
          return { before: stored, after: stored, baselines: rowCount(target, "body_baselines") };
        }
        // The selection and the bodies it checks come from the backup, never the converted copy.
        const from = format === 0 ? legacySelection(source, schema) : source;
        const selection = selectVersions(from, now);
        const hashes = bodyHashes(from, [...new Set([...selection.pointed, ...selection.latest])]);
        if (from !== source) from.close();
        const versions = applyRetention(target, selection, hashes, now);
        // Written once, compactly: the space the pruned versions held isn't carried.
        target.query("VACUUM INTO ?").run(output);
        return versions;
      });
      rmSync(work);
      progress.step = "copy";
      chmodSync(output, 0o600);
      const manifest: Record<string, string> = { [databaseName]: digest(readFileSync(output)) };
      let preferenceRenamed = 0;
      for (const [name, original] of files) {
        if (!carriedFiles.includes(name) && !managedDocument(name)) continue;
        const { bytes, renamed } = name === "preferences.json" ? renamePreference(original) : { bytes: original, renamed: 0 };
        preferenceRenamed += renamed;
        writeBackupFile(partial, name, bytes);
        manifest[name] = digest(bytes);
      }
      writeManifest(partial, "tether-backup-v2", manifest);
      progress.step = "replace";
      const size = { before: sizeBefore ?? files.get(databaseName)!.length, after: fileInfo(output)!.size };
      // The only tables retention changes: their rows as the output holds them.
      const { baselines, ...kept } = versions;
      const counts: Pairs = result.counts;
      if (counts["rows.body_revisions"]) counts["rows.body_revisions"].after = kept.after;
      if (counts["rows.body_baselines"]) counts["rows.body_baselines"].after = baselines;
      result.notes.push(...publish());
      const { eventsByType, ...report } = result;
      // What format 5 renamed, for the deploy's evidence: events by type before and after, and the preference key.
      const renamed = { events: eventsByType, "preferences.json commentTextSize→noteTextSize": preferenceRenamed };
      return { ...report, renamed, versions: kept, size };
    } catch (error) {
      removePartial(partial, progress);
      throw error;
    }
  });
}

/**
 * Put the converted database in place of the live one. Until the rename commits, the live files
 * keep their bytes: nothing checkpoints them or changes their journal mode. The live WAL moves
 * aside with the database's link, so it isn't applied to the new file, and moves back if the
 * rename fails. The store is checked against the backup's fingerprints last, just before the rename.
 */
function replaceLiveDatabase(directory: string, partial: string, fingerprints: Map<string, string | null>, progress: Progress): string[] {
  const database = join(directory, databaseName);
  const before = join(directory, beforeConversion);
  const wal = database + "-wal", walAside = join(directory, walBeforeConversion);
  const converted = join(partial, databaseName);
  if (sqliteSidecars.some(suffix => fileInfo(converted + suffix))) throw new Error("Unexpected converted database sidecar.");
  if (fileInfo(walAside)) refuse("leftover_conversion", "An earlier conversion was interrupted, and its files are still in the data folder.");
  linkSync(database, before);
  let walMoved = false, renamed = false;
  try {
    if (fileInfo(wal)) { renameSync(wal, walAside); walMoved = true; }
    const now = (name: string) => readStorePart(directory, name === databaseName + "-wal" && walMoved ? walBeforeConversion : name, true)?.fingerprint ?? null;
    if (observedFiles.some(name => now(name) !== fingerprints.get(name))) sourceChanged();
    // A writer that opened the store since the move leaves its own WAL or journal at the original path.
    const written = () => liveSidecars.some(suffix => fileInfo(database + suffix));
    if (written()) sourceChanged();
    renameSync(converted, database);
    renamed = true;
    // One that opened it in the last instant: put the old store back.
    if (written()) {
      renameSync(database, converted);
      renameSync(before, database);
      sourceChanged();
    }
  } catch (error) {
    // Unless the old store is back at its path, its link is the only name it has: leave everything.
    if (!oldStoreInPlace(before, database)) refuse("leftover_conversion", notPutBack);
    // A log written meanwhile belongs to neither the old store as it was nor the new one, once the
    // WAL moved or the rename ran: keep it under a name of its own, and put the old store's own WAL back.
    const kept: string[] = [];
    if (walMoved || renamed) {
      for (const suffix of liveSidecars) {
        const name = databaseName + suffix, keptName = `${name}${writtenSuffix}-${Date.now()}-${process.pid}`;
        if (!fileInfo(join(directory, name))) continue;
        renameSync(join(directory, name), join(directory, keptName));
        kept.push(keptName);
      }
      if (kept.length) rmSync(database + "-shm", { force: true });
    }
    if (walMoved) renameSync(walAside, wal);
    rmSync(before, { force: true });
    if (kept.length) refuse("leftover_conversion", writtenDuringPromotion(kept));
    throw error;
  }

  // The rename above committed the conversion. A cleanup failure leaves the
  // rollback backup and reports the surviving path with the successful result.
  progress.step = "cleanup";
  const leftovers: string[] = [], notes: string[] = [];
  // The renamed preferences go in place too, when the live file is still the one converted.
  const preferences = join(directory, "preferences.json"), convertedPreferences = join(partial, "preferences.json");
  try {
    const wanted = fileInfo(convertedPreferences) && readFileSync(convertedPreferences);
    const live = wanted && fileInfo(preferences) && readFileSync(preferences);
    if (wanted && live && !live.equals(wanted)) {
      // The staged copy is in the same folder: renaming it over the live file is atomic.
      if (renamePreference(live).bytes.equals(wanted)) renameSync(convertedPreferences, preferences);
      else notes.push(`The data is converted, but preferences.json changed during the conversion and was left as it was. To keep the note text size, rename "commentTextSize" to "noteTextSize" in ${preferences}.`);
    }
  } catch {
    // The database is already converted: never fail the run here. The original file stays readable.
    notes.push(`The data is converted, but preferences.json could not be updated and was left as it was. To keep the note text size, rename "commentTextSize" to "noteTextSize" in ${preferences}.`);
  }
  for (const path of [walAside, database + "-shm", before, ...discardedFiles.map(name => join(directory, name)), partial]) {
    try { rmSync(path, { recursive: path === partial, force: true }); }
    catch { leftovers.push(basename(path)); }
  }
  return [...leftovers.sort().map(name => `Conversion cleanup left ${name}.`), ...notes];
}

/** Whether the old store is at its path: its link is gone (an undone rename moved it back) or names the same file. */
function oldStoreInPlace(before: string, database: string): boolean {
  const flags = { bigint: true, throwIfNoEntry: false } as const;
  const link = lstatSync(before, flags), current = lstatSync(database, flags);
  return !!current && (!link || link.dev === current.dev && link.ino === current.ino);
}

/**
 * A link to the still-live inode can only be from before the atomic rename; so can a WAL moved
 * aside beside it, which goes back in place.
 */
function clearEarlierLink(directory: string): void {
  const names = readdirSync(directory).filter(name => name.startsWith(beforeConversion));
  const walAside = join(directory, walBeforeConversion);
  const movedWal = !!fileInfo(walAside);
  if (!names.length && !movedWal) return;
  const flags = { bigint: true, throwIfNoEntry: false } as const;
  const before = join(directory, beforeConversion);
  const link = lstatSync(before, flags);
  const current = lstatSync(join(directory, databaseName), flags);
  if (names.length !== 1 || names[0] !== beforeConversion || !link?.isFile() || !current?.isFile() ||
    link.dev !== current.dev || link.ino !== current.ino || movedWal && fileInfo(join(directory, databaseName + "-wal"))) {
    refuse("leftover_conversion", "An earlier conversion was interrupted, and its files are still in the data folder.");
  }
  if (movedWal) renameSync(walAside, join(directory, databaseName + "-wal"));
  rmSync(before);
}

async function convertLive(directory: string, progress: Progress) {
  const config = resolveConfig({ configDir: directory });
  if (process.env.TETHER_RUNTIME_DIR === undefined && config.configDir !== resolveConfig().configDir) {
    refuse("runtime_unknown", originalCommand);
  }
  return convertStore(config, progress);
}

/**
 * Converts a profile's store in place: a backup first, then the conversion, checked before it replaces anything.
 * The service's first start on an old store calls this while the launcher that started it holds the startup lock
 * (`startupLocked`); the command takes the lock itself. An error thrown after the backup carries its path as `backup`.
 */
export async function convertStore(config: TetherConfig, progress: Progress, options: { startupLocked?: boolean } = {}) {
  const database = join(config.configDir, databaseName);
  const directoryInfo = fileInfo(config.configDir);
  const realConfig = directoryInfo && realpathSync(config.configDir);
  if (!realConfig || !fileInfo(realConfig)?.isDirectory()) {
    refuse("not_old_store", "Expected a pre-conversion tether.sqlite database.");
  }
  if (pathWithin(realConfig, outputRealPath(config.runtimeDir))) {
    refuse("runtime_unknown", originalCommand);
  }

  const lock = options.startupLocked ? null : await acquireStartupLock(config, { runtimeOnly: true }).catch(error => {
    if (error.code === "writer_busy") refuse("service_running", quit);
    throw error;
  });
  let backup: string | undefined;
  try {
    if ((await statusDaemon(config)).running) refuse("service_running", quit);
    clearEarlierLink(config.configDir);
    if (!fileInfo(database)?.isFile()) refuse("not_old_store", "Expected a pre-conversion tether.sqlite database.");
    const target = join(dirname(config.configDir), `backup-before-conversion-${basename(config.configDir)}-${Date.now()}`);
    const sizeBefore = sqliteParts.reduce((total, name) => total + (fileInfo(join(config.configDir, name))?.size ?? 0), 0);
    const fingerprints = liveBackup(config.configDir, target, progress);
    backup = target;
    const partial = join(config.configDir, `convert-${process.pid}`);
    const result = convertBackup(backup, partial, progress, () => replaceLiveDatabase(config.configDir, partial, fingerprints, progress), sizeBefore);
    return { ok: true as const, source: config.configDir, output: config.configDir, backup, ...result };
  } catch (error) {
    throw backup && error && typeof error === "object" ? Object.assign(error, { backup }) : error;
  } finally {
    await lock?.release();
  }
}

/** Resolve the existing ancestor because the requested output may not exist yet. */
function outputRealPath(output: string): string {
  const suffix: string[] = [];
  let ancestor = output;
  while (!fileInfo(ancestor)) {
    suffix.unshift(basename(ancestor));
    ancestor = dirname(ancestor);
  }
  return join(realpathSync(ancestor), ...suffix);
}

function pathWithin(directory: string, path: string): boolean {
  const offset = relative(directory, path);
  return !offset || (offset !== ".." && !offset.startsWith(".." + sep) && !isAbsolute(offset));
}

function checkOutput(source: string, output: string): void {
  const info = fileInfo(source);
  if (!info?.isDirectory() && !info?.isSymbolicLink()) refuse("invalid_backup", "Invalid backup directory.");
  if (pathWithin(realpathSync(source), outputRealPath(output))) {
    refuse("invalid_backup", "The output folder is inside the backup.");
  }
  if (fileInfo(output)) refuse("usage_output_exists", "The output directory already exists.");
}

const usage = "Usage: convert-store --backup <dir> --output <dir> | --config <dir>";
async function main(args: string[]): Promise<void> {
  const [flag, path, outputFlag, outputPath] = args;
  const isPath = (value: string | undefined): value is string => !!value && !value.startsWith("--");
  const live = args.length === 2 && flag === "--config" && isPath(path);
  const backupMode = args.length === 4 && flag === "--backup" && outputFlag === "--output" && isPath(path) && isPath(outputPath);
  if (!live && !backupMode) {
    console.error(usage);
    process.exitCode = 2;
    return;
  }

  const progress: Progress = { step: "check" };
  try {
    const source = resolve(path!);
    if (live) {
      console.log(JSON.stringify(await convertLive(source, progress)));
    } else {
      const output = resolve(outputPath!);
      checkOutput(source, output);
      const partial = `${output}.partial-${process.pid}`;
      const result = convertBackup(source, partial, progress, () => {
        checkOutput(source, output);
        renameSync(partial, output);
        return [];
      });
      console.log(JSON.stringify({ ok: true, source, output, backup: null, ...result }));
    }
  } catch (error) {
    console.log(JSON.stringify(failureReport(error, progress)));
    process.exitCode = 1;
  }
}

/** What a failed conversion reports: the refusal, or the step an unexpected error stopped at. */
export function failureReport(error: unknown, progress: Progress) {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return error instanceof Refusal ? error.report :
    { ok: false as const, error: "unexpected" as const, step: progress.step,
      code: typeof code === "string" && /^(?:E[A-Z0-9]+|SQLITE_[A-Z0-9_]+)$/.test(code) ? code : null };
}

/** Whether the store is as it was after this failure: every refusal but the one that couldn't put the old store back. */
export function storeIntact(report: ReturnType<typeof failureReport>): boolean {
  return !("message" in report && report.message === notPutBack);
}

/** One sentence on why a conversion failed, for a person. */
export function failureReason(report: ReturnType<typeof failureReport>): string {
  if ("message" in report) return report.message.endsWith(".") ? report.message : `${report.message}.`;
  if (report.error === "unknown_schema") return `The data holds tables or columns this version doesn't know: ${report.unknown.join(", ")}.`;
  return `The conversion stopped unexpectedly at its ${report.step} step${report.code ? ` (${report.code})` : ""}.`;
}

if (import.meta.main) await main(process.argv.slice(2));
