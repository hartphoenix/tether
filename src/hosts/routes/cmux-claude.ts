import { PushRoute, type PushContext, type PushAttempt } from "./push";
export const instruction = () => 'Go presses arrive while you are idle as a cmux agent message (a system reminder, never typed into your terminal) containing the line `tether-turn: take your next turn on document id:DOCUMENT_ID signal SIGNAL_ID`; each requests your next turn on that document (use id:DOCUMENT_ID as the document reference).';
export class CmuxClaudeRoute extends PushRoute {
  readonly id = "cmux-claude";
  readonly prefix = "claude:";
  instruction = instruction;
  attempt(context: PushContext): PushAttempt { return this.bridge(context, "claude", "message", "a cmux message"); }
}
