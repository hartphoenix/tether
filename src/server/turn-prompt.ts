const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

/** Clipboard text contains no credential and never starts a turn itself. */
export function turnAssignmentPrompt(input: {
  handoff: string; kind: "assign" | "takeover"; executable?: string; additional?: boolean;
  /** From profileCommandPrefix. */
  prefix?: string;
}): string {
  const cli = `${input.prefix ?? ""}${input.executable ? quote(input.executable) : "tether"}`;
  return [
    input.kind === "takeover" ? "Take over this agent's Go button on a Tether document, then follow what the result says." : input.additional ? "Join this Tether document as another agent, then follow what the result says." : "Take this Tether document's empty Go button, then follow what the result says.",
    `${cli} join ${quote(input.handoff)}`,
  ].join("\n\n");
}
