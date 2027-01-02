import type { PaseoApi, PaseoAgentListResult, PaseoWorkspaceListResult } from "@getpaseo/client";
import type { PluginServerHost } from "@getpaseo/plugin/server";
import type { ReachInventory } from "../shared/turns";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export type Position = { epoch: string; seq: number };
export type TimelinePage = {
  entries: { seq: number; item: { type: string; text?: string; clientMessageId?: string; messageId?: string } }[];
  endCursor: Position | null; startCursor: Position | null; hasOlder: boolean; hasNewer: boolean; epoch: string;
};
export type AgentSnapshot = { status: string; archivedAt?: string | null; pendingPermissions?: unknown[]; lastError?: unknown; activeTurn?: unknown };
export type TurnAgentHandle = {
  refresh(): Promise<{ agent: AgentSnapshot } | null>;
  send(text: string, options: { messageId: string; activeTurnBehavior: "steer" | "interrupt" }): Promise<void>;
  timeline: { refetch(options?: { direction?: "tail" | "after"; cursor?: Position; limit?: number; projection?: "canonical" }): Promise<TimelinePage> };
  subscribe(fn: () => void): () => void;
};
export type TurnHost = { hostId: string; home: string; agent(id: string): TurnAgentHandle; inventory?(): Promise<ReachInventory>; createAgent?(workspaceId: string, templateId: string | undefined, operationId: string): Promise<string>; disconnected(fn: () => void): () => void; close(): Promise<void> };

export function paseoHome(): string {
  const raw = process.env.PASEO_HOME ?? join(homedir(), ".paseo");
  return resolve(raw.startsWith("~/") ? join(homedir(), raw.slice(2)) : raw);
}

/** Adapts Paseo's live startup API (`server.paseo`) and host identity (`server.host`) into a `TurnHost`. */
export function createTurnHost(paseo: PaseoApi, host: Pick<PluginServerHost, "id">, home = paseoHome()): TurnHost {
  const hostId = host.id;
  if (!/^[a-zA-Z0-9][a-zA-Z0-9:._-]{0,255}$/.test(hostId)) throw new Error("Paseo host identity is unavailable.");
  return {
    hostId, home,
    agent: id => paseo.agents.ref(id) as unknown as TurnAgentHandle,
    inventory: async () => {
      const agents: ReachInventory["agents"] = [], workspaces: ReachInventory["workspaces"] = [];
      let cursor: string | undefined;
      do {
        const page: PaseoAgentListResult = await paseo.agents.list({ filter: { includeArchived: false }, sort: [{ key: "updated_at", direction: "desc" }], page: { limit: 100, ...(cursor ? { cursor } : {}) } });
        agents.push(...page.entries.map(({ agent }) => ({ id: `paseo:${agent.id}`, name: agent.title || agent.id, workspaceId: agent.workspaceId, projectId: undefined, canCreate: !!agent.provider && !!agent.model })));
        cursor = page.pageInfo.hasMore ? page.pageInfo.nextCursor ?? undefined : undefined;
      } while (cursor);
      cursor = undefined;
      do {
        const page: PaseoWorkspaceListResult = await paseo.workspaces.list({ page: { limit: 100, ...(cursor ? { cursor } : {}) } });
        for (const workspace of page.entries) {
          if (workspace.projectId) workspaces.push({ id: workspace.id, projectId: workspace.projectId });
        }
        cursor = page.pageInfo.hasMore ? page.pageInfo.nextCursor ?? undefined : undefined;
      } while (cursor);
      for (const agent of agents) agent.projectId = workspaces.find(w => w.id === agent.workspaceId)?.projectId;
      return { agents, workspaces };
    },
    createAgent: async (workspaceId, templateId, operationId) => {
      let template = templateId ? (await paseo.agents.ref(templateId.replace(/^paseo:/, "")).refresh())?.agent : undefined;
      if (!template || template.archivedAt || !template.provider || !template.model) {
        let cursor: string | undefined;
        do {
          const page: PaseoAgentListResult = await paseo.agents.list({ filter: { includeArchived: false }, sort: [{ key: "updated_at", direction: "desc" }], page: { limit: 100, ...(cursor ? { cursor } : {}) } });
          template = page.entries.map(({ agent }) => agent).find(agent => agent.workspaceId === workspaceId && agent.provider && agent.model);
          cursor = page.pageInfo.hasMore ? page.pageInfo.nextCursor ?? undefined : undefined;
        } while (!template && cursor);
      }
      if (!template?.provider || !template.model) throw new Error("No agent in this workspace supplies a provider and model.");
      const agent = await paseo.workspaces.ref(workspaceId).agents.create({ config: { provider: `${template.provider}/${template.model}` }, idempotencyKey: operationId });
      return `paseo:${agent.id}`;
    },
    // `server.paseo` is owned by the Paseo plugin runtime and auto-reconnects over IPC.
    disconnected: () => () => {},
    close: async () => {},
  };
}
