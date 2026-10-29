/** The shared themed confirmation skin, with approval only from its action button. */
export function requestConfirmation(options: {
  message: string; confirmLabel: string; title?: string; danger?: boolean;
  trigger?: HTMLElement; signal?: AbortSignal;
}): Promise<boolean> {
  if (options.signal?.aborted) return Promise.resolve(false);
  const doc = options.trigger?.ownerDocument ?? document;
  const trigger = options.trigger ?? doc.activeElement as HTMLElement | null;
  return new Promise(resolve => {
    const dialog = doc.createElement('dialog');
    dialog.className = 'settings-confirm tether-dialog tether-dialog--stacked';
    dialog.setAttribute('aria-label', options.title ?? options.message);
    const message = doc.createElement('p');
    options.message.split('\n').forEach((line, index) => {
      if (index) message.append('\n', doc.createElement('br'));
      message.append(line);
    });
    const confirm = doc.createElement('button'); confirm.type = 'button';
    confirm.textContent = options.confirmLabel; confirm.className = options.danger ? 'danger' : 'primary';
    const cancel = doc.createElement('button'); cancel.type = 'button'; cancel.textContent = 'Cancel';
    let settled = false;
    const finish = (accepted: boolean) => {
      if (settled) return;
      settled = true;
      options.signal?.removeEventListener('abort', abort);
      observer.disconnect();
      if (dialog.open) dialog.close();
      dialog.remove();
      if (trigger?.isConnected) trigger.focus({ preventScroll: true });
      resolve(accepted);
    };
    const abort = () => finish(false);
    const observer = new MutationObserver(() => { if (!dialog.isConnected) finish(false); });
    confirm.onclick = () => finish(dialog.open && dialog.isConnected);
    cancel.onclick = () => finish(false);
    dialog.addEventListener('keydown', event => { if (event.key === 'Escape') event.stopPropagation(); });
    dialog.addEventListener('cancel', event => { event.preventDefault(); finish(false); });
    dialog.addEventListener('close', () => finish(false));
    dialog.addEventListener('click', event => {
      if (event.target !== dialog) return;
      const box = dialog.getBoundingClientRect();
      if (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom) finish(false);
    });
    dialog.append(message, confirm, cancel); doc.body.append(dialog);
    observer.observe(doc.body, { childList: true, subtree: true });
    options.signal?.addEventListener('abort', abort, { once: true });
    dialog.showModal(); confirm.focus({ preventScroll: true });
  });
}
