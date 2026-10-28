import type { z } from "zod";
import type { PluginButtonContentProps, PluginButtonRegistration, PluginClientContext } from '@getpaseo/plugin/client';
import { useEffect, useRef, useSyncExternalStore } from 'react';
import { View } from 'react-native';
import { mountComponentStyles, showComponentNotice } from '../../../src/web/component-styles';
import { createAgentMenu, bindAgentMenu } from '../../../src/web/agent-menu';
import type { AgentChoices } from '../../../src/server/agent-reach';
import folioCss from '../../../src/web/folio.css' with { type: 'text' };
import { agentDocumentsRpc, agentMenuRpc, openRpc, type FolioEntry } from '../shared/contracts';
import { getState, subscribeState } from './state';
import { goBadge, renderGoDocuments, type GoRole } from './go-docs';
import { isDesktop } from './web';

type Entry = { workspace: string; rows: FolioEntry[]; revision: string; generation?: string; pending: boolean; listeners: Set<() => void>; registration?: PluginButtonRegistration };

/** The host owns placement and popover dismissal; Tether owns only its content. */
export function startGoDocuments(client: PluginClientContext): () => void {
  if (!isDesktop()) return () => {};
  const lifetime = new AbortController(), entries = new Map<string, Entry>();
  const releaseComponents = mountComponentStyles(document);
  document.documentElement.classList.add('tether-go-docs-host');
  const style = document.createElement('style'); style.textContent = folioCss; document.head.append(style);
  let releaseAgents = () => {};
  const notice = (message: string) => showComponentNotice(document, message);
  const action = async (entry: Entry, input: Omit<z.infer<typeof agentMenuRpc.input>, 'generation' | 'workspaceId'>) => {
    const generation = getState().connection?.generation;
    if (!generation || generation !== entry.generation) throw new Error('Tether connection changed. Reopen the documents pill.');
    return client.rpc(agentMenuRpc, { ...input, generation, workspaceId: entry.workspace });
  };
  const menu = (entry: Entry, role: GoRole, row: FolioEntry, x: number, y: number) => {
    if (!row.documentId) return;
    const documentId = row.documentId;
    createAgentMenu({
      identity: id => { const agent = entry.rows.flatMap(r => r.agents ?? []).find(a => a.agentId === id); return agent ? { id, name: agent.name, icon: agent.icon, colorSlot: agent.colorSlot, kind: 'agent' } : undefined; },
      hasGo: id => entry.rows.some(r => r.agents?.some(a => a.agentId === id)),
      go: { ready: agentId => row.agents?.some(a => a.agentId === agentId && a.state === 'ready') === true, send: async agentId => { await action(entry, { action: 'go', documentId, agentId, operationId: crypto.randomUUID() }); entry.revision = ''; refresh(); } },
      remove: async agentId => { await action(entry, { action: 'remove', documentId, agentId }); entry.revision = ''; refresh(); },
      saveName: async (agentId, name) => { await action(entry, { action: 'rename', documentId, agentId, name }); entry.revision = ''; refresh(); },
      prompt: async request => (await action(entry, { action: 'prompt', documentId: request.documentId ?? documentId, agentId: request.agentId, additional: request.additional }) as { prompt: string }).prompt,
      reach: {
        list: async () => await action(entry, { action: 'reach', documentId }) as AgentChoices,
        send: async input => { await action(entry, { ...input, documentId, action: 'send' }); },
      },
      chat: {
        available: async agentId => (await action(entry, { action: 'chat-available', documentId, agentId }) as { available: boolean }).available,
        open: async agentId => { await action(entry, { action: 'chat', documentId, agentId }); },
      },
      notice,
    }).open(role.agentId, x, y, documentId);
  };
  const register = (id: string, entry: Entry) => {
    const role = entry.rows[0]?.agents?.[0];
    const presentation = { label: role ? `${role.name} · ${entry.rows.length}` : 'Documents', visible: !!role };
    if (entry.registration) { entry.registration.update(presentation); return; }
    const useRows = () => useSyncExternalStore(listener => { entry.listeners.add(listener); return () => { entry.listeners.delete(listener); }; }, () => entry.rows);
    const Badge = () => {
      const rows = useRows(), ref = useRef<View>(null);
      useEffect(() => {
        const mount = ref.current as unknown as HTMLElement | null, row = rows[0], role = row?.agents?.[0];
        if (!mount || !row || !role) return;
        mount.replaceChildren(goBadge(role));
        const target = mount.closest<HTMLElement>('button, [role="button"]') ?? mount;
        return bindAgentMenu(target, (x, y) => menu(entry, role, row, x, y));
      }, [rows]);
      return <View ref={ref} />;
    };
    const Content = (props: PluginButtonContentProps) => {
      const rows = useRows(), ref = useRef<View>(null);
      useEffect(() => {
        const mount = ref.current as unknown as HTMLElement | null;
        if (!mount || props.context !== 'agent' || props.agentId !== id) return;
        const panel = document.createElement('div'); mount.append(panel);
        renderGoDocuments(panel, rows, { menu: (role, row, x, y) => menu(entry, role, row, x, y), notice,
          open: async row => {
            if (!entry.generation || getState().connection?.generation !== entry.generation) throw new Error('Tether connection changed. Reopen the documents pill.');
            await client.rpc(openRpc, { generation: entry.generation, workspaceId: props.workspaceId,
              ...(row.documentId ? { documentId: row.documentId } : { path: row.path }) });
            props.close();
          } });
        return () => panel.remove();
      }, [rows]);
      return <View ref={ref} />;
    };
    entry.registration = client.addComposerPill({ id: 'tether-go-documents', workspaceId: entry.workspace, agentId: id,
      button: { title: 'Assigned documents', icon: Badge, ...presentation, behavior: { kind: 'popover', Content } } });
  };
  const refresh = () => {
    const state = getState(), generation = state.connection?.generation;
    const revision = JSON.stringify([generation, state.folioRevision, state.status.connected]);
    for (const [id, entry] of entries) {
      if (!generation || !state.status.connected) {
        entry.registration?.update({ visible: false }); entry.revision = ''; continue;
      }
      if (entry.pending || entry.revision === revision) continue;
      entry.pending = true;
      void client.rpc(agentDocumentsRpc, { generation, agentId: id }).then(({ rows }) => {
        if (lifetime.signal.aborted || entries.get(id) !== entry || getState().connection?.generation !== generation) return;
        entry.rows = rows; entry.generation = generation; entry.revision = revision;
        register(id, entry);
        for (const listener of entry.listeners) listener();
      }).catch(() => { entry.registration?.update({ visible: false }); entry.revision = revision; })
        .finally(() => { entry.pending = false; if (!lifetime.signal.aborted) refresh(); });
    }
  };
  const upsert = (id: string, workspace: string | undefined, archived?: string | null) => {
    const old = entries.get(id);
    if (old && (old.workspace !== workspace || archived)) { old.registration?.remove(); entries.delete(id); }
    if (workspace && !archived && !entries.has(id)) entries.set(id, { workspace, rows: [], revision: '', pending: false, listeners: new Set() });
  };
  const unsubscribe = subscribeState(refresh);
  void client.paseo.agents.list({ subscribe: {}, signal: lifetime.signal }).then(({ subscription }) => {
    if (lifetime.signal.aborted) { void subscription.release(); return; }
    releaseAgents = () => { void subscription.release(); };
    subscription.subscribe({
      snapshot: ({ entries: agents }) => {
        const current = new Set(agents.map(({ agent }) => agent.id));
        for (const [id, entry] of entries) if (!current.has(id)) { entry.registration?.remove(); entries.delete(id); }
        for (const { agent } of agents) upsert(agent.id, agent.workspaceId, agent.archivedAt);
        refresh();
      },
      update: message => {
        if (lifetime.signal.aborted || message.type !== 'agent_update') return;
        const update = message.payload;
        if (update.kind === 'upsert') upsert(update.agent.id, update.agent.workspaceId, update.agent.archivedAt);
        else { entries.get(update.agentId)?.registration?.remove(); entries.delete(update.agentId); }
        refresh();
      },
    });
  }).catch(() => {});
  return () => { lifetime.abort(); unsubscribe(); releaseAgents(); for (const entry of entries.values()) entry.registration?.remove(); entries.clear(); style.remove(); document.documentElement.classList.remove('tether-go-docs-host'); releaseComponents(); };
}
