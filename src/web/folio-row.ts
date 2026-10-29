import { createTurnControls } from './turn-button';
import { iconSvg } from './icons';

/** Shared document-row presentation. Surfaces supply their own navigation and controls. */
export function createFolioFileButton(file: {
  name: string; path: string; pinned?: boolean; missing?: boolean; count?: number; time?: string;
}): HTMLButtonElement {
  const button = document.createElement('button');
  button.className = 'file' + (file.missing ? ' missing' : '');
  button.innerHTML = '<span class="pin" hidden></span><span class="file-label"><span class="name"></span><span class="file-path"><bdi dir="ltr"></bdi></span></span><span class="attention tether-badge" hidden></span><span class="time"></span>';
  button.querySelector<HTMLElement>('.name')!.textContent = file.name;
  button.querySelector<HTMLElement>('.file-path bdi')!.textContent = file.path;
  const pinIcon = button.querySelector<HTMLElement>('.pin')!;
  pinIcon.hidden = !file.pinned;
  pinIcon.setAttribute('aria-label', 'Pinned');
  pinIcon.innerHTML = iconSvg('pin');
  const badge = button.querySelector<HTMLElement>('.attention')!, count = file.count ?? 0;
  badge.hidden = !count;
  badge.textContent = String(count);
  badge.setAttribute('aria-label', count + ' open conversation' + (count === 1 ? '' : 's'));
  button.querySelector<HTMLElement>('.time')!.textContent = file.time ?? '';
  return button;
}

/** Shared row gestures; file menus are optional for surfaces without document management. */
export function bindFolioRow(row: HTMLElement, button: HTMLButtonElement, options: {
  unread?: boolean; open(): void | Promise<void>; menu?(x: number, y: number): void;
}): void {
  row.classList.toggle('is-unread', options.unread === true);
  button.onclick = options.open;
  if (!options.menu) return;
  button.setAttribute('aria-haspopup', 'menu');
  row.oncontextmenu = event => { event.preventDefault(); options.menu!(event.clientX, event.clientY); };
  button.onkeydown = event => {
    if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return;
    event.preventDefault();
    const rect = button.getBoundingClientRect(); options.menu!(rect.left + 16, rect.bottom);
  };
}

export function createFolioAgentControls(options: Omit<Parameters<typeof createTurnControls>[0], 'compact'>) {
  const controls = createTurnControls({ ...options, compact: true });
  controls.root.classList.add('folio-agents');
  return controls;
}

/** A sibling target opens threads without nesting a button inside the document link. */
export function appendFolioThreads(row: HTMLElement, button: HTMLButtonElement, name: string, open: () => void): void {
  const attention = button.querySelector<HTMLElement>('.attention')!;
  if (!attention.hidden) {
    const threads = document.createElement('button');
    threads.type = 'button'; threads.className = 'folio-threads attention tether-badge';
    threads.textContent = attention.textContent;
    threads.setAttribute('aria-label', `Open threads for ${name}: ${attention.textContent} open conversations`);
    threads.onclick = open;
    row.append(threads);
  }
  attention.remove();
}
