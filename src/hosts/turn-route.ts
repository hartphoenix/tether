import type { HostSignal } from "../server/host-turns";
import type { InvitationState } from "../../integrations/paseo/shared/turns";

/** Pending and completed preserve the durable lifecycle on either side of a claim. */
export type Receipt = { state: Exclude<InvitationState, "dispatching"> | "claimed"; signal: HostSignal };
export const receiptOf = (signal: HostSignal): Receipt => ({ state: signal.state === "dispatching" ? "claimed" : signal.state, signal });
/**
 * What a route can do. `lookup`: it can find a Go it sent by ID, so a lost answer is settled by
 * asking; otherwise only the agent's first call on the document proves arrival. `carries`: the
 * message can hold the Go's review; otherwise the agent gets a short line and reads the review itself.
 */
export type RouteAbilities = { lookup: boolean; carries: boolean };
export interface TurnRoute {
  readonly id: string;
  readonly abilities: RouteAbilities;
  supports(recipientId: string, hostId: string, queue?: boolean): boolean;
  deliver(signal: HostSignal): Promise<Receipt>;
  instruction(wait?: string[]): string;
}
