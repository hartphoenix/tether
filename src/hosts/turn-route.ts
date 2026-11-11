import type { HostSignal } from "../server/host-turns";

export type Readiness = { state: "alive" | "idle" | "blocked" | "unknown"; reason?: string };
/** Pending and completed preserve the durable lifecycle on either side of a claim. */
export type Receipt = { state: "pending" | "claimed" | "accepted" | "completed" | "failed" | "uncertain"; signal: HostSignal };
export const receiptOf = (signal: HostSignal): Receipt => ({ state: signal.state === "dispatching" ? "claimed" : signal.state, signal });
export interface TurnRoute {
  readonly id: string;
  supports(recipientId: string, hostId: string): boolean;
  probe(recipientId: string): Promise<Readiness>;
  deliver(signal: HostSignal): Promise<Receipt>;
  instruction(): string;
}
