/** Shared reader and Folio update UI; the mount owns its listeners and polling. */
export function mountUpdateNotice(element: HTMLElement, api: string, reportError?: (message: string) => void, beforeInstall?: () => Promise<void>, reload = true, menuCheck?: HTMLButtonElement, packageButton?: HTMLButtonElement): () => void {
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
  let started = 0;
  const message = (text: string) => { element.hidden = false; element.textContent = text; };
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
  const show = (text: string, ...actions: HTMLElement[]) => {
    clearTimeout(hideTimer);
    if (packageButton) { element.removeAttribute("data-update-popover"); closePopup(); }
    element.hidden = false;
    element.replaceChildren(document.createTextNode(text));
    actions.forEach((node, index) => element.append(index ? " | " : "", node));
  };
  const retry = (label: string) => action(label, () => void check(true));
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
      const text = state.failed ? "The last Tether update failed. Run tether doctor for details. "
        : force && state.unavailableReason ? `Tether can't check for updates on this installation. ${state.unavailableReason} `
        : failing ? `${force ? "Couldn't check for updates." : "Tether hasn't been able to check for updates for two days."} ${state.checkError} `
        : force ? `Tether${state.version ? ` ${state.version}` : ""} is up to date. ` : "";
      if (!text) { hide(); return; }
      element.hidden = false;
      element.replaceChildren(document.createTextNode(text));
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
      installing = true;
      started = Date.now();
      message("Installing Tether update…");
      try { await beforeInstall?.(); await post("install", update.tag); }
      catch { installing = false; (reportError ?? message)("Could not start update. Try again shortly."); }
      void check();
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
      try { await post("dismiss", update.tag); element.hidden = true; await check(); }
      catch { dismiss.disabled = false; (reportError ?? message)("Could not dismiss the update notice. Try again shortly."); }
    };
    element.append(notes, " | ", install, " | ", dismiss);
  };
  let checkTimer: ReturnType<typeof setTimeout> | undefined;
  let notesRequested = false;
  const check = async (force = false) => {
    if (lifecycle.signal.aborted) return;
    // A manual check always answers, even when a background check is in flight.
    if (force) { quietFailure = false; show("Checking for updates…"); }
    if (pending) { forceQueued ||= force; return; }
    clearTimeout(checkTimer);
    if ((document.hidden || (window as Window & { __tetherHostState?: { visible: boolean } }).__tetherHostState?.visible === false) && !force) return;
    pending = true;
    try {
      const response = await fetch(`${api}/updates${force ? "/check" : ""}`, { cache: "no-store", ...(force ? { method: "POST", headers: { "content-type": "application/json" }, body: "{}" } : {}), signal: AbortSignal.any([lifecycle.signal, AbortSignal.timeout(30_000)]) });
      if (!response.ok) throw new Error("Unavailable");
      const state = await response.json();
      if (lifecycle.signal.aborted) return;
      last = state;
      // After an update, the first view to notice opens the new release notes in a new tab.
      if (state.releaseNotesPending && !notesRequested) {
        notesRequested = true;
        void fetch(`${api}/updates/release-notes/open`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })
          .then(response => { if (!response.ok) notesRequested = false; }, () => { notesRequested = false; });
      }
      if (menuCheck) menuCheck.hidden = !state.managed;
      // A queued manual check renders its own, fresher answer.
      if (forceQueued && !state.installing) return;
      if (state.installing) {
        syncPackage(state);
        installing = true; started ||= Date.now(); message("Installing Tether update…"); return;
      }
      if (installing) {
        installing = false;
        if (!state.failed && !state.available) {
          if (reload) { location.reload(); return; }
          message("Tether updated. Your document remains open.");
          return;
        }
      }
      render(state, force);
    } catch {
      if (lifecycle.signal.aborted) return;
      if (installing && Date.now() - started > 300_000) message("Update is taking longer. Run tether to reconnect.");
      // Failed passive checks never interrupt work or erase an existing notice.
      else if (force) show("Couldn't reach Tether to check for updates. Run tether to reconnect. ", retry("Try again"), settle());
    } finally {
      pending = false;
      if (lifecycle.signal.aborted) return;
      if (forceQueued) { forceQueued = false; void check(true); }
      else if (!document.hidden && (window as Window & { __tetherHostState?: { visible: boolean } }).__tetherHostState?.visible !== false) checkTimer = setTimeout(() => void check(), installing ? 2000 : 60_000);
    }
  };
  if (menuCheck) menuCheck.onclick = () => void check(true);
  void check();
  listen(window, "pagehide", () => clearTimeout(checkTimer));
  listen(window, "pageshow", () => void check());
  listen(document, "visibilitychange", () => void check());
  let hostVisible = (window as Window & { __tetherHostState?: { visible: boolean } }).__tetherHostState?.visible !== false;
  listen(window, "tether-host-state", () => {
    const visible = (window as Window & { __tetherHostState?: { visible: boolean } }).__tetherHostState?.visible !== false;
    if (visible !== hostVisible) { hostVisible = visible; void check(); }
  });
  return () => { lifecycle.abort(); clearTimeout(checkTimer); clearTimeout(hideTimer); };
}
