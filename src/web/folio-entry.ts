import { mountFolio } from "./folio";
import type { FolioOptions } from "./folio";

const options: FolioOptions = JSON.parse(
  document.getElementById("folio-options")!.textContent!,
);
const stylesLoaded = getComputedStyle(document.documentElement)
  .getPropertyValue("--tether-folio-styles").trim() === "loaded";
if (stylesLoaded) {
  mountFolio(document.getElementById("folio-root")!, {
    idPrefix: "",
    openBrowser: url => {
      // Keep a frame in the entry file: WebKit otherwise reports a shared chunk as the caller.
      console.info("tether:open-browser:" + url);
      return true;
    },
    ...options,
    themeRoot: document.documentElement,
  });
} else {
  document.querySelector("#folio-boot p")!.textContent =
    "Tether could not load its styles. Reload to try again.";
}
