CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE file_machines (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, name_key TEXT NOT NULL UNIQUE,
      qualify_paths INTEGER NOT NULL DEFAULT 0 CHECK(qualify_paths IN (0,1))
    );
CREATE TABLE identities (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, name_source TEXT NOT NULL CHECK(name_source IN ('agent','human')),
      icon TEXT NOT NULL, color_slot INTEGER NOT NULL, kind TEXT NOT NULL DEFAULT 'agent' CHECK(kind IN ('agent','human')),
      created_at INTEGER NOT NULL, last_seen_at INTEGER);
CREATE TABLE role_receivers (role_id TEXT PRIMARY KEY, session_id TEXT UNIQUE NOT NULL);
CREATE TABLE retired_role_sessions (session_id TEXT PRIMARY KEY);
CREATE TABLE documents (
        id TEXT PRIMARY KEY,
        path TEXT NOT NULL,
        machine_id TEXT NOT NULL DEFAULT 'e4816779-ddaa-4ab8-a709-d9944e220737',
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
        UNIQUE(machine_id,path)
      );
CREATE TABLE visual_evidence (document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE, hash TEXT NOT NULL, png BLOB NOT NULL, PRIMARY KEY(document_id,hash));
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
CREATE TABLE acknowledgements (
        document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
        consumer TEXT NOT NULL,
        actor TEXT NOT NULL,
        cursor TEXT NOT NULL,
        through_seq INTEGER NOT NULL,
        body_revision TEXT NOT NULL,
        updated_at INTEGER NOT NULL, observation_order INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (document_id, consumer)
      );
CREATE TABLE review_observations (
        cursor TEXT PRIMARY KEY,
        document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
        consumer TEXT NOT NULL,
        through_seq INTEGER NOT NULL,
        body_revision TEXT NOT NULL,
        created_at INTEGER NOT NULL
      , observation_order INTEGER NOT NULL DEFAULT 0);
CREATE TABLE mutations (
        document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
        operation_id TEXT NOT NULL,
        payload_hash TEXT NOT NULL,
        result_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (document_id, operation_id)
      );
CREATE TABLE reader_state (
        document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
        consumer TEXT NOT NULL,
        value_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (document_id, consumer)
      );
