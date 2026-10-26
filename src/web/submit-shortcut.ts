import { bindCursorPill } from "./cursor-pill";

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
  bindCursorPill(button, pill);
}
