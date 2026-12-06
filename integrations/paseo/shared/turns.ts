export type HostSubscription = {
  documentId: string; path: string; machineId: string; agentId: string; hostId: string;
  owner: string; availability?: string; signalId?: string;
  /** Host session receiving this role's invitations; absent in legacy registrations. */
  recipientId?: string;
};
/**
 * One Go press. `pending` until an adapter claims it; `dispatching` while it sends; `sent` when the
 * host took it but the adapter cannot look it up, so only the agent's first call on the document
 * proves arrival; `accepted` once arrival is proven. It ends `completed` when the host reports the
 * turn finished, `failed` with a reason, or `cancelled` before delivery.
 */
export type InvitationState = "pending" | "dispatching" | "sent" | "accepted" | "completed" | "failed" | "cancelled";
export type HostSignal = HostSubscription & {
  signalId: string; operationId: string; requestedAt: string; text: string;
  state: InvitationState;
  sentAt?: string; acceptedAt?: string; reason?: string; position?: unknown;
  /** Sends made after a check proved an earlier one did not arrive. */
  resent?: number;
  /** Optional observed blockers for a pending press. Hosts may omit this. */
  wait?: { agentWorking?: boolean; input?: "draft" | "dialog" };
  /** Pressed again while unsent text in the agent's prompt held the earlier Go: typed after that text, and sent with it. */
  withDraft?: true;
  /** A handoff sends a prompt without granting a Go registration. */
  handoff?: boolean;
  create?: { workspaceId: string; templateId?: string };
  /** What the Go's review showed the agent, recorded as shown once the Go arrives. Absent when the Go carries no review. */
  seen?: { through: number; bodyRevision: string; order: number };
  /** Its route sent the agent no review, only the line naming the Go; `review` then returns the Go's request while it is unsettled. */
  uncarried?: true;
  /** Earlier Gos whose undelivered requests this one carries first. */
  forwards?: string[];
  /** A later press carried this Go's requests, so they aren't owed again. */
  forwarded?: true;
};
export const settled = (state: InvitationState) => state === "completed" || state === "failed" || state === "cancelled";
/** The states a Go is in until it settles. */
export const UNSETTLED_STATES = ["pending", "dispatching", "sent", "accepted"] as const satisfies readonly InvitationState[];
/** SQL that holds for a `host_turn_signals` row whose Go hasn't settled. */
export const unsettledSql = (payload = "payload") => `json_extract(${payload}, '$.state') IN (${UNSETTLED_STATES.map(state => `'${state}'`).join(", ")})`;

export type ReachAgent = { id: string; name: string; workspaceId?: string; projectId?: string; canCreate?: boolean };
export type ReachInventory = { agents: ReachAgent[]; workspaces: { id: string; projectId: string }[] };
