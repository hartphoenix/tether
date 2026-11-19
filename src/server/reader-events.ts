import type { ServerWebSocket } from "bun";

import type { ReaderEvent } from "../shared/reader-events";

export type ReaderSocket = { viewId: string; documentId: string; themeClient?: string };

type Kind = ReaderEvent["type"];
type Peer = { socket: ServerWebSocket<ReaderSocket>; sent: Partial<Record<"document" | "turns" | "preferences", string>>; tail: Promise<void>; release: () => void };

export type ReaderEventSources = {
  /** Start observing the document's file for this reader; `reconciled` settles once it has been compared with the file. */
  observe(documentId: string): { reconciled: Promise<void>; release: () => void };
  /** The document's state as last observed, without reading the file; undefined before the first read. Throws why it can't be shown. */
  document(documentId: string): Omit<Extract<ReaderEvent, { type: "document" }>, "type"> | undefined;
  turns(documentId: string): Omit<Extract<ReaderEvent, { type: "turns" }>, "type">;
  preferences(themeClient?: string): Promise<unknown>;
  /** The error the HTTP API would answer for this cause. */
  failure(cause: unknown): Promise<Omit<Extract<ReaderEvent, { type: "error" }>, "type">>;
  live(viewId: string): boolean;
  /** Why a forgotten view's requests are refused. */
  gone: Omit<Extract<ReaderEvent, { type: "error" }>, "type">;
};

/**
 * One socket per reader view carries everything the reader once polled for: document changes, Go status and appearance.
 * A change is sent only to readers of that document. Nothing is replayed: a reader that reconnects is sent current state,
 * after its document has been reconciled with the file.
 */
export class ReaderEvents {
  private readonly peers = new Map<ServerWebSocket<ReaderSocket>, Peer>();
  constructor(private readonly sources: ReaderEventSources) {}

  open(socket: ServerWebSocket<ReaderSocket>): void {
    const { reconciled, release } = this.sources.observe(socket.data.documentId);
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
    for (const peer of this.peers.values()) if (!documentId || peer.socket.data.documentId === documentId) this.send(peer, ["document"]);
  }
  turnsChanged(): void { for (const peer of this.peers.values()) this.send(peer, ["turns"]); }
  preferencesChanged(): void { for (const peer of this.peers.values()) this.send(peer, ["preferences"]); }

  /**
   * Stop sending, as the service stops. The listener's own stop drops the sockets and readers reconnect to the next
   * service. The service never closes a socket itself: in Bun 1.3.9, a socket the server closed makes the listener's
   * stop wait forever.
   */
  closeAll(): void {
    for (const peer of [...this.peers.values()]) this.close(peer.socket);
  }

  /** Each peer's messages go out in order; each is computed when its turn comes, so it is current. */
  private send(peer: Peer, kinds: Kind[]): void {
    peer.tail = peer.tail.then(async () => {
      for (const kind of kinds) {
        if (!this.peers.has(peer.socket)) return;
        if (!this.sources.live(peer.socket.data.viewId)) {
          // The view was forgotten. The reader shows why and closes its socket; this one sends nothing more.
          const gone = { type: "error", ...this.sources.gone };
          this.close(peer.socket);
          peer.socket.send(JSON.stringify(gone));
          return;
        }
        let event: ReaderEvent | undefined;
        try { event = await this.event(peer, kind); }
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
    if (kind === "turns") return { type: "turns", ...this.sources.turns(documentId) };
    if (kind === "preferences") return { type: "preferences", preferences: await this.sources.preferences(themeClient) };
    if (kind === "document") {
      const state = this.sources.document(documentId);
      return state && { type: "document", ...state };
    }
    return undefined;
  }
}
