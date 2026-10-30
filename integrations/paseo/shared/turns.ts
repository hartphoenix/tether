export type TurnBehavior = "steer" | "interrupt" | "queue";
export type HostSubscription = {
  documentId: string; path: string; machineId: string; agentId: string; hostId: string;
  owner: string; availability?: string; label?: string; behavior: TurnBehavior; signalId?: string;
  /** Host session receiving this role's invitations; absent in legacy registrations. */
  recipientId?: string;
};
export type HostSignal = HostSubscription & {
  signalId: string; operationId: string; requestedAt: string; text: string;
  state: "pending" | "dispatching" | "accepted" | "completed" | "failed" | "uncertain";
  acceptedAt?: string; reason?: string; position?: unknown;
  /** Optional observed blockers for a pending press. Hosts may omit this. */
  wait?: { agentWorking?: boolean; input?: "draft" | "dialog" };
  /** A handoff sends a prompt without granting a Go registration. */
  handoff?: boolean;
  create?: { workspaceId: string; templateId?: string };
};

export type ReachAgent = { id: string; name: string; workspaceId?: string; projectId?: string; canCreate?: boolean };
export type ReachInventory = { agents: ReachAgent[]; workspaces: { id: string; projectId: string }[] };
