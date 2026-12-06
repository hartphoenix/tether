import { renderRelaunchNotice } from "./relaunch-notice";

export const FILE_CONFLICT_MESSAGE = "This file changed elsewhere. Your unsaved version has not been overwritten.";
export const RECOVERED_DRAFT_CONFLICT_MESSAGE = "Recovered draft: the file changed. Review your draft before saving or reload the file.";
export const RECOVERED_DRAFT_NOTICE = "Recovered unsaved draft.";
const DEFAULT_NOTICE_TIMEOUT = 4_000;
export type NoticeAction = { label: string; run: () => void };

/** Reader notice presentation, independent of document state and toolbar controls. */
export function createReaderNotice(notice: HTMLElement) {
  let noticeTimer: ReturnType<typeof setTimeout> | undefined;
  let destroyed = false;
  notice.classList.add("wm-notice", "tether-notice");
  const compact = notice.classList.contains("tether-notice--compact");

  /** With actions, the notice stays until replaced and wraps its text beside its buttons. */
  let shown = 0;
  /** Returns this notice's token, which `clearNotice` takes. */
  /** `command` shows a command to paste into Terminal (command-view.ts) after the message; the notice then stays. */
  function setNotice(message: string, timeout = DEFAULT_NOTICE_TIMEOUT, actions: readonly NoticeAction[] = [], command?: HTMLElement): number {
    shown++;
    if (noticeTimer !== undefined) {
      clearTimeout(noticeTimer);
      noticeTimer = undefined;
    }
    if (destroyed) return shown;
    // A notice that stays until replaced wraps, so its whole message can be read.
    notice.classList.toggle("tether-notice--compact", compact && !actions.length && !command && timeout > 0);
    if (renderRelaunchNotice(notice, message)) return shown;
    notice.textContent = message;
    if (message && command) notice.append(command);
    if (message && (actions.length || command)) {
      for (const action of actions) {
        const button = notice.ownerDocument.createElement("button");
        button.type = "button";
        button.textContent = action.label;
        button.addEventListener("click", action.run);
        notice.append(" ", button);
      }
      return shown;
    }
    if (message && timeout > 0 && Number.isFinite(timeout)) {
      noticeTimer = setTimeout(() => {
        notice.textContent = "";
        noticeTimer = undefined;
      }, timeout);
    }
    return shown;
  }

  return {
    setNotice,
    /** Clear the notice only if it is still the one `token` names. */
    clearNotice(token: number) { if (token === shown) setNotice(""); },
    destroy() {
      destroyed = true;
      if (noticeTimer !== undefined) {
        clearTimeout(noticeTimer);
        noticeTimer = undefined;
      }
    },
  };
}

/** The caller owns conflict/save state, navigation and Reload disk; this only paints the bar. */
export function renderReviewBar(bar: HTMLElement, state: {
  conflicted: boolean; hunks: number; readOnly: boolean; message?: string;
}): void {
  const { conflicted, hunks, readOnly, message } = state;
  const reviewing = !conflicted && hunks > 0;
  const conflictMessage = bar.querySelector<HTMLElement>("#conflict-message")!;
  const reloadButton = bar.querySelector<HTMLButtonElement>("#reload")!;
  const nextChangeButton = bar.querySelector<HTMLButtonElement>("#next-change")!;
  const previousChangeButton = bar.querySelector<HTMLButtonElement>("#previous-change")!;
  const saveReviewButton = bar.querySelector<HTMLButtonElement>("#save-review")!;
  const revertReviewButton = bar.querySelector<HTMLButtonElement>("#revert-review")!;
  nextChangeButton.hidden = previousChangeButton.hidden = saveReviewButton.hidden = revertReviewButton.hidden = !reviewing;
  for (const group of bar.querySelectorAll<HTMLElement>(".wm-review-navigation, .wm-review-actions")) group.hidden = !reviewing;
  revertReviewButton.disabled = readOnly;
  reloadButton.hidden = reviewing;
  if (message !== undefined) conflictMessage.textContent = message;
  if (reviewing) conflictMessage.textContent = `${hunks} ${hunks === 1 ? "change" : "changes"} to review`;
  bar.classList.toggle("is-review", reviewing);
  bar.hidden = !conflicted && !reviewing;
}
