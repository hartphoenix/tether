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

/** What a session that pulls its Go is told once: the command that waits. */
export function waitInstruction(doc: string): string {
  const reference = /^[\w:./-]+$/.test(doc) ? doc : `'${doc.replaceAll("'", "'\\''")}'`;
  return `Go reaches you through \`tether wait ${reference}\`: keep it running in the background. When it returns a turn, take it, then run it again with --after and the returned cursor.`;
}
