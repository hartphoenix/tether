import { mountFolio } from "./folio";
import type { FolioOptions } from "./folio";

const options: FolioOptions = JSON.parse(
  document.getElementById("folio-options")!.textContent!,
);
mountFolio(document.getElementById("folio-root")!, {
  ...options,
  themeRoot: document.documentElement,
});
