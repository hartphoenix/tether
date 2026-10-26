/** Submit with the platform chord; advertise it only under the pointer. */
export function bindSubmitShortcut(field: HTMLTextAreaElement, button: HTMLButtonElement, hint = true): void {
  field.addEventListener('keydown', event => {
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter' && !event.isComposing) {
      event.preventDefault();
      button.click();
    }
  });
  if (!hint) return;
  const pill = button.ownerDocument.createElement('span');
  pill.className = 'tether-pill tether-pill--cursor tether-pill--hint';
  pill.textContent = '⌘↵';
  pill.setAttribute('aria-hidden', 'true');
  pill.setAttribute('popover', 'manual');
  pill.hidden = true;
  const hide = () => { pill.hidePopover?.(); pill.hidden = true; pill.remove(); };
  button.addEventListener('pointermove', event => {
    if (button.disabled) { hide(); return; }
    if (!pill.isConnected) button.append(pill);
    pill.hidden = false;
    pill.showPopover?.();
    pill.style.left = `${event.clientX}px`;
    pill.style.top = `${event.clientY - 12}px`;
  });
  button.addEventListener('pointerleave', hide);
  button.addEventListener('pointerdown', hide);
  button.addEventListener('click', hide);
  button.addEventListener('blur', hide);
}
