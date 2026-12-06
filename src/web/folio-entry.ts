import { mountFolio, type FolioOptions } from "./folio";
import { openFolioBrowser } from "./folio-browser.js";

const options: FolioOptions = JSON.parse(document.getElementById("folio-options")!.textContent!);
const root = document.getElementById("folio-root")!;
const stylesLoaded = () => getComputedStyle(document.documentElement).getPropertyValue("--tether-folio-styles").trim() === "loaded";

/**
 * The Folio mounts at once and loads its options, appearance and files from the service, so its settings and
 * whatever has loaded stay usable while the rest loads or fails. Without its styles it can't show anything
 * usable: the page's own notice stays, with its reload link.
 */
if (stylesLoaded()) {
  const dispose = mountFolio(root, { ...options, idPrefix: "", openBrowser: openFolioBrowser, themeRoot: document.documentElement, optionsFromService: true });
  window.addEventListener("pagehide", event => { if (!event.persisted) dispose(); });
} else {
  document.querySelector("#folio-boot")!.classList.add("is-failed");
  document.querySelector("#folio-boot p")!.textContent = "Tether couldn't load its styles. Reload to try again.";
}
