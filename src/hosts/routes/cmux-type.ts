import { PushRoute, type PushContext, type PushAttempt } from "./push";
const instruction = () => "Go presses are typed into this cmux terminal as the line `tether-turn: take your next turn on document id:DOCUMENT_ID signal SIGNAL_ID`, only while you are idle and cmux reads your prompt as empty; each requests your next turn on that document (use id:DOCUMENT_ID as the document reference) and carries no comments: start with pending. A press that can't be typed safely waits for `turn wait`.";
export class CmuxTypeRoute extends PushRoute {
  readonly id = "cmux-type";
  /** Typed text reaches a terminal, where a newline submits and control characters act: one safe line only. */
  readonly abilities = { lookup: false, carries: false };
  readonly prefix = "codex:";
  supports(recipientId: string, hostId: string, queue = false): boolean {
    return super.supports(recipientId, hostId) && !queue;
  }
  instruction = instruction;
  attempt(context: PushContext): PushAttempt { return this.bridge(context, "codex", "type", "cmux typing"); }
}
