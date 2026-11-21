import { PushRoute, type PushContext, type PushAttempt } from "./push";
export class CmuxTypeRoute extends PushRoute {
  readonly id = "cmux-type";
  /** Typed text reaches a terminal, where a newline submits and control characters act: one safe line only. */
  readonly abilities = { lookup: false, carries: false };
  readonly prefix = "codex:";
  supports(recipientId: string, hostId: string, queue = false): boolean {
    return super.supports(recipientId, hostId) && !queue;
  }
  attempt(context: PushContext): PushAttempt { return this.bridge(context, "codex", "type", "cmux typing"); }
}
