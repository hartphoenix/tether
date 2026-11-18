import { mountFolio, type FolioOptions } from "./folio";
import { openFolioBrowser } from "./folio-browser.js";
import { createReconnectLoop } from "./reconnect";
import { viewIsVisible } from "./view-activity";
import { describeError } from "../shared/errors";
import { answered, responseFailure, type ApiFailure } from "./api-error";

const options: FolioOptions = JSON.parse(document.getElementById("folio-options")!.textContent!);
const root = document.getElementById("folio-root")!;
const api = options.apiBase ?? "./api";
const notice = document.querySelector("#folio-boot p")!;
const stylesLoaded = () => getComputedStyle(document.documentElement).getPropertyValue("--tether-folio-styles").trim() === "loaded";
const retry = document.querySelector<HTMLAnchorElement>("#folio-boot a")!;
retry.textContent = "Retry";
let mounted = false;
let disposeFolio: (() => void) | undefined;
const connection = createReconnectLoop({
  run: async signal => {
    const response = await answered(`${api}/snapshot`, { credentials: "same-origin", signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]) });
    if (!response.ok) throw await responseFailure(response);
    const snapshot = await response.json();
    signal.throwIfAborted();
    if (mounted) return;
    if (!stylesLoaded()) throw new Error("Styles unavailable");
    mounted = true;
    connection.dispose();
    disposeFolio = mountFolio(root, { ...snapshot.options, ...options, idPrefix: "", openBrowser: openFolioBrowser, initialSnapshot: snapshot, themeRoot: document.documentElement });
  },
  onError: error => {
    if (!stylesLoaded()) { notice.textContent = "Tether could not load its styles. Reload to try again."; retry.textContent = "Reload Tether"; return; }
    const shown = describeError(error as ApiFailure, "folio");
    notice.textContent = shown.detail ? `${shown.message} ${shown.detail}` : shown.message;
  },
});
retry.onclick = event => { event.preventDefault(); if (!stylesLoaded()) { location.reload(); return; } if (viewIsVisible()) connection.refresh(); };
const wake = () => { if (!mounted && viewIsVisible()) connection.wake(); };
const visibility = () => { if (viewIsVisible()) wake(); else connection.pause(); };
document.addEventListener("visibilitychange", visibility);
window.addEventListener("tether-host-state", visibility);
window.addEventListener("online", wake);
window.addEventListener("pageshow", wake);
window.addEventListener("pagehide", event => {
  connection.pause();
  if (!event.persisted) {
    connection.dispose();
    disposeFolio?.();
    document.removeEventListener("visibilitychange", visibility);
    window.removeEventListener("tether-host-state", visibility);
    window.removeEventListener("online", wake);
    window.removeEventListener("pageshow", wake);
  }
});
wake();
