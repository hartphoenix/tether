import { createFolioFileButton } from '../../../src/web/folio-row';
import { agentColor } from '../../../src/web/agent-colors';
import { turnIcon } from '../../../src/web/turn-icons';
import { bindAgentMenu } from '../../../src/web/agent-menu';
import type { FolioEntry } from '../shared/contracts';

export type GoRole = NonNullable<FolioEntry['agents']>[number];
export function goBadge(role: GoRole): HTMLElement {
  const badge = document.createElement('span');
  badge.className = 'tether-go-docs-badge';
  badge.style.color = role.colorSlot ? agentColor(role.colorSlot) : 'var(--tether-muted)';
  badge.innerHTML = turnIcon(role.icon);
  badge.setAttribute('aria-label', role.name);
  return badge;
}

/** Folio's document renderer, with role state instead of review counts or controls. */
export function renderGoDocuments(root: HTMLElement, rows: readonly FolioEntry[], options: {
  open(row: FolioEntry): Promise<void>; menu(role: GoRole, row: FolioEntry, x: number, y: number): void; notice(message: string): void;
}): void {
  root.className = 'tether-folio tether-go-docs';
  root.setAttribute('aria-label', 'Assigned documents');
  const elements = rows.map(file => {
    const row = document.createElement('div'); row.className = 'file-row';
    row.dataset.documentId = file.documentId ?? file.path;
    const button = createFolioFileButton({ name: file.name, path: file.path.replace(/^\/Users\/[^/]+(?=\/|$)/, '~'), missing: file.missing, pinned: file.pinned });
    button.disabled = file.missing;
    button.onclick = () => { void options.open(file).catch(error => options.notice(error instanceof Error ? error.message : 'Could not open the document.')); };
    row.append(button);
    for (const role of file.agents ?? []) {
      const state = document.createElement('span'); state.className = 'tether-go-docs-state';
      const badge = goBadge(role);
      bindAgentMenu(badge, (x, y) => options.menu(role, file, x, y));
      const label = document.createElement('span'); label.textContent = role.state;
      state.title = role.reason ?? `${role.name}: ${role.state}`;
      state.append(badge, label); row.append(state);
    }
    return row;
  });
  if (!elements.length) { const empty = document.createElement('p'); empty.textContent = 'No assigned documents.'; root.replaceChildren(empty); }
  else root.replaceChildren(...elements);
}
