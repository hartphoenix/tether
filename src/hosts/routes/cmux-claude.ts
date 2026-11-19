import { PushRoute, type PushContext, type PushAttempt } from "./push";
const instruction = () => 'Go presses arrive while you are idle as a cmux agent message (a system reminder, never typed into your terminal) ending in `<tether-turn path=... document-id=DOCUMENT_ID ... />`, with your review before it in `<tether-review>`; each requests your next turn on that document (use id:DOCUMENT_ID as the document reference).';
export class CmuxClaudeRoute extends PushRoute {
  readonly id = "cmux-claude";
  /** cmux keeps no record Tether can read back; an agent message holds any text and types nothing. */
  readonly abilities = { lookup: false, carries: true };
  readonly prefix = "claude:";
  instruction = instruction;
  attempt(context: PushContext): PushAttempt { return this.bridge(context, "claude", "message", "a cmux message"); }
}
