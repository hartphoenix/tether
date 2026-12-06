import { createFolioFileButton, bindFolioRow, createFolioAgentControls, appendFolioThreads } from '../../../src/web/folio-row';
import { agentColor } from '../../../src/web/agent-colors';
import { turnIcon } from '../../../src/web/turn-icons';
import type { TurnAgent, TurnPress } from '../../../src/web/turn-button';
import type { FolioEntry } from '../shared/contracts';

export type GoRole = NonNullable<FolioEntry['agents']>[number];
export function goBadge(role: Pick<GoRole, 'name' | 'icon' | 'colorSlot'>): HTMLElement {
  const badge = document.createElement('span');
  badge.className = 'tether-go-docs-badge';
  badge.style.color = role.colorSlot ? agentColor(role.colorSlot) : 'var(--tether-muted)';
  badge.innerHTML = turnIcon(role.icon);
  badge.setAttribute('aria-label', role.name);
  return badge;
}

/** A Folio row segment, with the same dots, threads badge and gestures. */
export function renderGoDocuments(root: HTMLElement, rows: readonly FolioEntry[], options: {
  documentMenu?(row: FolioEntry, x: number, y: number): void;
  open(row: FolioEntry, openThreads?: boolean): Promise<void>; send(row: FolioEntry, agentId: string): Promise<TurnPress>; menu(role: GoRole, row: FolioEntry, x: number, y: number): void; notice(message: string): void;
}): void {
  root.className = 'tether-folio tether-go-docs';
  root.setAttribute('aria-label', 'Assigned documents');
  const elements = rows.map(file => {
    const row = document.createElement('div'); row.className = 'file-row';
    row.dataset.documentId = file.documentId ?? file.path;
    const button = createFolioFileButton({ name: file.name, path: file.path.replace(/^\/Users\/[^/]+(?=\/|$)/, '~'), missing: file.missing, pinned: file.pinned, count: file.attentionCount });
    button.disabled = file.missing;
    bindFolioRow(row, button, { unread: file.unread, menu: options.documentMenu ? (x, y) => options.documentMenu!(file, x, y) : undefined, open: () => options.open(file).catch(error => options.notice(error instanceof Error ? error.message : 'Could not open the document.')) });
    row.append(button);
    const agents = file.agents ?? [];
    if (agents.length) {
      const controls = createFolioAgentControls({
        identity: id => { const agent = agents.find(a => a.agentId === id); return agent ? { id, name: agent.name, icon: agent.icon, colorSlot: agent.colorSlot, kind: 'agent' } : undefined; },
        request: id => options.send(file, id), notice: options.notice,
        agentMenu: (id, x, y) => { const role = agents.find(a => a.agentId === id); if (role) options.menu(role, file, x, y); },
      });
      controls.update(agents as TurnAgent[]);
      row.append(controls.root);
    }
    appendFolioThreads(row, button, file.name, () => { void options.open(file, true).catch(error => options.notice(error instanceof Error ? error.message : 'Could not open threads.')); });
    return row;
  });
  if (!elements.length) { const empty = document.createElement('p'); empty.textContent = 'No assigned documents.'; root.replaceChildren(empty); }
  else root.replaceChildren(...elements);
}
