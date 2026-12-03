import { goDocumentActions, type GoDocumentAction } from '../../../src/shared/folio-document-actions';
import { openFolioDocumentMenu } from '../../../src/web/folio-menu';
import { registerComposerPill } from './composer-pills';
import type { TurnPress } from '../../../src/web/turn-button';
import type { z } from "zod";
import type { PluginButtonContentProps, PluginButtonRegistration, PluginClientContext } from '@getpaseo/plugin/client';
import { useEffect, useRef, useSyncExternalStore } from 'react';
import { View } from 'react-native';
import { mountComponentStyles, showComponentNotice } from '../../../src/web/component-styles';
import { bindAgentMenu } from '../../../src/web/agent-menu';
import folioCss from '../../../src/web/folio.css' with { type: 'text' };
import { documentMenuRpc, agentDocumentsRpc, agentMenuRpc, openRpc, type FolioEntry } from '../shared/contracts';
import { getState, subscribeState } from './state';
import { goBadge, renderGoDocuments, type GoRole } from './go-docs';
import { isDesktop } from './web';
import { openGoAgentMenu } from './go-agent-menu';

type Entry = { workspace: string; rows: FolioEntry[]; revealFiles?: boolean; revision: string; generation?: string; pending: boolean; listeners: Set<() => void>; registration?: PluginButtonRegistration };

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
  const menu = (id: string, entry: Entry, role: GoRole, row: FolioEntry | undefined, x: number, y: number) => {
    openGoAgentMenu({ role, row, rows: entry.rows, x, y, notice, ownChat: role.receiverId === `paseo:${id}`,
      action: input => action(entry, input), changed: () => { entry.revision = ''; refresh(); } });
  };
  const register = (id: string, entry: Entry) => {
    const role = entry.rows.flatMap(row => row.agents ?? []).find(role => role.receiverId === `paseo:${id}`);
    // Paseo requires nonempty labels; the pill's scoped CSS hides this visual label.
    const presentation = { title: role?.name ?? 'Documents', label: role?.name ?? 'Documents', visible: !!role };
    if (entry.registration) { entry.registration.update(presentation); return; }
    const useRows = () => useSyncExternalStore(listener => { entry.listeners.add(listener); return () => { entry.listeners.delete(listener); }; }, () => entry.rows);
    const Badge = () => {
      const rows = useRows(), ref = useRef<View>(null);
      useEffect(() => {
        const mount = ref.current as unknown as HTMLElement | null, row = rows[0], role = row?.agents?.find(role => role.receiverId === `paseo:${id}`);
        if (!mount || !row || !role) return;
        mount.replaceChildren(goBadge(role));
        const target = mount.closest<HTMLElement>('button, [role="button"]') ?? mount;
        const mark = () => { if (!target.classList.contains('tether-go-docs-pill')) target.classList.add('tether-go-docs-pill'); };
        mark();
        const observer = new MutationObserver(mark);
        observer.observe(target, { attributes: true, attributeFilter: ['class'] });
        mount.classList.add('tether-go-docs-icon');
        const unbind = bindAgentMenu(target, (x, y) => menu(id, entry, role, undefined, x, y));
        return () => { observer.disconnect(); unbind(); target.classList.remove('tether-go-docs-pill'); };
      }, [rows]);
      return <View ref={ref} />;
    };
    const Content = (props: PluginButtonContentProps) => {
      const rows = useRows(), ref = useRef<View>(null);
      useEffect(() => {
        const mount = ref.current as unknown as HTMLElement | null;
        if (!mount || props.context !== 'agent' || props.agentId !== id) return;
        const panel = document.createElement('div'); mount.append(panel);
        let closeDocumentMenu = () => {};
        let closeConfirm = () => {};
        const documentAction = async (row: FolioEntry, name: string, confirmed = false): Promise<void> => {
          if (!entry.generation || getState().connection?.generation !== entry.generation) throw new Error('Tether connection changed. Reopen the documents pill.');
          const result = await client.rpc(documentMenuRpc, { generation: entry.generation, workspaceId: entry.workspace, documentId: row.documentId!, action: name as GoDocumentAction, ...(confirmed ? { confirmed: true } : {}) });
          if (result.confirmationRequired) {
            const dialog = document.createElement('dialog'); dialog.className = 'tether-dialog'; dialog.setAttribute('aria-label', 'Confirm archive');
            dialog.innerHTML = '<p>Archive retention is immediate. Delete this Folio entry and its conversation?</p><div class="tether-dialog-actions"><button class="tether-button" data-cancel>Cancel</button><button class="tether-button" data-confirm>Confirm</button></div>';
            closeConfirm = () => { dialog.close(); dialog.remove(); };
            dialog.querySelector<HTMLButtonElement>('[data-cancel]')!.onclick = closeConfirm;
            dialog.querySelector<HTMLButtonElement>('[data-confirm]')!.onclick = () => { closeConfirm(); void documentAction(row, name, true).catch(error => notice(error.message)); };
            dialog.oncancel = closeConfirm; document.body.append(dialog); dialog.showModal(); return;
          }
          if (result.copiedPath !== undefined) { await navigator.clipboard.writeText(result.copiedPath); notice('File path copied.'); }
          else { entry.revision = ''; refresh(); }
        };
        renderGoDocuments(panel, rows, {
          documentMenu: (row, x, y) => { closeDocumentMenu(); closeDocumentMenu = openFolioDocumentMenu({ file: row, allowed: goDocumentActions, revealFiles: entry.revealFiles === true, x, y, notice, action: name => documentAction(row, name) }); },
          menu: (role, row, x, y) => menu(id, entry, role, row, x, y), notice,
          send: async (row, agentId) => await action(entry, { action: 'go', documentId: row.documentId!, agentId, operationId: crypto.randomUUID() }) as TurnPress,
          open: async (row, openThreads) => {
            if (!entry.generation || getState().connection?.generation !== entry.generation) throw new Error('Tether connection changed. Reopen the documents pill.');
            await client.rpc(openRpc, { generation: entry.generation, workspaceId: props.workspaceId, ...(openThreads ? { openThreads: true } : {}),
              ...(row.documentId ? { documentId: row.documentId } : { path: row.path }) });
            props.close();
          } });
        return () => { closeDocumentMenu(); closeConfirm(); panel.remove(); };
      }, [rows]);
      return <View ref={ref} />;
    };
    entry.registration = registerComposerPill(client, { id: 'tether-go-documents', workspaceId: entry.workspace, agentId: id,
      button: { icon: Badge, ...presentation, behavior: { kind: 'popover', Content } } });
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
      void client.rpc(agentDocumentsRpc, { generation, agentId: id }).then(({ rows, revealFiles }) => {
        if (lifetime.signal.aborted || entries.get(id) !== entry || getState().connection?.generation !== generation) return;
        entry.rows = rows; entry.revealFiles = revealFiles; entry.generation = generation; entry.revision = revision;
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
