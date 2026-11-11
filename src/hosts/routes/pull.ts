import type { HostSignal } from "../../server/host-turns";
import type { TurnRoute, Receipt } from "../turn-route";
import type { LocalTurnDelivery } from "./local";
import { isLocalHost } from "./local-target";

export class PullRoute implements TurnRoute {
  readonly id = "pull";
  constructor(private readonly delivery: LocalTurnDelivery) {}
  supports(_recipientId: string, hostId: string): boolean { return isLocalHost(hostId); }
  deliver(signal: HostSignal): Promise<Receipt> { return this.delivery.deliverPull(signal); }
  instruction(wait = ["turn", "wait", "id:DOCUMENT_ID", "--actor", "NAME"]): string {
    return `Go presses arrive through turn wait: keep \`tether ${wait.map(arg => /^[\w:./-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", "'\\''")}'`).join(" ")}\` running in the background with the same CLI and profile. Each returned turn requests your next turn; afterwards rerun it with --after and the returned cursor.`;
  }
}
