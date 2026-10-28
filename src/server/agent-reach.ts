import type { HostSubscription, ReachInventory } from '../../integrations/paseo/shared/turns';

export type AgentChoice = { id: string; name: string; disabled?: boolean };
export type AgentChoices = { groups: { label: string; agents: AgentChoice[] }[]; create: boolean };

/** Each receiver appears once, in the nearest applicable group. */
export function agentChoices(input: {
  documentId: string; registrations: HostSubscription[]; names: Map<string, string>;
  documentAgents: { agentId: string }[]; inventory?: ReachInventory; hostId?: string; workspaceId?: string;
}): AgentChoices {
  const { registrations, inventory, hostId, workspaceId } = input;
  const seen = new Set<string>();
  const groups: AgentChoices['groups'] = [];
  const registered = (label: string, entries: { agentId: string; recipientId?: string; hostId?: string }[]) => {
    const agents = entries.flatMap(s => {
      const id = s.recipientId ?? s.agentId;
      if (seen.has(id)) return [];
      seen.add(id);
      return [{ id, name: input.names.get(s.agentId) ?? s.agentId,
        disabled: !inventory?.agents.some(agent => agent.id === id) || s.hostId !== hostId }];
    });
    if (agents.length) groups.push({ label, agents });
  };
  registered('On this document', input.documentAgents.map(agent => registrations.find(s => s.documentId === input.documentId && s.agentId === agent.agentId) ?? agent));
  registered('Elsewhere in this profile', registrations.filter(s => s.documentId !== input.documentId));
  const projectId = inventory?.workspaces.find(w => w.id === workspaceId)?.projectId;
  for (const [label, matches] of [
    ['In this workspace', (a: ReachInventory['agents'][number]) => a.workspaceId === workspaceId],
    ['In this project', (a: ReachInventory['agents'][number]) => !!projectId && a.projectId === projectId],
    ['On this host', () => true],
  ] as const) {
    const agents = (inventory?.agents ?? []).filter(a => !seen.has(a.id) && matches(a)).map(a => { seen.add(a.id); return { id: a.id, name: a.name }; });
    if (agents.length) groups.push({ label, agents });
  }
  const template = registrations.some(s => s.documentId === input.documentId && inventory?.agents.some(a => a.id === (s.recipientId ?? s.agentId) && a.canCreate !== false));
  return { groups, create: !!workspaceId && !!inventory && (template || inventory.agents.some(a => a.workspaceId === workspaceId && a.canCreate !== false)) };
}
