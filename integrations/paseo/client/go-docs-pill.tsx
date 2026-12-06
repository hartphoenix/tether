import { goDocumentActions, type GoDocumentAction } from '../../../src/shared/folio-document-actions';
import { openFolioDocumentMenu } from '../../../src/web/folio-menu';
import { registerComposerPill } from './composer-pills';
import type { TurnPress } from '../../../src/web/turn-button';
import type { z } from "zod";
import type { PluginButtonContentProps, PluginButtonRegistration, PluginClientContext } from '@getpaseo/plugin/client';
import { useEffect, useRef } from 'react';
import { View } from 'react-native';
import { mountComponentStyles, showComponentNotice } from '../../../src/web/component-styles';
import { bindAgentMenu } from '../../../src/web/agent-menu';
import folioCss from '../../../src/web/folio.css' with { type: 'text' };
import { documentMenuRpc, agentDocumentsRpc, agentMenuRpc, openRpc, type FolioEntry, type GoAgent } from '../shared/contracts';
import { getState, subscribeState, useTetherState } from './state';
import { goBadge, renderGoDocuments, type GoRole } from './go-docs';
import { isDesktop } from './web';
import { openGoAgentMenu } from './go-agent-menu';

/** One agent's documents as one load returned them, with the connection they belong to. */
type Loaded = { rows: FolioEntry[]; revealFiles: boolean; generation: string };
type Entry = { workspace: string; presentation?: string; registration?: PluginButtonRegistration; loading?: Promise<Loaded>; reload?: () => void };

// The popover's own states: a quiet loading animation, and a failure with its retry.
const ownCss = `
.tether-go-docs-loading { display:flex; justify-content:center; padding:14px; }
.tether-go-docs-loading::before { content:""; width:14px; height:14px; border-radius:50%; border:2px solid var(--tether-muted, currentColor); border-top-color:transparent; opacity:.6; animation:tether-go-docs-spin 900ms linear infinite; }
@keyframes tether-go-docs-spin { to { rotate:1turn; } }
@media (prefers-reduced-motion: reduce) { .tether-go-docs-loading::before { animation-duration:3s; } }
.tether-go-docs-failure { display:flex; flex-direction:column; gap:8px; align-items:flex-start; padding:4px 2px; max-width:260px; }
.tether-go-docs-failure p { margin:0; }
`;

/**
 * The Go menu on each chat's composer. Whether a chat shows it, and its badge, come from Tether over the plugin's live
 * connection; its documents load only when it opens, through a query for that agent alone. The host owns placement and popover
 * dismissal; Tether owns only its content.
 */
