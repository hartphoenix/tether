// A toolbar owns one open menu, including menus portaled outside its DOM subtree.
// Resolve the owner from the trigger when opening, so moving host controls keeps working.
const openMenus = new WeakMap<Element, () => void>();

export function registerMenu(trigger: HTMLButtonElement, close: () => void) {
  let toolbar: Element | null = null;
  const closed = () => {
    if (toolbar && openMenus.get(toolbar) === close) openMenus.delete(toolbar);
    toolbar = null;
    trigger.setAttribute('aria-expanded', 'false');
  };
  return {
    opened(menu: HTMLElement) {
      closed();
      toolbar = trigger.closest('[data-tether-toolbar], [role="toolbar"]');
      const previous = toolbar && openMenus.get(toolbar);
      if (previous && previous !== close) previous();
      if (toolbar) openMenus.set(toolbar, close);
      trigger.setAttribute('aria-expanded', 'true');
      menu.querySelector<HTMLElement>('button:not(:disabled), input:not(:disabled), [tabindex="0"]')?.focus({ preventScroll: true });
    },
    closed,
  };
}

/** Shared lifecycle for dropdowns; closing never takes focus from the next menu. */
export function createMenu(trigger: HTMLButtonElement, menu: HTMLElement) {
  const doc = trigger.ownerDocument;
  const close = () => { menu.hidden = true; registration.closed(); };
  const registration = registerMenu(trigger, close);
  const open = () => { menu.hidden = false; registration.opened(menu); };
  const outside = (event: Event) => {
    if (event.target instanceof doc.defaultView!.Node && !menu.contains(event.target) && !trigger.contains(event.target)) close();
  };
  const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') close(); };
  doc.addEventListener('pointerdown', outside);
  doc.addEventListener('keydown', escape);
  return {
    close,
    open,
    toggle() { if (menu.hidden) open(); else close(); },
    destroy() { close(); doc.removeEventListener('pointerdown', outside); doc.removeEventListener('keydown', escape); },
  };
}
