/** A top-layer pill follows the pointer without stealing clicks or being clipped by a drawer. */
export function bindCursorPill(button: HTMLElement, pill: HTMLElement): void {
  pill.classList.add('tether-pill', 'tether-pill--cursor');
  pill.setAttribute('aria-hidden', 'true');
  pill.setAttribute('popover', 'manual');
  pill.hidden = true;
  const hide = () => { pill.hidePopover?.(); pill.hidden = true; pill.remove(); };
  button.addEventListener('pointermove', event => {
    if (button.matches(':disabled')) { hide(); return; }
    if (!pill.isConnected) button.append(pill);
    pill.hidden = false;
    pill.showPopover?.();
    pill.style.left = `${event.clientX}px`;
    pill.style.top = `${event.clientY - 12}px`;
  });
  for (const event of ['pointerleave', 'pointerdown', 'click', 'blur']) button.addEventListener(event, hide);
}
