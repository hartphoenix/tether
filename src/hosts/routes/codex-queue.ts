import { PushRoute, type PushContext, type PushAttempt } from "./push";
const instruction = () => 'Go presses arrive while you are idle as a queued user message (through `codex queue`, never typed into your terminal) ending in `<tether-turn path=... document-id=DOCUMENT_ID ... />`, with your review before it in `<tether-review>`; each requests your next turn on that document (use id:DOCUMENT_ID as the document reference). If this Codex stops using its shared app-server, presses wait for `turn wait` instead.';
export class CodexQueueRoute extends PushRoute {
  readonly id = "codex-queue";
  /** `codex queue` returns no record Tether can read back; its message is one argument, typed nowhere. */
  readonly abilities = { lookup: false, carries: true };
  readonly prefix = "codex:";
  supports(recipientId: string, hostId: string, queue = false): boolean {
    return super.supports(recipientId, hostId) && queue;
  }
  instruction = instruction;
  attempt(context: PushContext): PushAttempt { const { signal, options } = context;
    return { description: "codex queue", send: () => options.codexQueue!((signal.recipientId ?? signal.agentId).slice("codex:".length), this.text(signal)) }; }
}
