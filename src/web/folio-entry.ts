import { mountFolio } from "./folio";
import { openFolioBrowser } from "./folio-browser.js";
import type { FolioOptions } from "./folio";

const options: FolioOptions = JSON.parse(
  document.getElementById("folio-options")!.textContent!,
);
const stylesLoaded = getComputedStyle(document.documentElement)
  .getPropertyValue("--tether-folio-styles").trim() === "loaded";
if (stylesLoaded) {
  mountFolio(document.getElementById("folio-root")!, {
    idPrefix: "",
    openBrowser: openFolioBrowser,
    ...options,
    themeRoot: document.documentElement,
  });
} else {
  document.querySelector("#folio-boot p")!.textContent =
    "Tether could not load its styles. Reload to try again.";
}
