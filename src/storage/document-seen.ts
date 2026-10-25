import type { Database } from "bun:sqlite";

export type SeenMarker = { bodyRevision: string; threadSequence: number };

/** Reader attention is independent of agent acknowledgements and change review. */
export class DocumentSeen {
  constructor(private readonly db: Database) {
    db.exec(`CREATE TABLE IF NOT EXISTS document_seen (
      document_id TEXT PRIMARY KEY REFERENCES documents(id) ON DELETE CASCADE,
      body_revision TEXT NOT NULL, body_seq INTEGER NOT NULL, thread_seq INTEGER NOT NULL
    )`);
  }

  marker(documentId: string): SeenMarker | null {
    return this.db.query("SELECT body_revision AS bodyRevision, thread_seq AS threadSequence FROM document_seen WHERE document_id=?").get(documentId) as SeenMarker | null;
  }

  /** Only versions actually delivered by the reader may advance; stale views cannot rewind either axis. */
  advance(documentId: string, marker: SeenMarker): boolean {
    return this.db.transaction(() => {
      const body = this.db.query("SELECT seq FROM body_revisions WHERE document_id=? AND revision=? ORDER BY seq DESC LIMIT 1").get(documentId, marker.bodyRevision) as { seq: number } | null;
      const max = this.db.query("SELECT COALESCE(MAX(seq),0) AS seq FROM annotation_events WHERE document_id=?").get(documentId) as { seq: number };
      if (!body || !Number.isSafeInteger(marker.threadSequence) || marker.threadSequence < 0 || marker.threadSequence > max.seq) return false;
      // Keep this body immutable when later saves belong to the same agent turn.
      this.db.query("UPDATE body_revisions SET published=1 WHERE seq=?").run(body.seq);
      return this.db.query(`INSERT INTO document_seen VALUES(?,?,?,?) ON CONFLICT(document_id) DO UPDATE SET
        body_revision=CASE WHEN excluded.body_seq>body_seq THEN excluded.body_revision ELSE body_revision END,
        body_seq=MAX(body_seq,excluded.body_seq), thread_seq=MAX(thread_seq,excluded.thread_seq)
        WHERE excluded.body_seq>body_seq OR excluded.thread_seq>thread_seq`).run(documentId, marker.bodyRevision, body.seq, marker.threadSequence).changes > 0;
    })();
  }

  unread(documentId: string): boolean {
    const result = this.db.query(`SELECT
      EXISTS(SELECT 1 FROM document_body_activity WHERE document_id=?
        AND other_seq>COALESCE((SELECT body_seq FROM document_seen WHERE document_id=?),0))
      OR EXISTS(SELECT 1 FROM annotation_events WHERE document_id=? AND type!='ack'
        AND lower(trim(actor))!='human'
        AND seq>COALESCE((SELECT thread_seq FROM document_seen WHERE document_id=?),0)) AS unread`).get(documentId, documentId, documentId, documentId) as { unread: number };
    return Boolean(result.unread);
  }
}
