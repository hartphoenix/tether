import type { HostSignal, HostTurns } from "../../server/host-turns";
import { receiptOf, type Receipt, type TurnRoute } from "../turn-route";
import { isLocalHost } from "./local-target";

/** The plugin owns sending and receipts. This route only publishes durable invitations. */
export class PaseoRoute implements TurnRoute {
  readonly id = "paseo";
  /** The plugin finds a Go in the agent's timeline by its message ID, and Paseo messages hold any text. */
  readonly abilities = { lookup: true, carries: true };
  constructor(private readonly turns: HostTurns, private readonly capture?: (signal: HostSignal) => string) {}
  supports(recipientId: string, hostId: string): boolean { return recipientId.startsWith("paseo:") && !isLocalHost(hostId); }
  async deliver(signal: HostSignal): Promise<Receipt> {
    return receiptOf(this.turns.signal(signal.signalId) ?? this.turns.enqueue(signal, this.capture));
  }
  instruction(): string { return "A message ending in <tether-turn ... /> requests your next turn on that document; the <tether-review> before it is your review."; }
}
