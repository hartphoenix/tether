import type { ServerWebSocket } from "bun";

import type { ReaderEvent } from "../shared/reader-events";

/** A reader's socket names its document; a Folio's names none. */
export type ReaderSocket = { viewId: string; documentId?: string; themeClient?: string };

type Kind = "document" | "turns" | "preferences" | "folio";
type Slot = Exclude<ReaderEvent["type"], "error">;
type Peer = { socket: ServerWebSocket<ReaderSocket>; sent: Partial<Record<Slot, string>>; tail: Promise<void>; release: () => void };

export type ReaderEventSources = {
  /** Start observing the document's file for this reader; `reconciled` settles once it has been compared with the file. */
  observe(documentId: string): { reconciled: Promise<void>; release: () => void };
  /** The document's state as last observed, without reading the file; undefined before the first read. Throws why it can't be shown. */
  document(documentId: string): Omit<Extract<ReaderEvent, { type: "document" }>, "type"> | undefined;
  turns(documentId: string): Omit<Extract<ReaderEvent, { type: "turns" }>, "type">;
  /** Appearance as a reader or, with `folio`, as a Folio shows it. */
  preferences(themeClient: string | undefined, folio: boolean): Promise<unknown>;
  /** The Folio's files, scanned afresh: a Folio that opens or returns to view sees what moved while it was away. */
  folio(): Promise<unknown>;
  /** The error the HTTP API would answer for this cause. */
  failure(cause: unknown): Promise<Omit<Extract<ReaderEvent, { type: "error" }>, "type">>;
  live(viewId: string): boolean;
  /** Why a forgotten view's requests are refused. */
  gone: Omit<Extract<ReaderEvent, { type: "error" }>, "type">;
};

/**
 * One socket per reader or Folio view carries everything those views once polled for: document changes, Go status,
 * the Folio's files, appearance and update status. A change is sent only to the views it concerns. Nothing is replayed:
 * a view that reconnects is sent current state, after its document has been reconciled with the file or its files
 * scanned again.
 */
export class ReaderEvents {
  private readonly peers = new Map<ServerWebSocket<ReaderSocket>, Peer>();
  constructor(private readonly sources: ReaderEventSources) {}

  open(socket: ServerWebSocket<ReaderSocket>): void {
    const { documentId } = socket.data;
    if (documentId === undefined) {
      const peer: Peer = { socket, sent: {}, tail: Promise.resolve(), release: () => {} };
      this.peers.set(socket, peer);
      this.send(peer, ["preferences", "folio"]);
      return;
    }
    const { reconciled, release } = this.sources.observe(documentId);
    const peer: Peer = { socket, sent: {}, tail: reconciled, release };
    this.peers.set(socket, peer);
    this.send(peer, ["turns", "preferences", "document"]);
  }

  close(socket: ServerWebSocket<ReaderSocket>): void {
    const peer = this.peers.get(socket);
    if (!peer) return;
    this.peers.delete(socket);
    peer.release();
  }

  /** The document may have changed; with no ID, every document may have. */
  documentChanged(documentId?: string): void {
    for (const peer of this.readers()) if (!documentId || peer.socket.data.documentId === documentId) this.send(peer, ["document"]);
  }
  turnsChanged(): void { for (const peer of this.readers()) this.send(peer, ["turns"]); }
  preferencesChanged(): void { for (const peer of this.peers.values()) this.send(peer, ["preferences"]); }
  folioChanged(snapshot: unknown): void {
    for (const peer of this.peers.values()) if (peer.socket.data.documentId === undefined) this.send(peer, [{ type: "folio", snapshot }]);
  }
  /** Tether is being quit: told at once, ahead of anything queued, since the sockets close next. */
  quit(): void { for (const peer of this.peers.values()) peer.socket.send(JSON.stringify({ type: "quit" })); }
  updatesChanged(status: unknown): void { for (const peer of this.peers.values()) this.send(peer, [{ type: "updates", status }]); }

  /**
   * Stop sending, as the service stops. The listener's own stop drops the sockets and readers reconnect to the next
   * service. The service never closes a socket itself: in Bun 1.3.9, a socket the server closed makes the listener's
   * stop wait forever.
   */
  closeAll(): void {
    for (const peer of [...this.peers.values()]) this.close(peer.socket);
  }

  private *readers(): Iterable<Peer> {
    for (const peer of this.peers.values()) if (peer.socket.data.documentId !== undefined) yield peer;
  }

  /** Each peer's messages go out in order; a kind is computed when its turn comes, so it is current. */
  private send(peer: Peer, items: (Kind | ReaderEvent)[]): void {
    peer.tail = peer.tail.then(async () => {
      for (const item of items) {
        if (!this.peers.has(peer.socket)) return;
        if (!this.sources.live(peer.socket.data.viewId)) {
          // The view was forgotten. The view shows why and closes its socket; this one sends nothing more.
          const gone = { type: "error", ...this.sources.gone };
          this.close(peer.socket);
          peer.socket.send(JSON.stringify(gone));
          return;
        }
        let event: ReaderEvent | undefined;
        try { event = typeof item === "string" ? await this.event(peer, item) : item; }
        catch (cause) { event = { type: "error", ...await this.sources.failure(cause) }; }
        if (!event) continue;
        // An error replaces the document state, so the next good state is sent again.
        const slot = event.type === "error" ? "document" : event.type;
        const value = JSON.stringify(event);
        if (peer.sent[slot] === value) continue;
        peer.sent[slot] = value;
        peer.socket.send(value);
      }
    }).catch(() => {});
  }

  private async event(peer: Peer, kind: Kind): Promise<ReaderEvent | undefined> {
    const { documentId, themeClient } = peer.socket.data;
    if (kind === "preferences") return { type: "preferences", preferences: await this.sources.preferences(themeClient, documentId === undefined) };
    if (kind === "folio") return { type: "folio", snapshot: await this.sources.folio() };
    if (documentId === undefined) return undefined;
    if (kind === "turns") return { type: "turns", ...this.sources.turns(documentId) };
    const state = this.sources.document(documentId);
    return state && { type: "document", ...state };
  }
}
