import { isHumanId } from "../shared/agent-identity";
import type { Database } from "bun:sqlite";
import { bodyRevision } from "../core/index";

export type BodyRevision = {
  bodyRevision: string; parentRevision: string | null; authorId: string | null;
  savedAt: number; body: string; open: boolean;
};
/** How long a review shown to an agent stays acknowledgeable. */
export const REVIEW_CURSOR_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000;

type Row = {
  seq: number; revision: string; parent: string | null; author: string | null;
  saved_at: number; body: string; turn: string | null; published: number;
};
const present = (row: Row): BodyRevision => ({
  bodyRevision: row.revision, parentRevision: row.parent, authorId: row.author,
  savedAt: row.saved_at, body: row.body, open: row.turn !== null,
});

/**
 * Full bodies stay private. Content hashes identify versions, sequence numbers order repeated bodies.
 *
 * Retention: a document keeps its versions from the oldest one something points at onward, and
 * among those only the ones whose next version has a different author, every pointed-at version
 * and the latest. A document nothing points at keeps only its latest version.
 */
export class BodyRevisions {
  constructor(private db: Database) {}
  latest(documentId: string): Row | null {
    return this.db.query("SELECT * FROM body_revisions WHERE document_id=? ORDER BY seq DESC LIMIT 1").get(documentId) as Row | null;
  }
  /**
   * Record a body Tether observed or saved. `baseline`, for a reader save, is the text the reader
   * would have saved with no edit; lines that differ only between the replaced body and it are respellings.
   */
  record(documentId: string, body: string, authorId: string | null, savedAt: number, turn: string | null = null, baseline: string | null = null): void {
    this.db.transaction(() => {
      const previous = this.latest(documentId), revision = bodyRevision(body);
      if (previous?.revision === revision) return;
      // Versions already delivered to a reader must remain usable as a diff base.
      if (turn && previous?.turn === turn && previous.author === authorId && !previous.published) {
        this.db.query("UPDATE body_revisions SET revision=?,body=?,saved_at=? WHERE seq=?").run(revision, body, savedAt, previous.seq);
      } else {
        this.finish(documentId);
        const inserted = this.db.query("INSERT INTO body_revisions(document_id,revision,parent,author,saved_at,body,turn) VALUES(?,?,?,?,?,?,?) RETURNING seq")
          .get(documentId, revision, previous?.revision ?? null, previous ? authorId : null, savedAt, body, previous ? turn : null) as { seq: number };
        if (previous && baseline !== null) this.db.query("INSERT INTO body_baselines VALUES(?,?)").run(inserted.seq, baseline);
      }
      if (previous && (authorId === null || !isHumanId(authorId))) {
        this.db.query(`INSERT INTO document_body_activity VALUES(?,?) ON CONFLICT(document_id)
          DO UPDATE SET other_seq=MAX(other_seq,excluded.other_seq)`).run(documentId, this.latest(documentId)!.seq);
      }
      this.prune(documentId);
    })();
  }
  finish(documentId: string): void {
    this.db.query("UPDATE body_revisions SET turn=NULL WHERE document_id=? AND turn IS NOT NULL").run(documentId);
  }
  /** A daemon restart cannot attribute unobserved writes to an old turn. */
  finishAll(): void { this.db.exec("UPDATE body_revisions SET turn=NULL WHERE turn IS NOT NULL"); }
  publish(documentId: string, revision: string): void {
    this.db.query("UPDATE body_revisions SET published=1 WHERE seq=(SELECT MAX(seq) FROM body_revisions WHERE document_id=? AND revision=?)").run(documentId, revision);
  }
  chain(documentId: string, from: string): { base: { bodyRevision: string; body: string } | null; revisions: BodyRevision[] } {
    const base = this.db.query("SELECT * FROM body_revisions WHERE document_id=? AND revision=? ORDER BY seq DESC LIMIT 1").get(documentId, from) as Row | null;
    if (!base) return { base: null, revisions: [] };
    const rows = this.db.query("SELECT * FROM body_revisions WHERE document_id=? AND seq>? ORDER BY seq").all(documentId, base.seq) as Row[];
    return { base: { bodyRevision: base.revision, body: base.body }, revisions: rows.map(present) };
  }
  /**
   * The latest kept version with this revision and every version after it, oldest first, with
   * each one's author and, for a reader save, its baseline. Null when that version wasn't kept.
   */
  since(documentId: string, revision: string): Array<{ body: string; author: string | null; baseline: string | null }> | null {
    const base = this.db.query("SELECT seq FROM body_revisions WHERE document_id=? AND revision=? ORDER BY seq DESC LIMIT 1").get(documentId, revision) as { seq: number } | null;
    if (!base) return null;
    return this.db.query(`SELECT r.body, r.author, b.baseline FROM body_revisions r LEFT JOIN body_baselines b ON b.seq=r.seq
      WHERE r.document_id=? AND r.seq>=? ORDER BY r.seq`).all(documentId, base.seq) as Array<{ body: string; author: string | null; baseline: string | null }>;
  }
  /** The version the human last read, or null when no reader recorded one. */
  lastRead(documentId: string): { seq: number; revision: string; body: string } | null {
    return this.db.query(`SELECT r.seq, r.revision, r.body FROM body_reviews b JOIN body_revisions r ON r.seq=b.reviewed_seq
      WHERE b.document_id=?`).get(documentId) as { seq: number; revision: string; body: string } | null;
  }
  /** Record `revision` as the human's last read. False when that version isn't stored. */
  reviewed(documentId: string, revision: string): boolean {
    const row = this.db.query("SELECT seq FROM body_revisions WHERE document_id=? AND revision=? ORDER BY seq DESC LIMIT 1").get(documentId, revision) as { seq: number } | null;
    if (!row) return false;
    this.db.transaction(() => {
      this.publish(documentId, revision);
      const moved = this.db.query(`INSERT INTO body_reviews VALUES(?,?) ON CONFLICT(document_id)
        DO UPDATE SET reviewed_seq=excluded.reviewed_seq WHERE excluded.reviewed_seq>reviewed_seq`).run(documentId, row.seq).changes > 0;
      // Seen marks are steps over the last read; a new last read has none.
      if (moved) this.db.query("DELETE FROM review_marks WHERE document_id=?").run(documentId);
      this.prune(documentId);
    })();
    return true;
  }
  /** The changes the human marked seen in his review of what changed since his last read, as the reader stored them. */
  marks(documentId: string): unknown[] {
    const row = this.db.query("SELECT marks FROM review_marks WHERE document_id=?").get(documentId) as { marks: string } | null;
    return row ? JSON.parse(row.marks) as unknown[] : [];
  }
  /** Store the seen marks of a review over `revision`. False when that isn't the human's last read. */
  saveMarks(documentId: string, revision: string, marks: unknown[]): boolean {
    return this.db.transaction(() => {
      if (this.lastRead(documentId)?.revision !== revision) return false;
      this.db.query("INSERT OR REPLACE INTO review_marks VALUES(?,?)").run(documentId, JSON.stringify(marks));
      return true;
    })();
  }
  /**
   * The versions something points at: the human's last read, each agent's acknowledged version,
   * and each review shown to an agent that is newer than its acknowledgement, since that
   * acknowledgement will name the version the review showed. An acknowledgement or a review names
   * a version by its hash, which means its latest stored copy, as `since` reads it.
   */
  private pointed(documentId: string, now: number): Set<number> {
    const rows = this.db.query(`
      SELECT reviewed_seq AS seq FROM body_reviews WHERE document_id=?1
      UNION SELECT (SELECT MAX(r.seq) FROM body_revisions r WHERE r.document_id=?1 AND r.revision=a.body_revision)
        FROM acknowledgements a WHERE a.document_id=?1
      UNION SELECT (SELECT MAX(r.seq) FROM body_revisions r WHERE r.document_id=?1 AND r.revision=o.body_revision)
        FROM review_observations o WHERE o.document_id=?1 AND o.created_at>=?2
        AND o.observation_order>COALESCE((SELECT a.observation_order FROM acknowledgements a WHERE a.document_id=?1 AND a.consumer=o.consumer),-1)`)
      .all(documentId, now - REVIEW_CURSOR_LIFETIME_MS) as Array<{ seq: number | null }>;
    return new Set(rows.flatMap(row => row.seq === null ? [] : [row.seq]));
  }
  /**
   * Apply retention to one document. A version that survives a removed run of its own author's
   * versions takes the run's first parent and baseline, so it reads as the one save that replaced
   * the version before the run: its author's changes stay attributed, and a respelling made by the
   * run's first reader save stays out of `changes`.
   */
  prune(documentId: string, now = Date.now()): void {
    const rows = this.db.query("SELECT seq, author, parent FROM body_revisions WHERE document_id=? ORDER BY seq")
      .all(documentId) as Array<{ seq: number; author: string | null; parent: string | null }>;
    if (rows.length < 2) return;
    const pointed = this.pointed(documentId, now);
    const floor = Math.min(rows.at(-1)!.seq, ...rows.filter(row => pointed.has(row.seq)).map(row => row.seq));
    const removed: number[] = [];
    let previousKept: number | null = null, runStart: number | null = null;
    rows.forEach((row, index) => {
      const next = rows[index + 1];
      if (row.seq >= floor && (!next || pointed.has(row.seq) || next.author !== row.author)) {
        if (previousKept !== null && runStart !== null) {
          const first = rows[runStart]!;
          this.db.query("UPDATE body_revisions SET parent=? WHERE seq=?").run(first.parent, row.seq);
          this.db.query("DELETE FROM body_baselines WHERE seq=?").run(row.seq);
          this.db.query("INSERT INTO body_baselines SELECT ?, baseline FROM body_baselines WHERE seq=?").run(row.seq, first.seq);
        }
        previousKept = row.seq;
        runStart = null;
      } else {
        removed.push(row.seq);
        runStart ??= index;
      }
    });
    if (removed.length) this.db.query("DELETE FROM body_revisions WHERE seq IN (SELECT value FROM json_each(?))").run(JSON.stringify(removed));
  }
}
