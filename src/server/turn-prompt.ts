import { nameYourself, type Identity } from "../shared/agent-identity";

const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

/** Clipboard text contains no credential and never starts a turn itself. */
export function turnAssignmentPrompt(input: {
  handoff: string; kind: "assign" | "takeover"; executable?: string; additional?: boolean;
  /** From profileCommandPrefix. */
  prefix?: string;
}): string {
  const cli = `${input.prefix ?? ""}${input.executable ? quote(input.executable) : "tether"}`;
  const operation = input.kind;
  return [
    input.kind === "takeover" ? "Take over this Tether role, then follow the returned instructions." : input.additional ? "Join this Tether document as another agent, then follow the returned instructions." : "Assign yourself to this document’s empty Go slot, then follow the returned instructions.",
    `${cli} turn ${operation} ${quote(input.handoff)}`,
  ].join("\n\n");
}

/** Returned only after the daemon has successfully transferred the role. */
export function takeoverInstructions(role: Identity, document: string): string[] {
  const actor = role.unnamed ? "" : ` with --actor ${quote(role.name)}`;
  return [
    role.unnamed ? `You now receive this role on every registered document. Tether preserved its identity, icon, color, attribution and review cursors. ${nameYourself(role.name)}`
      : `You now receive this role on every registered document. Tether preserved its identity, name, icon, color, attribution and review cursors.`,
    `Keep your own host session ID.${role.unnamed ? "" : ` Use ${quote(role.name)} for --actor.`} Let the CLI identify your session rather than passing the old role ID with --agent-id. Preserve the configured profile.`,
    `Run pending on ${quote(document)}${actor}: it returns each thread with new activity. Read the parts of the document you need, reply or act on each thread, then acknowledge the review's cursor.`,
    `Adopt the role described in the document and handle outstanding work. Private session memory was not transferred. The previous session may still be finishing work; takeover does not stop it.`,
    `A Go message ending in <tether-turn ... /> requests your next turn on its document. Do not send a turn yourself. Outstanding invitations were retired without replay.`,
  ];
}
