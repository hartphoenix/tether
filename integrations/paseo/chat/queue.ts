import type { Submission } from "./model";
import type { QueueItem } from "./native";

// Paseo 0.11.2 through 0.18.2 carry chat_history attachments unchanged through native queue
// dispatch. This empty local carrier travels with the queue item, then is removed
// BEFORE the transport call. It never reaches the daemon/provider or saved wire.
// Text equality is a payload integrity check, never the batch's identity.
const prefix = "tether-annotation-batch:";
export function queuedBatch(p: Submission, host: string, agent: string): QueueItem {
  return { id: p.id, text: p.text, attachments: [...p.attachments, {
    kind: "chat_history", id: prefix + p.id, source: { serverId: host, agentId: agent },
    attachment: { type: "text", mimeType: "text/plain", text: "", contextKind: "chat_history", id: prefix + p.id },
  }] };
}
/** Only Tether's own carrier: exactly these fields, empty text and Tether's id prefix. */
export function isBatchCarrier(a: unknown): a is { id: string } {
  if (!a || typeof a !== "object") return false;
  const c = a as Record<string, unknown>;
  return Object.keys(c).length === 5 && c.type === "text" && c.mimeType === "text/plain" && c.text === "" && c.contextKind === "chat_history" && typeof c.id === "string" && c.id.startsWith(prefix);
}
export function stripBatchCarrier(options: { messageId: string; [key: string]: unknown }): { id?: string; options: typeof options } {
  const attachments = options.attachments;
  if (!Array.isArray(attachments)) return { options };
  const carriers = attachments.filter(isBatchCarrier);
  if (!carriers.length) return { options };
  if (carriers.length !== 1) throw new Error("Ambiguous queued annotation identity; send blocked.");
  const id = carriers[0].id.slice(prefix.length);
  // Paseo 0.11.2's optimistic message shares this array, so this also removes the
  // carrier there. 0.18.2 sends a copy; submitted-ui hides the displayed one.
  attachments.splice(attachments.indexOf(carriers[0]), 1);
  return { id, options };
}
