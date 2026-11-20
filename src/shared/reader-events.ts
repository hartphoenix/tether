/**
 * What a reader's or Folio's socket carries. Each kind is sent when it differs from what that socket was last sent.
 * `document`, `turns` and `error` go only to readers; `folio` only to Folios; `preferences` and `updates` to both.
 * `unwatched` says why outside changes to the document reach the reader only when it next subscribes.
 */
export type ReaderEvent =
  | { type: "document"; path: string; bodyRevision: string; ledgerRevision: string; acknowledgementRevision: string; identityRevision: number; unwatched?: string }
  | { type: "turns"; agents: unknown[]; identityRevision: number }
  | { type: "preferences"; preferences: unknown }
  | { type: "folio"; snapshot: unknown }
  | { type: "updates"; status: unknown }
  | { type: "error"; status: number; error: { code?: string; message: string; details?: unknown } };
