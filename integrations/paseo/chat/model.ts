export class ChatStateError extends Error {}
/** Shared between the Tether service and the desktop adapter. */
export type Anchor = { messageId: string; text: string; start: number; end: number; prefix: string; suffix: string };
export type Draft = { id: string; revision?: number; quote: string; feedback: string; from?: "user" | "assistant"; code?: string | boolean; anchor?: Anchor; font?: string };
export type Submission = { id: string; prose: string; text: string; attachments: unknown[]; draftIds: string[]; messageId: string | null; wire: string | null; state: "prepared" | "dispatching" };
export type ViewSend = Submission & { drafts: Draft[]; accepted?: boolean; queued?: boolean; released?: boolean };
export type ChatState = { drafts: Draft[]; submission: Submission | null; acceptedVersions?: string[]; sends?: ViewSend[] };
export type Operation = { kind: "read" } | { kind: "save"; draft: Draft } | { kind: "remove"; id: string } | { kind: "deleteChat" }
  | { kind: "observeDispatch"; snapshot: ViewSend }
  | { kind: "recordAcceptance"; messageId: string; drafts: Draft[] }
  | { kind: "capture"; id: string; prose: string; attachments: unknown[]; suffix?: string }
  | { kind: "dispatch"; id: string; messageId: string; text: string; options: unknown }
  | { kind: "accepted"; id: string; messageId: string } | { kind: "cancelPrepared"; id: string };
export type ChatRequest = { generation?: string; host: string; agent: string; operation: Operation };
export function formatDrafts(drafts: Draft[]): string {
  return drafts.map(d => `<chat-selection${d.from ? ` from="${d.from}"` : ""}>\n  text: ${JSON.stringify(d.quote)}${d.code !== undefined ? `\n  code: ${JSON.stringify(d.code)}` : ""}\n  feedback: ${JSON.stringify(d.feedback)}\n</chat-selection>`).join("\n\n");
}
const record = (x: unknown): x is Record<string, any> => !!x && typeof x === "object" && !Array.isArray(x);
const string = (x: unknown, max = 200_000): x is string => typeof x === "string" && x.length <= max;
const id = (x: unknown): x is string => string(x, 256) && x.length > 0;
/** Validate at the owning service boundary, independent of the plugin's RPC validator. */
export function parseChatRequest(value: unknown): ChatRequest {
  if (!record(value) || !id(value.host) || !id(value.agent) || !record(value.operation)) throw new ChatStateError("Invalid chat scope.");
  const o = value.operation;
  let valid = false;
  switch (o.kind) {
    case "read": case "deleteChat": valid = true; break;
    case "save": {
      const d = o.draft, a = d?.anchor;
      valid = record(d) && id(d.id) && string(d.quote) && !!d.quote && string(d.feedback)
        && (d.revision === undefined || Number.isSafeInteger(d.revision) && d.revision >= 0)
        && (d.from === undefined || d.from === "user" || d.from === "assistant")
        && (d.code === undefined || typeof d.code === "boolean" || string(d.code, 128))
        && (d.font === undefined || string(d.font, 1000))
        && (a === undefined || record(a) && id(a.messageId) && string(a.text) && Number.isSafeInteger(a.start) && a.start >= 0 && Number.isSafeInteger(a.end) && a.end > a.start && string(a.prefix, 100) && string(a.suffix, 100));
      break;
    }
    case "observeDispatch": {
      const p = o.snapshot;
      valid = record(p) && id(p.id) && (p.messageId === null || id(p.messageId)) && string(p.text) && string(p.prose) && (p.wire === null || string(p.wire, 10_000_000)) && (p.state === "dispatching" || p.state === "prepared") && Array.isArray(p.attachments) && Array.isArray(p.draftIds) && p.draftIds.every(id) && Array.isArray(p.drafts) && p.drafts.length <= 100 && p.drafts.every((draft: unknown) => { try { parseChatRequest({ host: value.host, agent: value.agent, operation: { kind: "save", draft } }); return true; } catch { return false; } });
      break;
    }
    case "recordAcceptance": valid = id(o.messageId) && Array.isArray(o.drafts) && o.drafts.length <= 100 && o.drafts.every((draft: unknown) => { try { parseChatRequest({ host: value.host, agent: value.agent, operation: { kind: "save", draft } }); return true; } catch { return false; } }); break;
    case "capture": valid = id(o.id) && string(o.prose) && Array.isArray(o.attachments) && o.attachments.length <= 100 && (o.suffix === undefined || string(o.suffix)); break;
    case "dispatch": valid = id(o.id) && id(o.messageId) && string(o.text) && record(o.options) && o.options.messageId === o.messageId; break;
    case "accepted": valid = id(o.id) && id(o.messageId); break;
    case "cancelPrepared": case "remove": valid = id(o.id); break;
  }
  if (!valid) throw new ChatStateError("Invalid chat operation.");
  return value as ChatRequest;
}

/** Stable version identity, independent of where a draft was loaded. */
export function draftVersion(d: Draft): string { return JSON.stringify([d.id, d.quote, d.feedback, d.from ?? null, d.code ?? null, d.anchor ?? null, d.font ?? null, d.revision ?? 0]); }

export function retiredDraft(d: Draft, versions: Iterable<string>): boolean {
  for (const version of versions) {
    const accepted = JSON.parse(version);
    if (accepted[0] === d.id && ((d.revision ?? 0) < (accepted[7] ?? 0) || version === draftVersion(d))) return true;
  }
  return false;
}

export function availableDrafts(state: ChatState): Draft[] {
  return state.drafts.filter(d => !(state.sends ?? []).some(s => !s.released && s.drafts.some(held => draftVersion(held) === draftVersion(d))));
}
