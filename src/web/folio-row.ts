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
