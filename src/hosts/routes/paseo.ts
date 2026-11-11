import type { HostSignal, HostTurns } from "../../server/host-turns";
import { receiptOf, type Readiness, type Receipt, type TurnRoute } from "../turn-route";
import { isLocalHost } from "./local";

/** The plugin owns sending and receipts. This route only publishes durable invitations. */
export class PaseoRoute implements TurnRoute {
  readonly id = "paseo";
  constructor(private readonly turns: HostTurns, private readonly capture?: (signal: HostSignal) => string) {}
  supports(recipientId: string, hostId: string): boolean { return recipientId.startsWith("paseo:") && !isLocalHost(hostId); }
  async probe(recipientId: string): Promise<Readiness> {
    const subscriptions = this.turns.subscriptions().filter(s => (s.recipientId ?? s.agentId) === recipientId);
    const connected = subscriptions.filter(s => this.turns.connected(s.owner, s.hostId));
    if (!connected.length) return { state: "unknown" };
    if (connected.every(s => s.availability)) return { state: "blocked", reason: connected[0]!.availability };
    // Plugin availability proves reachability, not idleness: steering reaches busy agents too.
    return { state: "alive" };
  }
  async deliver(signal: HostSignal): Promise<Receipt> {
    return receiptOf(this.turns.signal(signal.signalId) ?? this.turns.enqueue(signal, this.capture));
  }
  instruction(): string { return "A <tether-turn> requests your next turn."; }
}
