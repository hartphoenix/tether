import { createTurnControls } from './turn-button';
import { iconSvg } from './icons';
import type { RelinkCandidate } from '../recents/relink-candidates';

export const LOST_FILE_LABEL = 'File not found';

/** Shared document-row presentation. Surfaces supply their own navigation and controls. */
export function createFolioFileButton(file: {
  name: string; path: string; pinned?: boolean; missing?: boolean; lost?: boolean; count?: number; time?: string;
}): HTMLButtonElement {
  const button = document.createElement('button');
  button.className = 'file' + (file.missing || file.lost ? ' missing' : '') + (file.lost ? ' lost' : '');
  button.innerHTML = '<span class="pin" hidden></span><span class="file-label"><span class="name"></span><span class="file-path"><bdi dir="ltr"></bdi></span></span><span class="attention tether-badge" hidden></span><span class="time"></span>';
  const name = button.querySelector<HTMLElement>('.name')!;
  name.textContent = file.name;
  if (file.lost) {
    // The file is gone from its saved path; the row opens the relink list.
    const mark = document.createElement('span');
    mark.className = 'lost-mark'; mark.setAttribute('role', 'img'); mark.setAttribute('aria-label', LOST_FILE_LABEL);
    mark.innerHTML = iconSvg('file-question-mark');
    name.prepend(mark);
  }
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

/** How a relink candidate's match reads to assistive technology and in its tooltip. */
function relinkMatchLabel(match: number): string {
  return match === 1 ? 'Same content' : `${Math.round(match * 100)}% match`;
}

/** One relink candidate: its file name, its folder, and a meter filled to how closely it matches. */
export function createRelinkCandidate(candidate: RelinkCandidate, folder: string, choose: () => void): HTMLLIElement {
  const item = document.createElement('li'), button = document.createElement('button');
  button.type = 'button'; button.className = 'relink-candidate';
  button.innerHTML = '<span class="file-label"><span class="name"></span><span class="file-path"><bdi dir="ltr"></bdi></span></span>';
  button.querySelector<HTMLElement>('.name')!.textContent = candidate.path.slice(candidate.path.lastIndexOf('/') + 1);
  button.querySelector<HTMLElement>('.file-path bdi')!.textContent = folder;
  if (candidate.match !== null) {
    const meter = document.createElement('span');
    meter.className = 'relink-match'; meter.setAttribute('role', 'img');
    meter.setAttribute('aria-label', relinkMatchLabel(candidate.match)); meter.title = relinkMatchLabel(candidate.match);
    meter.style.setProperty('--match', String(candidate.match));
    button.append(meter);
  }
  button.onclick = choose;
  item.append(button);
  return item;
}
