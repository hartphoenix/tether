/**
 * What a reader's or Folio's socket carries. Each kind is sent when it differs from what that socket was last sent.
 * `document`, `turns` and `error` go only to readers; `folio` only to Folios; `preferences` and `updates` to both.
 * `unwatched` says why outside changes to the document reach the reader only when it next subscribes.
 * `quit` goes to every page as the user quits Tether, so a page that then can't reach it can say why.
 */
export type ReaderEvent =
  | { type: "document"; path: string; bodyRevision: string; ledgerRevision: string; acknowledgementRevision: string; identityRevision: number; unwatched?: string }
  | { type: "turns"; agents: unknown[]; identityRevision: number }
  | { type: "preferences"; preferences: unknown }
  | { type: "folio"; snapshot: unknown }
  | { type: "updates"; status: unknown }
  | { type: "quit" }
  /** Sent first on every socket: the full path of the command that starts Tether, to paste into Terminal. */
  | { type: "service"; command: string }
  | { type: "error"; status: number; error: { code?: string; message: string; details?: unknown } };
