import { PushRoute, type PushContext, type PushAttempt } from "./push";
export class CodexQueueRoute extends PushRoute {
  readonly id = "codex-queue";
  /** `codex queue` returns no record Tether can read back; its message is one argument, typed nowhere. */
  readonly abilities = { lookup: false, carries: true };
  readonly prefix = "codex:";
  supports(recipientId: string, hostId: string, queue = false): boolean {
    return super.supports(recipientId, hostId) && queue;
  }
  attempt(context: PushContext): PushAttempt { const { signal, options } = context;
    return { description: "codex queue", send: () => options.codexQueue!((signal.recipientId ?? signal.agentId).slice("codex:".length), this.text(signal)) }; }
}
