import { iconSvg } from './icons';

/** Shared by Folio and the native Go-docs segment. */
export function folioDocumentMenuMarkup(): string {
  return `<button data-pin data-action="pin">${iconSvg("pin")}<span class="menu-label">Pin</span></button><button data-action="copy-path">${iconSvg("route")}<span class="menu-label">Copy file path</span></button><button data-action="reveal">${iconSvg("folder-search")}<span class="menu-label">Reveal in Finder</span></button><button data-action="default">${iconSvg("external-link")}<span class="menu-label">Open in Default App</span></button><button data-action="export">${iconSvg("file-down")}<span class="menu-label">Export with annotations</span></button><button data-action="locate">${iconSvg("file-search")}<span class="menu-label">Locate file</span></button><button data-action="archive">${iconSvg("archive")}<span class="menu-label">Archive</span></button><button data-action="restore">${iconSvg("archive-restore")}<span class="menu-label">Restore to active</span></button><button data-action="remove-entry">${iconSvg("circle-minus")}<span class="menu-label">Remove from Folio</span></button><button data-action="delete-conversation" class="danger">${iconSvg("message-square-x")}<span class="menu-label">Delete conversation</span></button><button data-action="trash" class="danger" aria-label="Move to Trash">${iconSvg("trash-2")}<span class="menu-label">Move file to Trash</span></button>`;
}

export function configureFolioDocumentMenu(menu: HTMLElement, file: {
  pinned?: boolean; missing?: boolean; view?: string; hasConversation?: boolean;
}, caps: { locateFiles?: boolean; exportPackages?: boolean; revealFiles?: boolean }, allowed?: readonly string[]): void {
  const pin = menu.querySelector<HTMLElement>('[data-pin]')!;
  pin.innerHTML = iconSvg(file.pinned ? 'pin-off' : 'pin') + '<span class="menu-label">' + (file.pinned ? 'Unpin' : 'Pin') + '</span>';
  pin.dataset.action = file.pinned ? 'unpin' : 'pin';
  for (const button of menu.querySelectorAll<HTMLElement>('[data-action]')) {
    const action = button.dataset.action!;
    button.hidden = !!allowed && !allowed.includes(action) ||
      action === 'archive' && file.view !== 'active' ||
      action === 'restore' && file.view !== 'archive' ||
      action === 'locate' && (!file.missing || !caps.locateFiles) ||
      action === 'export' && !caps.exportPackages ||
      action === 'reveal' && caps.revealFiles === false ||
      action === 'remove-entry' && !!file.hasConversation ||
      action === 'delete-conversation' && !file.hasConversation;
  }
}

let dismiss: (() => void) | undefined;
export function openFolioDocumentMenu(options: {
  file: Parameters<typeof configureFolioDocumentMenu>[1]; allowed: readonly string[]; revealFiles: boolean;
  x: number; y: number; action(name: string): Promise<void>; notice(message: string): void;
}): () => void {
  dismiss?.();
  const origin = document.activeElement as HTMLElement | null;
  const menu = document.createElement('div');
  menu.className = 'tether-menu tether-menu--list tether-menu--folio tether-folio-document-menu';
  menu.setAttribute('role', 'menu');
  menu.innerHTML = folioDocumentMenuMarkup();
  configureFolioDocumentMenu(menu, options.file, { locateFiles: true, revealFiles: options.revealFiles }, options.allowed);
  const buttons = () => [...menu.querySelectorAll<HTMLButtonElement>('button:not([hidden])')];
  for (const button of buttons()) button.setAttribute('role', 'menuitem');
  const close = () => {
    menu.remove(); document.removeEventListener('pointerdown', outside, true); document.removeEventListener('keydown', keyboard, true);
    if (dismiss === close) dismiss = undefined;
  };
  const outside = (event: Event) => { if (!menu.contains(event.target as Node)) close(); };
  const keyboard = (event: KeyboardEvent) => {
    if (event.key === 'Escape' || event.key === 'Tab') { close(); if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); origin?.focus(); } return; }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault(); event.stopPropagation();
    const items = buttons(), index = items.indexOf(document.activeElement as HTMLButtonElement);
    items[event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : (index + (event.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length]?.focus();
  };
  menu.onclick = event => {
    const action = (event.target as HTMLElement).closest<HTMLButtonElement>('button[data-action]');
    if (!action || action.hidden) return;
    close(); void options.action(action.dataset.action!).catch(error => options.notice(error instanceof Error ? error.message : 'Document action failed.'));
  };
  document.body.append(menu);
  menu.style.position = 'fixed'; menu.style.zIndex = '100000';
  menu.style.left = Math.max(8, Math.min(options.x, innerWidth - menu.offsetWidth - 8)) + 'px';
  menu.style.top = Math.max(8, Math.min(options.y, innerHeight - menu.offsetHeight - 8)) + 'px';
  document.addEventListener('pointerdown', outside, true); document.addEventListener('keydown', keyboard, true);
  buttons()[0]?.focus(); dismiss = close;
  return close;
}