CREATE TABLE observation_clock (id INTEGER PRIMARY KEY CHECK(id=1), value INTEGER NOT NULL);
CREATE INDEX review_observations_expiry ON review_observations(created_at);
CREATE INDEX annotation_events_target ON annotation_events(document_id,target_id,seq);
CREATE TABLE agent_continuations (cursor TEXT PRIMARY KEY, document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE, payload_json TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE INDEX agent_continuations_expiry ON agent_continuations(created_at);
CREATE TABLE body_revisions (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
        revision TEXT NOT NULL, parent TEXT, author TEXT, saved_at INTEGER NOT NULL,
        body TEXT NOT NULL, turn TEXT, published INTEGER NOT NULL DEFAULT 0
      );
CREATE INDEX body_revision_document ON body_revisions(document_id, seq);
CREATE TABLE body_reviews (
        document_id TEXT PRIMARY KEY REFERENCES documents(id) ON DELETE CASCADE,
        reviewed_seq INTEGER NOT NULL
      );
CREATE TABLE document_body_activity (
        document_id TEXT PRIMARY KEY REFERENCES documents(id) ON DELETE CASCADE,
        other_seq INTEGER NOT NULL
      );
CREATE TABLE document_seen (
      document_id TEXT PRIMARY KEY REFERENCES documents(id) ON DELETE CASCADE,
      body_revision TEXT NOT NULL, body_seq INTEGER NOT NULL, thread_seq INTEGER NOT NULL
    );
CREATE TABLE document_moves (
      id TEXT PRIMARY KEY, document_id TEXT NOT NULL UNIQUE, source TEXT NOT NULL UNIQUE,
      target TEXT NOT NULL UNIQUE, dev INTEGER NOT NULL, ino INTEGER NOT NULL
    );
CREATE TABLE reader_views (
      id TEXT PRIMARY KEY, kind TEXT NOT NULL, path TEXT, verifier TEXT NOT NULL,
      created_at INTEGER NOT NULL, target TEXT
    );
CREATE TABLE reader_drafts (
      view_id TEXT PRIMARY KEY REFERENCES reader_views(id) ON DELETE CASCADE,
      body TEXT NOT NULL, base_revision TEXT NOT NULL, scroll REAL NOT NULL, updated_at INTEGER NOT NULL
    );
CREATE TABLE reader_positions (
      view_id TEXT PRIMARY KEY REFERENCES reader_views(id) ON DELETE CASCADE, scroll REAL NOT NULL
    );
CREATE TABLE reader_table_layouts (
      view_id TEXT PRIMARY KEY REFERENCES reader_views(id) ON DELETE CASCADE, layouts TEXT NOT NULL
    );
CREATE TABLE reader_zoom (
      view_id TEXT PRIMARY KEY REFERENCES reader_views(id) ON DELETE CASCADE, zoom REAL NOT NULL
    );
CREATE TABLE chat_drafts(scope TEXT NOT NULL,id TEXT NOT NULL,payload TEXT NOT NULL,ordinal INTEGER PRIMARY KEY AUTOINCREMENT,UNIQUE(scope,id));
CREATE TABLE chat_submissions(scope TEXT PRIMARY KEY,id TEXT NOT NULL,payload TEXT NOT NULL);
CREATE TABLE chat_local_batches(scope TEXT NOT NULL,id TEXT NOT NULL,payload TEXT NOT NULL,PRIMARY KEY(scope,id));
CREATE TABLE chat_removed_drafts(scope TEXT NOT NULL,id TEXT NOT NULL,PRIMARY KEY(scope,id));
CREATE TABLE chat_deleted(scope TEXT PRIMARY KEY);
CREATE TABLE chat_accepted_drafts(scope TEXT NOT NULL,id TEXT NOT NULL,PRIMARY KEY(scope,id));
CREATE TABLE turn_registrations (
      path TEXT NOT NULL, agent_id TEXT NOT NULL, payload TEXT NOT NULL, PRIMARY KEY(path,agent_id));
CREATE TABLE turn_signals (id TEXT PRIMARY KEY, payload TEXT NOT NULL);
CREATE TABLE host_turn_subscriptions (id TEXT PRIMARY KEY, payload TEXT NOT NULL);
CREATE TABLE host_turn_signals (id TEXT PRIMARY KEY, operation_id TEXT UNIQUE NOT NULL, payload TEXT NOT NULL);
CREATE TABLE host_turn_behaviors (id TEXT PRIMARY KEY, behavior TEXT NOT NULL);
CREATE TABLE host_turn_meta (id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL);
CREATE TABLE turn_handoffs (id TEXT PRIMARY KEY, expires_at INTEGER NOT NULL, payload TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS chat_probe_drafts(scope TEXT NOT NULL, id TEXT NOT NULL, quote TEXT NOT NULL, feedback TEXT NOT NULL, ordinal INTEGER PRIMARY KEY AUTOINCREMENT, UNIQUE(scope,id));
CREATE TABLE IF NOT EXISTS chat_probe_submissions(scope TEXT PRIMARY KEY, id TEXT NOT NULL, payload TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS package_import_receipts (
    fingerprint TEXT PRIMARY KEY, path TEXT NOT NULL, document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE, created_at INTEGER NOT NULL
  );
CREATE TABLE IF NOT EXISTS owner_password (
      id INTEGER PRIMARY KEY CHECK(id=1), verifier TEXT NOT NULL,
      failures INTEGER NOT NULL DEFAULT 0, retry_at INTEGER NOT NULL DEFAULT 0
    );
CREATE TABLE IF NOT EXISTS setup_attempts (
      id TEXT PRIMARY KEY, answers TEXT NOT NULL, created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL, phase TEXT NOT NULL, report TEXT, contact TEXT
    );
ALTER TABLE setup_attempts ADD COLUMN verification TEXT;
CREATE TABLE IF NOT EXISTS shared_state (key TEXT PRIMARY KEY,value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS shared_clients (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('browser','agent','connector')),
      machine_id TEXT, token_hash TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL, revoked_at INTEGER
    );
CREATE TABLE IF NOT EXISTS ceremonies (namespace TEXT NOT NULL,id TEXT NOT NULL,value TEXT NOT NULL,PRIMARY KEY(namespace,id));
