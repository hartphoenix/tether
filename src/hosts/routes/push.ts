import type { HostSignal } from "../../server/host-turns";
import type { Receipt, RouteAbilities, TurnRoute } from "../turn-route";
import type { LocalTurnDelivery, LocalTurnOptions, CmuxSession, DeliveryTicket } from "./local";
import { LOCAL_HOSTS, cmuxTurnLine } from "./local-target";

export type PushAttempt = { ticket?: string; description: string; send(): Promise<void> };
export type PushContext = { session: CmuxSession; signal: HostSignal; options: LocalTurnOptions; issue(value: DeliveryTicket): string };
/** The three push routes share the same session proofs and claim/receipt boundary. */
export abstract class PushRoute implements TurnRoute {
  abstract readonly id: string;
  abstract readonly prefix: string;
  abstract readonly abilities: RouteAbilities;
  abstract instruction(): string;
  abstract attempt(context: PushContext): PushAttempt;
  protected bridge(context: PushContext, agent: "claude" | "codex", via: "message" | "type", description: string): PushAttempt {
    const { session, signal, options } = context;
    const ticket = context.issue({ kind: "cmux-send", workspaceId: session.workspaceId, surfaceId: session.surfaceId,
      agent, via, text: this.text(signal) });
    return { ticket, description, send: () => options.send(ticket) };
  }
  /** The Go with its review where the route carries it; otherwise the one ID-built line. */
  protected text(signal: HostSignal): string { return this.abilities.carries ? signal.text : cmuxTurnLine(signal.documentId, signal.signalId); }
  constructor(protected readonly delivery: LocalTurnDelivery) {}
  supports(recipientId: string, hostId: string): boolean { return hostId === LOCAL_HOSTS.cmux && recipientId.startsWith(this.prefix); }
  deliver(signal: HostSignal): Promise<Receipt> { return this.delivery.deliverPush(signal); }
}
