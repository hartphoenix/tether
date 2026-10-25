import type { Delivery } from "./state";

// Paseo 0.12 panel navigation; the pinned 0.9 SDK types predate this optional method.
// https://paseo.sh/docs/plugins/reference
export type AgentNavigation = { openAgent?: (input: { agentId: string; serverId?: string }) => void | Promise<void> };
export type ResolveAgentChat = (input: { generation: string; documentId: string; roleId: string }) => Promise<{ agentId: string; hostId: string }>;

export async function openAgentChat(intent: Delivery, resolve: ResolveAgentChat, open: NonNullable<AgentNavigation["openAgent"]>, serverId: string, isCurrent: () => boolean): Promise<void> {
  if (intent.kind !== "agent-chat") throw new Error("Expected an agent chat intent.");
  const receiver = await resolve({ generation: intent.generation, documentId: intent.documentId, roleId: intent.roleId });
  if (!isCurrent()) throw new Error("The navigation context changed.");
  await open({ agentId: receiver.agentId, serverId });
}
