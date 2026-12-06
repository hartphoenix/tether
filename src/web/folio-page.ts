import { interfaceScaleFactor } from '../shared/interface-scale';
import { contrastRatio, builtInDesign, builtInBorders, tetherDesign } from "../shared/themes";
import { settingsStyles } from "./settings-styles";
import type { FolioPageOptions } from "./folio-options";
export type { FolioPageOptions } from "./folio-options";

/** Shared by initial HTML and live theme events. */
export function folioTheme(
  options: Pick<FolioPageOptions, "theme" | "design"> = {},
) {
  const theme = options.theme ?? "tether-dark";
  const design =
    options.design ??
    builtInDesign(theme) ??
    tetherDesign(theme.endsWith("-dark"));
  const border = options.design ? undefined : builtInBorders[theme as keyof typeof builtInBorders];
  return {
    palette: design.colors,
    // Omitted rather than undefined so the object equals its JSON round trip.
    ...(border ? { border } : {}),
    colorScheme: design.base.endsWith("-dark") ? "dark" : "light",
  };
}

/** The URL and scoped API stay unchanged; the browser module owns the page. */
export function folioHtml(options: FolioPageOptions = {}): string {
  const { palette, colorScheme, border } = folioTheme(options);
  const colors = Object.entries(palette).map(([key, value]) => `--wm-color-${key}:${value}`).join(";") + (border ? `;--wm-border:${border}` : "");
  const config = JSON.stringify(options).replaceAll("<", "\\u003c");
  return `<!doctype html><html data-tether-folio data-wm-scheme="${colorScheme}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Tether Folio</title><link rel="icon" type="image/png" href="/favicon.png"><link rel="stylesheet" href="/assets/folio.css"><style>
  :root{--wm-annotation-ink:${contrastRatio(palette.annotation, "#18212b") >= contrastRatio(palette.annotation, "#ffffff") ? "#18212b" : "#ffffff"};${colors};--wm-ui-scale:${interfaceScaleFactor(options.uiScale)};color-scheme:${colorScheme};--bg:${palette.background};--panel:${palette.surface};--panel2:${palette["surface-low"]};--line:${palette.outline};--text:${palette["on-background"]};--muted:${palette["on-surface-variant"]};--accent:${palette.primary};--danger:${palette.error};--hover:${palette.hover};--selected:${palette.selected}}
  html,body{margin:0;height:100%;overflow:hidden;overscroll-behavior:none}
  body{background:var(--bg);color:var(--text)}
  ${options.settingsOnly ? settingsStyles : ""}
  #folio-boot{margin:24px;font:14px/1.5 system-ui}
  #folio-boot>span{position:fixed;inset:0;margin:auto;display:block;box-sizing:border-box;width:24px;height:24px;border:3px solid color-mix(in srgb,var(--muted) 35%,transparent);border-top-color:var(--muted);border-radius:50%;animation:folio-boot-turn .9s linear infinite}
  #folio-boot>:not(span){opacity:0;animation:folio-boot-appear .2s 6s forwards}
  #folio-boot.is-failed>span{display:none}
  #folio-boot.is-failed>*{animation:none;opacity:1}
  @keyframes folio-boot-turn{to{rotate:1turn}}
  @keyframes folio-boot-appear{to{opacity:1}}
  </style></head><body><div id="folio-root"><section id="folio-boot" role="status"><span role="progressbar" aria-label="Loading Folio…" title="Loading Folio…"></span><p>The Folio didn't load. Reload to try again.</p><a href="" style="color:inherit">Reload Tether</a></section></div><script id="folio-options" type="application/json">${config}</script><script type="module" src="/assets/folio.js"></script></body></html>`;
}
