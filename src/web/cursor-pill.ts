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
    const place = () => {
      if (pill.hidden) return;
      const viewport = window.visualViewport;
      const left = viewport?.offsetLeft ?? 0, top = viewport?.offsetTop ?? 0;
      const width = viewport?.width ?? innerWidth, height = viewport?.height ?? innerHeight;
      pill.style.maxWidth = `${Math.max(0, width - 16)}px`;
      pill.style.boxSizing = 'border-box';
      const rect = { width: pill.offsetWidth, height: pill.offsetHeight };
      pill.style.left = `${Math.max(left + 8 + rect.width / 2, Math.min(x, left + width - 8 - rect.width / 2))}px`;
      pill.style.top = `${Math.max(top + 8 + rect.height, Math.min(y - 12, top + height - 8))}px`;
    };
    place();
    // Callers can update the caption later in the same pointer event.
    requestAnimationFrame(place);
  };
  button.addEventListener('pointermove', event => show(event.clientX, event.clientY));
  if (options.focus) button.addEventListener('focus', () => {
    const rect = button.getBoundingClientRect();
    show(rect.left + rect.width / 2, rect.top);
  });
  button.addEventListener('keydown', event => { if (event.key === 'Escape') hide(); });
  for (const event of ['pointerleave', 'pointerdown', 'click', 'blur']) button.addEventListener(event, hide);
}
