import type { HostSignal } from "../../server/host-turns";
import type { Readiness, Receipt, TurnRoute } from "../turn-route";
import { LOCAL_HOSTS, cmuxTurnLine, type LocalTurnDelivery, type LocalTurnOptions, type CmuxSession, type DeliveryTicket } from "./local";

export type PushAttempt = { ticket?: string; description: string; send(): Promise<void> };
export type PushContext = { session: CmuxSession; signal: HostSignal; options: LocalTurnOptions; issue(value: DeliveryTicket): string };
/** The three push routes share the same session proofs and claim/receipt boundary. */
export abstract class PushRoute implements TurnRoute {
  abstract readonly id: string;
  abstract readonly prefix: string;
  abstract instruction(): string;
  abstract attempt(context: PushContext): PushAttempt;
  protected bridge(context: PushContext, agent: "claude" | "codex", via: "message" | "type", description: string): PushAttempt {
    const { session, signal, options } = context;
    const ticket = context.issue({ kind: "cmux-send", workspaceId: session.workspaceId, surfaceId: session.surfaceId,
      agent, via, text: cmuxTurnLine(signal.documentId, signal.signalId) });
    return { ticket, description, send: () => options.send(ticket) };
  }
  constructor(protected readonly delivery: LocalTurnDelivery) {}
  supports(recipientId: string, hostId: string): boolean { return hostId === LOCAL_HOSTS.cmux && recipientId.startsWith(this.prefix); }
  probe(recipientId: string): Promise<Readiness> { return this.delivery.probe(recipientId, this.id === "cmux-type"); }
  deliver(signal: HostSignal): Promise<Receipt> { return this.delivery.deliverPush(signal); }
}
