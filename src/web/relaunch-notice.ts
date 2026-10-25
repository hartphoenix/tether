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
  title.style.cssText = "font-size:18px;margin:0 0 12px";
  const instructions = doc.createElement("p");
  instructions.id = "tether-relaunch-instructions";
  instructions.textContent = "Tether lost its connection to cmux. Copy this command, run it in any cmux terminal, then try again.";
  const code = doc.createElement("code");
  code.textContent = match[1]!;
  code.style.cssText = "display:block;user-select:all;overflow-wrap:anywhere;white-space:pre-wrap;padding:12px 0";
  const feedback = doc.createElement("p");
  feedback.setAttribute("role", "status");
  feedback.style.cssText = "margin:8px 0";
  const actions = doc.createElement("div");
  actions.style.cssText = "display:flex;flex-wrap:wrap;justify-content:flex-end;gap:8px;margin-top:16px";
  const copy = doc.createElement("button");
  copy.textContent = "Copy";
  copy.onclick = async () => {
    copy.disabled = true;
    try {
      const clipboard = doc.defaultView?.navigator.clipboard;
      if (!clipboard) throw new Error("Clipboard unavailable");
      await clipboard.writeText(match[1]!);
      copy.textContent = "Copied";
      feedback.textContent = "Copied";
    } catch {
      copy.textContent = "Copy";
      feedback.textContent = "Could not copy. Select the command and copy it manually.";
    } finally { copy.disabled = false; }
  };
  const close = doc.createElement("button");
  close.textContent = "Close";
  const dismiss = () => {
    dialog.remove();
    if (previousFocus?.isConnected) previousFocus.focus({ preventScroll: true });
  };
  close.onclick = dismiss;
  dialog.addEventListener("cancel", event => { event.preventDefault(); dismiss(); });
  for (const button of [copy, close]) {
    button.type = "button";

  }
  actions.append(copy, close);
  dialog.append(title, instructions, code, feedback, actions);
  doc.body.append(dialog);
  dialog.showModal();
  copy.focus({ preventScroll: true });
  return true;
}
