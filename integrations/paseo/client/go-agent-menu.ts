import type { z } from "zod";
import { createAgentMenu } from '../../../src/web/agent-menu';
import type { AgentChoices } from '../../../src/server/agent-reach';
import { agentMenuRpc, type FolioEntry } from '../shared/contracts';
import type { GoRole } from './go-docs';

export type GoAgentAction = (input: Omit<z.infer<typeof agentMenuRpc.input>, 'generation' | 'workspaceId'>) => Promise<unknown>;
/** The same agent menu for composer pills, document rows and turn chips. */
export function openGoAgentMenu(options: {
  role: GoRole; row?: FolioEntry; ownChat?: boolean; rows: FolioEntry[]; x: number; y: number;
  action: GoAgentAction; changed(): void; notice(message: string): void;
}): void {
  // A registration authorizes global rename without selecting a document for other actions.
  const documentId = (options.row ?? options.rows[0])?.documentId;
  if (!documentId) return;
  createAgentMenu({
    documentContext: !!options.row,
    identity: id => { const agent = options.rows.flatMap(r => r.agents ?? []).find(a => a.agentId === id); return agent ? { id, name: agent.name, icon: agent.icon, colorSlot: agent.colorSlot, kind: 'agent' } : undefined; },
    hasGo: id => options.rows.some(r => r.agents?.some(a => a.agentId === id)),
    go: { ready: agentId => options.row?.agents?.some(a => a.agentId === agentId && a.state === 'ready') === true, send: async agentId => { await options.action({ action: 'go', documentId, agentId, operationId: crypto.randomUUID() }); options.changed(); } },
    remove: async agentId => { await options.action({ action: 'remove', documentId, agentId }); options.changed(); },
    saveName: async (agentId, name) => { await options.action({ action: 'rename', documentId, agentId, name }); options.changed(); },
    prompt: async request => (await options.action({ action: 'prompt', documentId: request.documentId ?? documentId, agentId: request.agentId, additional: request.additional }) as { prompt: string }).prompt,
    reach: {
      list: async () => await options.action({ action: 'reach', documentId }) as AgentChoices,
      send: async input => { await options.action({ ...input, documentId, action: 'send' }); },
    },
    chat: options.ownChat ? undefined : {
      available: async agentId => (await options.action({ action: 'chat-available', documentId, agentId }) as { available: boolean }).available,
      open: async agentId => { await options.action({ action: 'chat', documentId, agentId }); },
    },
    notice: options.notice,
  }).open(options.role.agentId, options.x, options.y, documentId);
}
