import type { ThemeDesign, ThemeId } from "../shared/themes";
export type FolioPageOptions = {
  apiBase?: string;
  stateKey?: string;
  settingsUrl?: string;
  settingsOnly?: boolean;
  /** Give setup questions stable URLs in the local feedback staging surface. */
  settingsStepUrls?: boolean;
  embedded?: boolean;
  shared?: boolean;
  pageFind?: boolean;
  pickFiles?: boolean;
  /** Compatibility name used by the daemon's optional native picker. */
  pickerAvailable?: boolean;
  locateFiles?: boolean;
  importPackages?: boolean;
  exportPackages?: boolean;
  serviceControls?: boolean;
  uiScale?: number;
  commentTextSize?: number;
  defaultDocumentZoom?: number;
  theme?: ThemeId;
  design?: ThemeDesign;
};