export function startGoDocuments(client: PluginClientContext): () => void {
  if (!isDesktop()) return () => {};
  const lifetime = new AbortController(), entries = new Map<string, Entry>();
  const releaseComponents = mountComponentStyles(document);
  document.documentElement.classList.add('tether-go-docs-host');
  const style = document.createElement('style'); style.textContent = folioCss + ownCss; document.head.append(style);
  let releaseAgents = () => {};
  const notice = (message: string) => showComponentNotice(document, message);
  const role = (id: string): GoAgent | undefined => getState().goAgents[`paseo:${id}`];
  /** Asks for the same agent while one load runs share it; the plugin server retries a failure that may pass by itself. */
  const load = (id: string, entry: Entry): Promise<Loaded> => {
    const { connection, status } = getState(), generation = connection?.generation;
    if (!generation || !status.connected) return Promise.reject(new Error(status.error ? `Tether isn’t connected: ${status.error}` : 'Tether isn’t connected. Wait a moment, then try again.'));
    return entry.loading ??= client.rpc(agentDocumentsRpc, { generation, agentId: id })
      .then(({ rows, revealFiles }) => ({ rows, revealFiles, generation }))
      .finally(() => { entry.loading = undefined; });
  };
  const current = (loaded: Loaded) => {
    if (getState().connection?.generation !== loaded.generation) throw new Error('Tether connection changed. Reopen the documents pill.');
    return loaded.generation;
  };
  const action = async (entry: Entry, loaded: Loaded, input: Omit<z.infer<typeof agentMenuRpc.input>, 'generation' | 'workspaceId'>) =>
    client.rpc(agentMenuRpc, { ...input, generation: current(loaded), workspaceId: entry.workspace });
  /** The agent menu for `role`; without one, for this chat's own role, found in its loaded documents. */
  const menu = (id: string, entry: Entry, loaded: Loaded, role: GoRole | undefined, row: FolioEntry | undefined, x: number, y: number) => {
    const shown = role ?? loaded.rows.flatMap(row => row.agents ?? []).find(agent => agent.receiverId === `paseo:${id}`);
    if (!shown) { notice('This agent has no documents now.'); return; }
    openGoAgentMenu({ role: shown, row, rows: loaded.rows, x, y, notice, ownChat: shown.receiverId === `paseo:${id}`,
      action: input => action(entry, loaded, input), changed: () => entry.reload?.() });
  };

  const Badge = ({ id }: { id: string }) => {
    const ref = useRef<View>(null);
    const shown = useTetherState(state => JSON.stringify(state.goAgents[`paseo:${id}`] ?? null));
    useEffect(() => {
      const mount = ref.current as unknown as HTMLElement | null, owned = JSON.parse(shown) as GoAgent | null, entry = entries.get(id);
      if (!mount || !owned || !entry) return;
      mount.replaceChildren(goBadge(owned));
      const target = mount.closest<HTMLElement>('button, [role="button"]') ?? mount;
      const mark = () => { if (!target.classList.contains('tether-go-docs-pill')) target.classList.add('tether-go-docs-pill'); };
      mark();
      const observer = new MutationObserver(mark);
      observer.observe(target, { attributes: true, attributeFilter: ['class'] });
      mount.classList.add('tether-go-docs-icon');
      // The agent's own menu needs a document to act through, so it loads that agent's documents first: it opens on a click.
      const unbind = bindAgentMenu(target, (x, y) => { void load(id, entry).then(loaded => menu(id, entry, loaded, undefined, undefined, x, y), error => notice(error instanceof Error ? error.message : 'Couldn’t load this agent’s documents.')); });
      return () => { observer.disconnect(); unbind(); target.classList.remove('tether-go-docs-pill'); };
    }, [shown]);
    return <View ref={ref} />;
  };

  const Content = ({ id, ...props }: PluginButtonContentProps & { id: string }) => {
    const ref = useRef<View>(null);
    useEffect(() => {
      const mount = ref.current as unknown as HTMLElement | null, entry = entries.get(id);
      if (!mount || !entry || props.context !== 'agent' || props.agentId !== id) return;
      const panel = document.createElement('div'); mount.append(panel);
      let closeDocumentMenu = () => {}, closeConfirm = () => {}, open = true, shown = false;
      let revision = getState().folioRevision;
      const loading = () => { const spinner = document.createElement('div'); spinner.className = 'tether-go-docs-loading'; spinner.setAttribute('role', 'status'); spinner.setAttribute('aria-label', 'Loading documents'); panel.className = ''; panel.replaceChildren(spinner); };
      const failed = (error: unknown) => {
        const box = document.createElement('div'); box.className = 'tether-go-docs-failure'; box.setAttribute('role', 'alert');
        const text = document.createElement('p');
        text.textContent = `Couldn’t load this agent’s documents. ${error instanceof Error ? error.message : ''}`.trim();
        const retry = document.createElement('button'); retry.type = 'button'; retry.className = 'tether-button'; retry.textContent = 'Retry';
        retry.onclick = () => show(false);
        box.append(text, retry); panel.className = ''; panel.replaceChildren(box); shown = false;
      };
      const rendered = (loaded: Loaded) => {
        const documentAction = async (row: FolioEntry, name: string, confirmed = false): Promise<void> => {
          const result = await client.rpc(documentMenuRpc, { generation: current(loaded), workspaceId: entry.workspace, documentId: row.documentId!, action: name as GoDocumentAction, ...(confirmed ? { confirmed: true } : {}) });
          if (result.confirmationRequired) {
            const dialog = document.createElement('dialog'); dialog.className = 'tether-dialog'; dialog.setAttribute('aria-label', 'Confirm archive');
            dialog.innerHTML = '<p>Archive retention is immediate. Delete this Folio entry and its conversation?</p><div class="tether-dialog-actions"><button class="tether-button" data-cancel>Cancel</button><button class="tether-button" data-confirm>Confirm</button></div>';
            closeConfirm = () => { dialog.close(); dialog.remove(); };
            dialog.querySelector<HTMLButtonElement>('[data-cancel]')!.onclick = closeConfirm;
            dialog.querySelector<HTMLButtonElement>('[data-confirm]')!.onclick = () => { closeConfirm(); void documentAction(row, name, true).catch(error => notice(error.message)); };
            dialog.oncancel = closeConfirm; document.body.append(dialog); dialog.showModal(); return;
          }
          if (result.copiedPath !== undefined) { await navigator.clipboard.writeText(result.copiedPath); notice('File path copied.'); }
          else show(true);
        };
        closeDocumentMenu();
        renderGoDocuments(panel, loaded.rows, {
          documentMenu: (row, x, y) => { closeDocumentMenu(); closeDocumentMenu = openFolioDocumentMenu({ file: row, allowed: goDocumentActions, revealFiles: loaded.revealFiles, x, y, notice, action: name => documentAction(row, name) }); },
          menu: (role, row, x, y) => menu(id, entry, loaded, role, row, x, y), notice,
          send: async (row, agentId) => await action(entry, loaded, { action: 'go', documentId: row.documentId!, agentId, operationId: crypto.randomUUID() }) as TurnPress,
          open: async (row, openThreads) => {
            await client.rpc(openRpc, { generation: current(loaded), workspaceId: props.workspaceId, ...(openThreads ? { openThreads: true } : {}),
              ...(row.documentId ? { documentId: row.documentId } : { path: row.path }) });
            props.close();
          } });
        shown = true;
      };
      /** A change while open reloads in place; a first load or a retry shows the loading animation. */
      function show(quiet: boolean): void {
        if (!quiet || !shown) loading();
        load(id, entry!).then(loaded => { if (open) rendered(loaded); }, error => { if (open) failed(error); });
      }
      entry.reload = () => show(true);
      const off = subscribeState(() => {
        const next = getState().folioRevision;
        if (next !== revision) { revision = next; if (next !== undefined) show(true); }
      });
      show(false);
      return () => { open = false; off(); if (entry.reload) entry.reload = undefined; closeDocumentMenu(); closeConfirm(); panel.remove(); };
    }, [props.context === 'agent' ? props.agentId : undefined]);
    return <View ref={ref} />;
  };

  /** Show, update or hide one chat's Go menu from what Tether last said; no request. It stays while Tether can't be reached, and says so when opened. */
  const present = (id: string, entry: Entry) => {
    const owned = role(id);
    const visible = !!owned;
    const presentation = { title: owned?.name ?? 'Documents', label: owned?.name ?? 'Documents', visible };
    const key = JSON.stringify(presentation);
    if (entry.presentation === key) return;
    entry.presentation = key;
    if (entry.registration) { entry.registration.update(presentation); return; }
    if (!visible) return;
    // Paseo requires nonempty labels; the pill's scoped CSS hides this visual label.
    entry.registration = registerComposerPill(client, { id: 'tether-go-documents', workspaceId: entry.workspace, agentId: id,
      button: { icon: () => <Badge id={id} />, ...presentation, behavior: { kind: 'popover', Content: props => <Content {...props} id={id} /> } } });
  };
  const refresh = () => { for (const [id, entry] of entries) present(id, entry); };
  const upsert = (id: string, workspace: string | undefined, archived?: string | null) => {
    const old = entries.get(id);
    if (old && (old.workspace !== workspace || archived)) { old.registration?.remove(); entries.delete(id); }
    if (workspace && !archived && !entries.has(id)) entries.set(id, { workspace });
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
