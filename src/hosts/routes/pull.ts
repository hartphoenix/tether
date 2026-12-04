import type { HostSignal } from "../../server/host-turns";
import type { TurnRoute, Receipt } from "../turn-route";
import type { LocalTurnDelivery } from "./local";
import { isLocalHost } from "./local-target";

export class PullRoute implements TurnRoute {
  readonly id = "pull";
  /** The agent's own `tether wait` claims the Go, which proves it arrived; the wait returns its review. */
  readonly abilities = { lookup: true, carries: true };
  constructor(private readonly delivery: LocalTurnDelivery) {}
  supports(_recipientId: string, hostId: string): boolean { return isLocalHost(hostId); }
  deliver(signal: HostSignal): Promise<Receipt> { return this.delivery.deliverPull(signal); }
}

/** A word that pastes into a shell as itself: bare when safe, otherwise single-quoted. */
export const shellWord = (value: string) => /^[\w:./-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
/** What an agent that pulls its Go is told once: the command that waits, with the ID Tether issued it when it has no session. */
export function waitInstruction(doc: string, issuedAgent?: string): string {
  const command = `tether wait ${shellWord(doc)}${issuedAgent ? ` --agent ${shellWord(issuedAgent)}` : ""}`;
  return `Go reaches you through \`${command}\`: keep it running in the background. When it returns a turn, take it, then run it again with --after and the returned cursor.`;
}
