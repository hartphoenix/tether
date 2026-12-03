import type { ThemeDesign, ThemeId } from "../shared/themes";
export type FolioPageOptions = {
  apiBase?: string;
  stateKey?: string;
  settingsUrl?: string;
  settingsOnly?: boolean;
  embedded?: boolean;
  pageFind?: boolean;
  pickFiles?: boolean;
  /** Compatibility name used by the daemon's optional native picker. */
  pickerAvailable?: boolean;
  locateFiles?: boolean;
  /** Whether the host can show a file in Finder: macOS only. */
  revealFiles?: boolean;
  importPackages?: boolean;
  exportPackages?: boolean;
  serviceControls?: boolean;
  uiScale?: number;
  noteTextSize?: number;
  defaultDocumentZoom?: number;
  theme?: ThemeId;
  design?: ThemeDesign;
};
