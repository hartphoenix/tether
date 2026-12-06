export type UpdateNotice = {
  /** Show the update status the service sent over the view's socket. */
  receive(state: unknown): void;
  dispose(): void;
};

/**
 * Shared reader and Folio update UI. The service sends update status over the view's socket when the view connects
 * and when it changes; the notice asks only when the user checks by hand.
 */
/** `command` shows a Tether command, in full with its copy button (command-view.ts), once the service has said where Tether is. */
export function mountUpdateNotice(element: HTMLElement, api: string, reportError?: (message: string) => void, beforeInstall?: () => Promise<void>, reload = true, menuCheck?: HTMLButtonElement, packageButton?: HTMLButtonElement, command?: (args: string) => HTMLElement | undefined): UpdateNotice {
  const lifecycle = new AbortController();
  const listen = (target: EventTarget, type: string, callback: EventListener) => target.addEventListener(type, callback, { signal: lifecycle.signal });
  let popupOpen = false;
  const closePopup = () => {
    popupOpen = false;
    packageButton?.setAttribute("aria-expanded", "false");
    if (element.hasAttribute("data-update-popover")) element.hidden = true;
  };
  if (packageButton) {
    packageButton.onclick = () => {
      popupOpen = !popupOpen; element.hidden = !popupOpen;
      packageButton.setAttribute("aria-expanded", String(popupOpen));
    };
    listen(document, "pointerdown", event => {
      if (event.target instanceof Node && !element.contains(event.target) && !packageButton.contains(event.target)) closePopup();
    });
    listen(document, "keydown", event => {
      if ((event as KeyboardEvent).key === "Escape" && popupOpen) { closePopup(); packageButton.focus(); }
    });
  }
  let pending = false;
  let installing = false;
  let installTimer: ReturnType<typeof setTimeout> | undefined;
  const message = (text: string, shown?: HTMLElement) => { element.hidden = false; element.replaceChildren(text, ...shown ? [shown] : []); };
  /** The message, and a command to paste into Terminal when the page knows it: in full, with its copy button. */
  const withCommand = (said: string, lead: string, args: string): [string, ...HTMLElement[]] => {
    const shown = command?.(args);
    return shown ? [`${said} ${lead}`, shown] : [said];
  };
  const post = async (action: string, tag: string) => {
    const response = await fetch(`${api}/updates/${action}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ tag }) });
    if (!response.ok) throw new Error("Update action failed");
  };
  let forceQueued = false;
  let quietFailure = false;
  let hideTimer: ReturnType<typeof setTimeout> | undefined;
  let last: any;
  const action = (label: string, run: () => void) => {
    const node = document.createElement("button"); node.type = "button"; node.textContent = label; node.onclick = run; return node;
  };
  const show = (text: string | [string, ...HTMLElement[]], ...actions: HTMLElement[]) => {
    clearTimeout(hideTimer);
    if (packageButton) { element.removeAttribute("data-update-popover"); closePopup(); }
    element.hidden = false;
    const [said, ...shown] = typeof text === "string" ? [text] : text;
    element.replaceChildren(document.createTextNode(said), ...shown);
    actions.forEach((node, index) => element.append(index ? " | " : "", node));
  };
  const retry = (label: string) => action(label, () => void check());
  const settle = () => action("Dismiss", () => { quietFailure = true; render(last, false); });
  const syncPackage = (state: any) => {
    if (!packageButton) return;
    packageButton.hidden = !state.available;
    element.toggleAttribute("data-update-popover", Boolean(state.available || state.installing));
    if (!state.available && !state.installing) closePopup();
  };
  const render = (state: any, force: boolean) => {
    clearTimeout(hideTimer);
    if (!state) { element.hidden = true; element.replaceChildren(); return; }
    syncPackage(state);
    const update = state.available;
    if (!update) {
      const hide = () => { element.hidden = true; element.replaceChildren(); };
      if (!state.managed) { hide(); return; }
      const failing = state.checkError && (force || (state.prolongedFailure && !quietFailure));
      const [failedText, ...failedCommand] = withCommand("The last Tether update failed.", "To see why, paste this command in Terminal:", "doctor");
      const text = state.failed ? `${failedText} `
        : force && state.unavailableReason ? `Tether can't check for updates on this installation. ${state.unavailableReason} `
        : failing ? `${force ? "Couldn't check for updates." : "Tether hasn't been able to check for updates for two days."} ${state.checkError} `
        : force ? `Tether${state.version ? ` ${state.version}` : ""} is up to date. ` : "";
      if (!text) { hide(); return; }
      element.hidden = false;
      element.replaceChildren(document.createTextNode(text));
      if (state.failed) element.append(...failedCommand);
      const ok = () => action("OK", () => render(last, false));
      if (!state.failed && failing) element.append(retry(force ? "Try again" : "Check now"), " | ", settle());
      else if (text && force) {
        element.append(ok());
        if (!state.unavailableReason) hideTimer = setTimeout(() => render(last, false), 8000);
      }
      return;
    }
    if (force && packageButton) { popupOpen = true; packageButton.setAttribute("aria-expanded", "true"); }
    element.hidden = packageButton ? !popupOpen : false;
    element.replaceChildren(document.createTextNode(state.failed ? "Update failed. " : ""), document.createTextNode(`Tether update available: version ${update.version}. `));
    const install = document.createElement("button");
    install.textContent = "Install";
    install.onclick = async () => {
      install.disabled = true;
      startInstalling();
      try { await beforeInstall?.(); await post("install", update.tag); }
      catch { stopInstalling(); (reportError ?? message)("Could not start update. Try again shortly."); render(last, false); }
    };
    const notes = document.createElement("a");
    notes.textContent = "Release Notes";
    notes.href = update.notes;
    notes.target = "_blank";
    notes.rel = "noopener noreferrer";
    const dismiss = document.createElement("button");
    dismiss.textContent = "Dismiss";
    dismiss.onclick = async () => {
      dismiss.disabled = true;
      try { await post("dismiss", update.tag); accept({ ...last, available: null }, false); }
      catch { dismiss.disabled = false; (reportError ?? message)("Could not dismiss the update notice. Try again shortly."); }
    };
    element.append(notes, " | ", install, " | ", dismiss);
  };
  // The service stops to install and the view reconnects to the new one; a status from it ends the wait.
  const startInstalling = () => {
    installing = true;
    message("Installing Tether update…");
    clearTimeout(installTimer);
    installTimer = setTimeout(() => { if (installing) message(...withCommand("The update is taking longer than expected.", "If Tether doesn't come back, paste this command in Terminal:", "daemon start")); }, 300_000);
  };
  const stopInstalling = () => { installing = false; clearTimeout(installTimer); };
  let notesRequested = false;
  /** A status the service sent, or answered to a check by hand (`force`). */
  const accept = (state: any, force: boolean) => {
    if (lifecycle.signal.aborted || !state) return;
    last = state;
    // After an update, the first view to notice opens the new release notes in a new tab.
    if (state.releaseNotesPending && !notesRequested) {
      notesRequested = true;
      void fetch(`${api}/updates/release-notes/open`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })
        .then(response => { if (!response.ok) notesRequested = false; }, () => { notesRequested = false; });
    }
    if (menuCheck) menuCheck.hidden = !state.managed;
    if (state.installing) { syncPackage(state); if (!installing) startInstalling(); return; }
    if (installing) {
      stopInstalling();
      if (!state.failed && !state.available) {
        if (reload) { location.reload(); return; }
        message("Tether updated. Your document remains open.");
        return;
      }
    }
    render(state, force);
  };
  const check = async () => {
    if (lifecycle.signal.aborted) return;
    // A manual check always answers, even when another is in flight.
    quietFailure = false; show("Checking for updates…");
    if (pending) { forceQueued = true; return; }
    pending = true;
    try {
      const response = await fetch(`${api}/updates/check`, { cache: "no-store", method: "POST", headers: { "content-type": "application/json" }, body: "{}", signal: AbortSignal.any([lifecycle.signal, AbortSignal.timeout(30_000)]) });
      if (!response.ok) throw new Error("Unavailable");
      const state = await response.json();
      // A queued check renders its own, fresher answer.
      if (!forceQueued) accept(state, true);
    } catch {
      if (!lifecycle.signal.aborted && !forceQueued) {
        const [text, ...shown] = withCommand("Couldn't reach Tether to check for updates.", "If Tether is stopped, start it with this command in Terminal:", "daemon start");
        show([`${text} `, ...shown], retry("Try again"), settle());
      }
    } finally {
      pending = false;
      if (forceQueued && !lifecycle.signal.aborted) { forceQueued = false; void check(); }
    }
  };
  if (menuCheck) menuCheck.onclick = () => void check();
  return {
    receive: state => accept(state, false),
    dispose: () => { lifecycle.abort(); clearTimeout(installTimer); clearTimeout(hideTimer); },
  };
}
