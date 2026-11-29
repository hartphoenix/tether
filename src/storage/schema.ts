import type { Database } from "bun:sqlite";

/**
 * The private store's one schema. A store written by Tether 0.1.5 or earlier
 * has `user_version` 0, one from the first rebuild has 2 and one from the second
 * has 3; each is converted once by `scripts/convert-store.ts`, which builds its
 * output with this file too.
 */
/**
 * 5: format 4's tables, with the stored event type "comment" renamed "note" in `annotation_events`
 * (its `type` column and its payload's `type`). The conversion does the renaming; no table changes.
 */
export const STORE_FORMAT = 5;

export function createSchema(db: Database): void {
  db.exec(`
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
  `);
  addFormatThree(db);
  addFormatFour(db);
  db.exec(`PRAGMA user_version = ${STORE_FORMAT}`);
}

/** Format 3's addition to format 2. The conversion adds it to a format-2 store, and carries nothing else. */
export function addFormatThree(db: Database): void {
  db.exec(`
    -- The text a reader save would have had with no edit: lines that differ only from it are respellings.
    CREATE TABLE body_baselines (
      seq INTEGER PRIMARY KEY REFERENCES body_revisions(seq) ON DELETE CASCADE,
      baseline TEXT NOT NULL
    );
    -- How far each agent was shown a thread by reading it whole, and how far it acknowledged that.
    CREATE TABLE thread_views (
      document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
      consumer TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      shown_seq INTEGER NOT NULL,
      acknowledged_seq INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (document_id, consumer, thread_id)
    );
  `);
}

/** Format 4's addition to format 3. The conversion adds it to a format-3 store. */
export function addFormatFour(db: Database): void {
  db.exec(`
    -- The changes the human marked seen in the review of what changed since his last read,
    -- as editor steps over that version. They go when his last read moves.
    CREATE TABLE review_marks (
      document_id TEXT PRIMARY KEY REFERENCES documents(id) ON DELETE CASCADE,
      marks TEXT NOT NULL
    );
    -- The versions each reader view was served, each kept until the human's last read reaches it.
    CREATE TABLE reader_served (
      view_id TEXT NOT NULL REFERENCES reader_views(id) ON DELETE CASCADE,
      seq INTEGER NOT NULL,
      PRIMARY KEY (view_id, seq)
    );
    -- Each view's thread drawer: open or closed, its scroll and the selected thread.
    CREATE TABLE reader_drawers (
      view_id TEXT PRIMARY KEY REFERENCES reader_views(id) ON DELETE CASCADE,
      open INTEGER NOT NULL CHECK (open IN (0, 1)), scroll REAL NOT NULL, thread TEXT
    );
  `);
}
