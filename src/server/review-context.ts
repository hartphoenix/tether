type Value = Record<string, any>;
export type ReviewRead = { kind: "thread"; id: string; continuation?: string } | { kind: "pending"; continuation: string; agentId?: string } | { kind: "event"; id: string; offset: number };

/** Shared first-page review workflow; transports supply their continuation encoding. */
export async function reviewContext<T>(
  dispatch: (route: string, body: Value) => Promise<any>,
  body: Value,
  pageMode: "whole" | "fragments",
  encode: (read: ReviewRead) => T,
) {
  const whole = pageMode === "whole";
  const options = whole ? { pageMode, maxBytes: 3072 } : { maxBytes: 8192 };
  const source = await dispatch("/control/document/read", { ...body, ...(whole ? { pageMode } : {}) });
  const document = whole ? { documentId: source.documentId, path: source.path, title: source.title, bodyRevision: source.bodyRevision } : source;
  const pending = await dispatch("/control/review/pending", { ...body, ...options, ...(whole ? { maxBytes: 4096 } : { limit: 10 }) });
  const ids = [...new Set<string>(pending.events.map((event: Value) => event.threadId).filter(Boolean))];
  const threads = [], next: T[] = [];
  for (const id of ids.slice(0, 3)) {
    const thread = await dispatch("/control/review/thread", { ...body, ...options, continuation: undefined, threadId: id });
    threads.push(thread);
    for (const message of thread.messages) if (message.truncated && message.offset !== null) next.push(encode({ kind: "event", id: message.id, offset: message.offset }));
    if (thread.continuation) next.push(encode({ kind: "thread", id, continuation: thread.continuation }));
  }
  for (const id of ids.slice(3)) next.push(encode({ kind: "thread", id }));
  if (pending.continuation) next.push(encode({ kind: "pending", continuation: pending.continuation, agentId: pending.agent?.id ?? body.agentId }));
  return { document, pending, threads, next };
}
