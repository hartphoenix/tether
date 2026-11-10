import type { HostSignal } from "../../server/host-turns";
import type { TurnRoute, Readiness, Receipt } from "../turn-route";
import { isLocalHost, type LocalTurnDelivery } from "./local";

export class PullRoute implements TurnRoute {
  readonly id = "pull";
  constructor(private readonly delivery: LocalTurnDelivery, readonly wait: string[] = []) {}
  supports(_recipientId: string, hostId: string): boolean { return isLocalHost(hostId); }
  async probe(recipientId: string): Promise<Readiness> { return this.delivery.pullReadiness(recipientId); }
  deliver(signal: HostSignal): Promise<Receipt> { return this.delivery.deliverPull(signal); }
  instruction(): string {
    return `Go presses arrive through turn wait: keep \`tether ${this.wait.map(arg => /^[\w:./-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", "'\\''")}'`).join(" ")}\` running in the background with the same CLI and profile. Each returned turn requests your next turn; afterwards rerun it with --after and the returned cursor.`;
  }
}
