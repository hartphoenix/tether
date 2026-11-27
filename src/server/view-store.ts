import { validTableLayouts, type TableLayout } from '../shared/table-layout';
import type { Database } from "bun:sqlite";
import { createHash, timingSafeEqual } from "node:crypto";
import type { HostTarget } from "../hosts/host-adapter";

export type StoredView = {
  id: string;
  kind: "document" | "folio";
  /** The document a document view shows; null for a Folio view. */
  documentId: string | null;
  /** The document's current local path, read from its one record. Not stored with the view. */
  path: string | null;
  verifier: string;
  createdAt: number;
  target?: HostTarget;
};
/** `locationVersion` is the locator generation the draft's base came from; null for a draft from before the rebuild. */
/** The thread drawer of a view: open or closed, its scroll and the selected thread. */
export type ViewDrawer = { open: boolean; scroll: number; thread: string | null };
export type ViewDraft = { body: string; baseRevision: string; locationVersion: number | null; scroll: number; updatedAt: number };

export function cookieVerifier(cookie: string): string {
  return createHash("sha256").update(cookie).digest("hex");
}
export function verifiesCookie(cookie: string | null, verifier: string): boolean {
  if (!cookie || !/^[a-f0-9]{64}$/.test(verifier)) return false;
  return timingSafeEqual(Buffer.from(cookieVerifier(cookie), "hex"), Buffer.from(verifier, "hex"));
}

// A view's path is its document's, and only a document on this machine has a local path.
const SELECT = `SELECT v.*, CASE WHEN d.machine_id=(SELECT value FROM settings WHERE key='local_machine_id') THEN d.path END AS path
  FROM reader_views v LEFT JOIN documents d ON d.id=v.document_id`;

/** Durable view state. Checked local listeners restore by ID; unchecked listeners
 * also require a cookie verifier. Empty verifiers never authorize cookies. */
export class ViewStore {
  constructor(private readonly db: Database) {}
  put(view: Omit<StoredView, "path">): void {
    const target = view.target ? Object.fromEntries(Object.entries(view.target).filter(([key]) =>
      ["host", "hostId", "windowId", "workspaceId", "tabId", "blockId", "surfaceId", "socketPath", "version", "build", "commit", "surface"].includes(key))) : undefined;
    this.db.query(`INSERT INTO reader_views (id,kind,document_id,verifier,created_at,target) VALUES (?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET verifier=excluded.verifier, document_id=excluded.document_id, target=excluded.target`)
      .run(view.id, view.kind, view.documentId, view.verifier, view.createdAt, target ? JSON.stringify(target) : null);
  }
  private decode(row: Record<string, unknown>): StoredView {
    return {
      id: row.id as string, kind: row.kind as StoredView["kind"], documentId: row.document_id as string | null, path: row.path as string | null,
      verifier: row.verifier as string, createdAt: row.created_at as number,
      ...(row.target ? { target: JSON.parse(row.target as string) as HostTarget } : {}),
    };
  }
  get(id: string): StoredView | null {
    const row = this.db.query(`${SELECT} WHERE v.id=?`).get(id) as Record<string, unknown> | null;
    return row ? this.decode(row) : null;
  }
  list(limit?: number): StoredView[] {
    const rows = limit === undefined ? this.db.query(SELECT).all() : this.db.query(`${SELECT} LIMIT ?`).all(limit);
    return (rows as Record<string, unknown>[]).map(row => this.decode(row));
  }
  saveDraft(id: string, draft: ViewDraft): void {
    this.db.query("INSERT OR REPLACE INTO reader_drafts (view_id,body,base_revision,scroll,updated_at,location_version) VALUES (?,?,?,?,?,?)")
      .run(id, draft.body, draft.baseRevision, draft.scroll, draft.updatedAt, draft.locationVersion);
  }
  draft(id: string): ViewDraft | null {
    const row = this.db.query("SELECT * FROM reader_drafts WHERE view_id=?").get(id) as Record<string, unknown> | null;
    return row ? { body: row.body as string, baseRevision: row.base_revision as string, locationVersion: row.location_version as number | null, scroll: row.scroll as number, updatedAt: row.updated_at as number } : null;
  }
  clearDraft(id: string): void { this.db.query("DELETE FROM reader_drafts WHERE view_id=?").run(id); }
  position(id: string): number { return (this.db.query("SELECT scroll FROM reader_positions WHERE view_id=?").get(id) as { scroll: number } | null)?.scroll ?? 0; }
  zoom(id: string, defaultZoom = 100): number {
    this.db.query("INSERT OR IGNORE INTO reader_zoom (view_id,zoom) VALUES (?,?)").run(id, defaultZoom);
    return (this.db.query("SELECT zoom FROM reader_zoom WHERE view_id=?").get(id) as { zoom: number }).zoom;
  }
  tableLayouts(id: string): TableLayout[] {
    const row = this.db.query("SELECT layouts FROM reader_table_layouts WHERE view_id=?").get(id) as { layouts: string } | null;
    if (!row) return [];
    const stored: unknown[] = JSON.parse(row.layouts);
    // Share-only layouts cannot recover the width the reader chose. Return to auto.
    const layouts = stored.filter(layout => validTableLayouts([layout])) as TableLayout[];
    if (layouts.length !== stored.length) this.saveTableLayouts(id, layouts);
    return layouts;
  }
  saveTableLayouts(id: string, layouts: TableLayout[]): void {
    this.db.query("INSERT OR REPLACE INTO reader_table_layouts VALUES (?,?)").run(id, JSON.stringify(layouts));
  }
  savePosition(id: string, scroll: number, zoom?: number): void {
    this.db.transaction(() => {
      this.db.query("INSERT OR REPLACE INTO reader_positions VALUES (?,?)").run(id, scroll);
      if (zoom !== undefined) this.db.query("INSERT OR REPLACE INTO reader_zoom VALUES (?,?)").run(id, zoom);
    })();
  }
  drawer(id: string): ViewDrawer | null {
    const row = this.db.query("SELECT open, scroll, thread FROM reader_drawers WHERE view_id=?").get(id) as { open: number; scroll: number; thread: string | null } | null;
    return row ? { open: row.open === 1, scroll: row.scroll, thread: row.thread } : null;
  }
  saveDrawer(id: string, drawer: ViewDrawer): void {
    this.db.query("INSERT OR REPLACE INTO reader_drawers VALUES (?,?,?,?)").run(id, drawer.open ? 1 : 0, drawer.scroll, drawer.thread);
  }
  forget(id: string): void {
    this.db.transaction(() => {
      for (const table of ["reader_drafts", "reader_positions", "reader_zoom", "reader_table_layouts", "reader_drawers", "reader_served"]) this.db.query(`DELETE FROM ${table} WHERE view_id=?`).run(id);
      this.db.query("DELETE FROM reader_views WHERE id=?").run(id);
    })();
  }
  forgetDocument(documentId: string): void {
    this.db.query("DELETE FROM reader_views WHERE document_id=?").run(documentId);
  }
}
