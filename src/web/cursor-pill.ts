let dismissActivePill: (() => void) | undefined;

/** A top-layer pill follows the pointer without stealing clicks or being clipped by a drawer. */
export function bindCursorPill(button: HTMLElement, pill: HTMLElement, options: { focus?: boolean } = {}): void {
  pill.classList.add('tether-pill', 'tether-pill--cursor');
  pill.setAttribute('aria-hidden', 'true');
  pill.setAttribute('popover', 'manual');
  pill.hidden = true;
  const hide = () => {
    pill.hidePopover?.(); pill.hidden = true; pill.remove();
    if (dismissActivePill === hide) dismissActivePill = undefined;
  };
  const show = (x: number, y: number) => {
    if (button.matches(':disabled')) { hide(); return; }
    if (dismissActivePill !== hide) dismissActivePill?.();
    dismissActivePill = hide;
    if (!pill.isConnected) button.append(pill);
    pill.hidden = false;
    pill.showPopover?.();
    pill.style.left = `${x}px`;
    pill.style.top = `${y - 12}px`;
  };
  button.addEventListener('pointermove', event => show(event.clientX, event.clientY));
  if (options.focus) button.addEventListener('focus', () => {
    const rect = button.getBoundingClientRect();
    show(rect.left + rect.width / 2, rect.top);
  });
  button.addEventListener('keydown', event => { if (event.key === 'Escape') hide(); });
  for (const event of ['pointerleave', 'pointerdown', 'click', 'blur']) button.addEventListener(event, hide);
}
