import type { AgentSkillReview } from "../cli/agent-skills";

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
  let reviewDialog: HTMLDialogElement | undefined;
  let finishReview: (() => void) | undefined;
  const message = (text: string) => { element.hidden = false; element.textContent = text; };
  const post = async (action: string, tag: string) => {
    const response = await fetch(`${api}/updates/${action}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ tag }) });
    if (!response.ok) throw new Error("Update action failed");
  };
  const skillRequest = async (action: string, body?: unknown) => {
    const response = await fetch(`${api}/updates/skills${action}`, { cache: "no-store", ...(body === undefined ? {} : {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    }) });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error?.message ?? "Could not review agent instructions. Try again.");
    return result;
  };
  const openReviews = async () => {
    if (reviewDialog) { reviewDialog.focus(); return; }
    const dialog = document.createElement("dialog");
    reviewDialog = dialog;
    dialog.setAttribute("aria-label", "Review agent instructions");
    dialog.className = "tether-skill-review tether-dialog";
    const title = document.createElement("h2"); title.textContent = "Review agent instructions";
    const explanation = document.createElement("p"); explanation.textContent = "Tether has updated instructions. Accept them, keep your copy, or work through a merge with your agent. Your app update can finish either way.";
    const status = document.createElement("p"); status.setAttribute("role", "status");
    const content = document.createElement("div");
    finishReview = () => { content.replaceChildren(); status.textContent = "All agent instructions have been reviewed."; };
    const close = document.createElement("button"); close.textContent = "×"; close.setAttribute("aria-label", "Close"); close.className = "review-close"; close.onclick = () => dialog.close();
    dialog.append(title, explanation, status, content, close);
    dialog.addEventListener("close", () => { dialog.remove(); reviewDialog = undefined; finishReview = undefined; element.querySelector<HTMLButtonElement>("[data-skill-review]")?.focus(); });
    document.body.append(dialog); dialog.showModal();
    let busy = false;
    const button = (label: string, action: () => Promise<void>) => {
      const node = document.createElement("button"); node.type = "button"; node.textContent = label;
      node.onclick = async () => {
        if (busy) return;
        busy = true; status.textContent = "";
        const buttons = [...content.querySelectorAll("button")]; buttons.forEach(item => item.disabled = true);
        try { await action(); } catch (cause) { status.textContent = (cause as Error).message; }
        finally { busy = false; buttons.forEach(item => item.disabled = false); }
      };
      return node;
    };
    const list = async () => {
      const entries: Array<{ id: string; path: string }> = await skillRequest("");
      const reviews: AgentSkillReview[] = await Promise.all(entries.map(entry => skillRequest("/read", { id: entry.id })));
      content.replaceChildren();
      if (!reviews.length) { status.textContent = "All agent instructions have been reviewed."; return; }
      for (const review of reviews) {
        const card = document.createElement("section"); card.className = "review-card"; card.dataset.skillId = review.id;
        if (reviews.length > 1) {
          const parts = review.path.split("/").filter(Boolean);
          const location = parts.includes(".codex") ? "Codex" : parts.includes(".claude") ? "Claude Code" : parts.at(-3) ?? "Installed copy";
          const heading = document.createElement("h3"); heading.textContent = `${parts.at(-2) ?? "Agent instructions"} — ${location}`; heading.title = review.path; card.append(heading);
        }
        const decide = async (action: string) => {
          await skillRequest("/decide", { id: review.id, revision: review.revision, action });
          await list(); await check();
        };
        const merge = button("Ask my agent to merge", async () => {
          await navigator.clipboard.writeText(review.mergePrompt);
          merge.textContent = "Prompt copied — paste in agent chat";
          merge.dataset.copied = "true";
        });
        const actions = document.createElement("div"); actions.className = "review-actions";
        actions.append(button("Accept new version", () => decide("replace")), button("Keep old version", () => decide("keep")), merge);
        const details = document.createElement("details"), summary = document.createElement("summary"); summary.textContent = "Compare instructions";
        const comparison = document.createElement("div"); comparison.className = "review-comparison";
        for (const [label, text] of [["Your installed instructions", review.current], ["Updated instructions", review.proposed]]) {
          const section = document.createElement("section"), heading = document.createElement("h3"), pre = document.createElement("pre");
          heading.textContent = label!; pre.textContent = text!; section.append(heading, pre); comparison.append(section);
        }
        details.append(summary, comparison); card.append(actions, details); content.append(card);
      }
    };
    try { await list(); } catch (cause) {
      status.textContent = (cause as Error).message;
      content.append(button("Retry", list));
    }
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
  let offerElement: HTMLElement | undefined;
  let offerKey = "";
  let offerBusy = false;
  // A completed offer stays until its Done button, even after status reads stop offering it.
  let offerDone = false;
  element.addEventListener("tether-notice-mounted", () => { if (offerElement) element.after(offerElement); });
  const renderOffer = (state: any) => {
    if (offerBusy || offerDone) return;
    const offer = state.installing ? null : state.tetherballOffer;
    if (!offer) { offerElement?.remove(); offerElement = undefined; offerKey = ""; return; }
    if (offerElement && offerKey === offer.revision) return;
    offerElement?.remove();
    offerKey = offer.revision;
    const card = document.createElement("section"); offerElement = card;
    card.className = "tether-offer tether-notice";
    card.dataset.tetherballOffer = "";
    card.setAttribute("aria-label", "Optional Tetherball skill");
    const title = document.createElement("h2"); title.textContent = "Think together with Tetherball";
    const description = document.createElement("p");
    description.textContent = "An agent skill for developing ideas together in a shared document that gets clearer, not longer, as you progress.";
    const destination = document.createElement("select"); destination.setAttribute("aria-label", "Skills directory");
    for (const item of offer.destinations) {
      const option = document.createElement("option"); option.value = item.id; option.textContent = item.directory; destination.append(option);
    }
    const location = document.createElement("p");
    location.textContent = offer.destinations.length ? "Install alongside tether-review:" : "Ask your agent to help choose where to install it.";
    card.append(title, description, location);
    if (offer.destinations.length > 1) card.append(destination);
    else if (offer.destinations.length) {
      const path = document.createElement("code"); path.textContent = `${offer.destinations[0].directory}/tetherball`; card.append(path);
    }
    if (offer.destinations.length) {
      const preserved = document.createElement("p"); preserved.textContent = "Your existing review skill and customizations stay intact."; card.append(preserved);
    }
    const actions = document.createElement("div"); actions.className = "offer-actions";
    const status = document.createElement("p"); status.setAttribute("role", "status");
    const install = document.createElement("button"); install.type = "button"; install.dataset.primary = ""; install.textContent = offer.destinations.length ? "Install Tetherball" : "Copy setup prompt";
    const dismiss = document.createElement("button"); dismiss.type = "button"; dismiss.textContent = "Not now";
    const read = document.createElement("a"); read.textContent = "Read the SKILL.md"; read.href = "#tetherball-skill";
    const close = () => { card.remove(); if (offerElement === card) offerElement = undefined; offerKey = ""; offerDone = false; };
    const request = async (action: string, body: unknown) => {
      const response = await fetch(`${api}/updates/tetherball/${action}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      if (!response.ok) { const result = await response.json(); throw new Error(result.error?.message ?? "Could not complete the request."); }
    };
    const decide = async (action: "install" | "dismiss") => {
      offerBusy = true; install.disabled = dismiss.disabled = true; status.textContent = "";
      try {
        await request("decide", { action, revision: offer.revision, destination: destination.value });
        // The next successful status read removes the completed offer in every view.
        if (action === "install") {
          offerDone = true;
          const done = document.createElement("p"); done.setAttribute("role", "status"); done.textContent = "Tetherball is installed. Ask your agent to use /tetherball to think through a question together.";
          const finish = document.createElement("button"); finish.type = "button"; finish.dataset.primary = ""; finish.textContent = "Done"; finish.onclick = close;
          const finished = document.createElement("div"); finished.className = "offer-actions"; finished.append(finish);
          card.replaceChildren(title, done, finished); finish.focus();
        } else close();
      } catch (cause) { status.textContent = (cause as Error).message; }
      finally { offerBusy = false; install.disabled = dismiss.disabled = false; void check(); }
    };
    install.onclick = () => {
      if (offer.destinations.length) { void decide("install"); return; }
      const prompt = "Help me install the optional Tetherball skill bundled with Tether. Run tether setup --help, help me choose my agent skills directory, and preserve my existing skill customizations.";
      if (!navigator.clipboard?.writeText) { status.textContent = prompt; return; }
      void navigator.clipboard.writeText(prompt).then(() => { status.textContent = "Copied. Paste this into your agent chat."; }, () => { status.textContent = prompt; });
    };
    dismiss.onclick = () => void decide("dismiss");
    read.onclick = event => { event.preventDefault(); void request("open", {}).catch(cause => { status.textContent = (cause as Error).message; }); };
    actions.append(install, dismiss, read); card.append(actions, status); element.after(card);
  };
  const render = (state: any, force: boolean) => {
    clearTimeout(hideTimer);
    if (!state) { element.hidden = true; element.replaceChildren(); return; }
    syncPackage(state);
    const update = state.available;
    const skillNotice = state.agentSkillReviewNeeded ? "Agent instructions need review. " : "";
    const addSkillReview = () => {
      if (!state.agentSkillReviewNeeded) return;
      const review = document.createElement("button"); review.textContent = "Review agent instructions"; review.dataset.skillReview = "";
      review.onclick = () => void openReviews(); element.append(" ", review);
    };
    if (!update) {
      const hide = () => { element.hidden = true; element.replaceChildren(); };
      if (!state.managed && !skillNotice) { hide(); return; }
      const failing = state.checkError && (force || (state.prolongedFailure && !quietFailure));
      const text = state.failed ? "The last Tether update failed. Run tether doctor for details. "
        : force && state.unavailableReason ? `Tether can't check for updates on this installation. ${state.unavailableReason} `
        : failing ? `${force ? "Couldn't check for updates." : "Tether hasn't been able to check for updates for two days."} ${state.checkError} `
        : force ? `Tether${state.version ? ` ${state.version}` : ""} is up to date. ` : "";
      if (!skillNotice && !text) { hide(); return; }
      element.hidden = false;
      element.replaceChildren(document.createTextNode(skillNotice + text));
      const ok = () => action("OK", () => render(last, false));
      if (!state.failed && failing) element.append(retry(force ? "Try again" : "Check now"), " | ", settle());
      else if (text && force) {
        element.append(ok());
        if (!state.unavailableReason) hideTimer = setTimeout(() => render(last, false), 8000);
      }
      addSkillReview();
      return;
    }
    if (force && packageButton) { popupOpen = true; packageButton.setAttribute("aria-expanded", "true"); }
    element.hidden = packageButton ? !popupOpen : false;
    element.replaceChildren(document.createTextNode(skillNotice), document.createTextNode(state.failed ? "Update failed. " : ""), document.createTextNode(`Tether update available: version ${update.version}. `));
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
    addSkillReview();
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
      renderOffer(state);
      // After an update, the first view to notice opens the new release notes in a new tab.
      if (state.releaseNotesPending && !notesRequested) {
        notesRequested = true;
        void fetch(`${api}/updates/release-notes/open`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })
          .then(response => { if (!response.ok) notesRequested = false; }, () => { notesRequested = false; });
      }
      if (!state.agentSkillReviewNeeded) finishReview?.();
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
          if (!state.agentSkillReviewNeeded) return;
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
  return () => { lifecycle.abort(); clearTimeout(checkTimer); clearTimeout(hideTimer); reviewDialog?.remove(); offerElement?.remove(); };
}
