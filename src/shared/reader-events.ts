/** What a reader view's socket carries. Each kind is sent when it differs from what that socket was last sent. */
export type ReaderEvent =
  | { type: "document"; path: string; bodyRevision: string; ledgerRevision: string; acknowledgementRevision: string; identityRevision: number }
  | { type: "turns"; agents: unknown[]; identityRevision: number }
  | { type: "preferences"; preferences: unknown }
  | { type: "error"; status: number; error: { code?: string; message: string; details?: unknown } };
