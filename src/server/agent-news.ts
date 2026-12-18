import { nameYourself, type Identity } from "../shared/agent-identity";

/**
 * The news a change's result carries to an agent, one sentence each. A result says nothing else:
 * no instructions the server's own instructions already give, and nothing about retrying.
 */

/** A reply or note repeated by the same agent with the same text within ten minutes. */
export const REPEATED = {
  reply: "Your earlier identical reply landed; this one wasn't applied.",
  note: (thread: string) => `Your earlier identical note landed as thread ${thread}; this one wasn't applied.`,
} as const;

/** What a reply did, so the agent needn't check: e.g. "Replied in thread T and resolved it." */
export function replied(thread: string, did: { body: boolean; resolve: boolean; reopen: boolean }): string {
  if (!did.body) return did.reopen ? `Reopened thread ${thread}.` : `Resolved thread ${thread}.`;
  if (did.reopen) return `Reopened thread ${thread} and replied.`;
  return did.resolve ? `Replied in thread ${thread} and resolved it.` : `Replied in thread ${thread}.`;
}

/** A new note's thread, the ID to reply in later. */
export const noted = (thread: string) => `Started thread ${thread}.`;

/** A reply whose thread had messages its author hadn't been shown; they come back in `messages`. */
export const UNSEEN = "The thread had messages you hadn't seen; they're in `messages`.";

/** Said once, when an agent first adds a document. */
export const EDIT_DIRECTLY = "Tether keeps nothing inside the file; edit it with your own tools.";

/** An add whose documents are in the Folio, but whose host's recent-document shortcuts weren't updated. */
export const SHORTCUTS_NOT_UPDATED = "The Folio has it, but Tether couldn't update the host's recent-document shortcuts.";

/** A caller Tether couldn't identify. */
export const ISSUED_AGENT = "Tether couldn't tell which agent you are, so it issued you the ID in `agent`. Pass it as agent on every later call.";
/** The same news as the CLI prints it, naming its flag. */
export const ISSUED_AGENT_CLI = "Tether couldn't tell which agent you are, so it issued you the ID in `agent`. Pass it as `--agent` on every later command.";

export const renamedByHuman = (name: string) => `The human named you "${name}"; Tether shows that name instead of yours.`;

/** `join`'s news: what the agent now holds, where its review is, and what it must do that no instruction covers. */
export function joinNews(kind: "assign" | "takeover", role: Identity, document: string, wait?: string, reviewed = true): string {
  return [
    kind === "takeover" ? `You took over "${role.name}" with its Go buttons; its earlier session's memory didn't come with it.` : `You have a Go button on ${document}.`,
    reviewed ? `Your review of ${document} is in \`review\`.` : `Tether couldn't read ${document} just now; call \`review\` for your review.`,
    ...role.unnamed ? [nameYourself(role.name)] : [],
    ...wait ? [wait] : [],
  ].join(" ");
}
