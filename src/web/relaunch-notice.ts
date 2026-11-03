/** Self-contained so the standalone Folio page can embed the same renderer. */
export function renderRelaunchNotice(element: HTMLElement, message: string): boolean {
  const match = message.match(/(?:run this in any cmux terminal:|Placement unavailable\. In cmux, run:) `([^`]+)`/);
  if (!match) return false;
  const doc = element.ownerDocument;
  element.textContent = "";
  const existing = doc.querySelector<HTMLDialogElement>("dialog[data-tether-relaunch]");
  if (existing) return true;
  const previousFocus = doc.activeElement as HTMLElement | null;
  const dialog = doc.createElement("dialog");
  dialog.dataset.tetherRelaunch = "true";
  dialog.setAttribute("aria-label", "Reconnect Tether to cmux");
  dialog.setAttribute("aria-describedby", "tether-relaunch-instructions");
  dialog.className = "tether-dialog tether-relaunch";
  const title = doc.createElement("h2");
  title.textContent = "Reconnect Tether to cmux";
  const instructions = doc.createElement("p");
  instructions.id = "tether-relaunch-instructions";
  instructions.textContent = "Open a cmux terminal, then try this action again.";
  const actions = doc.createElement("div");
  actions.className = "tether-dialog-actions";
  const close = doc.createElement("button");
  close.textContent = "Close";
  const dismiss = () => {
    dialog.remove();
    if (previousFocus?.isConnected) previousFocus.focus({ preventScroll: true });
  };
  close.onclick = dismiss;
  dialog.addEventListener("cancel", event => { event.preventDefault(); dismiss(); });
  close.type = "button";
  actions.append(close);
  dialog.append(title, instructions, actions);
  doc.body.append(dialog);
  dialog.showModal();
  close.focus({ preventScroll: true });
  return true;
}
