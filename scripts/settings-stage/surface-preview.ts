import { createThemeMaker } from "../../src/web/theme-maker";
import { createFontLoader } from "../../src/web/theme-fonts";
import { applyDesign } from "../../src/web/themes";
import { createFileActions } from "../../src/web/file-actions";
import { mountUpdateNotice } from "../../src/web/update-notice";
import { renderRelaunchNotice } from "../../src/web/relaunch-notice";
import { builtInDesign, builtInThemes, type ThemeId, type ThemeDesign, type CustomTheme } from "../../src/shared/themes";
import "../../src/web/theme-maker.css";
import "../../src/web/chrome.css";
import "../../src/web/reader-banners.css";
import "../../src/web/review.css";
import "./surfaces.css";

const controls = document.querySelector("#stage-controls")!;
const row = document.createElement("div"); row.className = "stage-surfaces";
row.innerHTML = `<label>Theme <select aria-label="Stage theme"><option value="tether">Tether Light</option><option value="tether-dark">Tether Dark</option><option value="paseo-midnight">Paseo Midnight</option><option value="custom">Custom · Stage blue</option></select></label>
<label>Surface <select aria-label="Stage surface"><option value="settings">Settings</option><option value="theme-maker">Theme maker</option><option value="update">Update available</option><option value="installing">Update installing</option><option value="failed">Update failed</option><option value="relaunch">Relaunch notice</option><option value="reconnect">Reconnect banner</option><option value="draft">Draft recovery banner</option><option value="conflict">File conflict banner</option><option value="draft-conflict">Draft recovery conflict</option><option value="move">Move-file dialog</option></select></label><button type="button" id="stage-show">Show surface</button>`;
controls.append(row);
const themeSelect = row.querySelector<HTMLSelectElement>('[aria-label="Stage theme"]')!;
themeSelect.value = new URL(location.href).searchParams.get("theme") ?? "tether";
themeSelect.onchange = () => { const url = new URL(location.href); url.searchParams.set("theme", themeSelect.value); location.assign(url); };
const surfaceSelect = row.querySelector<HTMLSelectElement>('[aria-label="Stage surface"]')!;
const preview = document.createElement("section"); preview.id = "stage-preview"; preview.hidden = true; controls.after(preview);
const template = document.querySelector<HTMLTemplateElement>("#stage-reader-banners")!;
preview.append(template.content.cloneNode(true));
const notice = preview.querySelector<HTMLElement>("#notice")!;
const conflict = preview.querySelector<HTMLElement>("#conflict")!;
const update = document.createElement("aside"); update.className = "tether-notice"; update.setAttribute("role", "status"); preview.append(update);
const trigger = document.createElement("button"); trigger.hidden = true;
let design: ThemeDesign = JSON.parse(document.querySelector("#stage-theme")!.textContent!);
let customThemes: CustomTheme[] = "id" in design ? [design as CustomTheme] : [];
let selected: ThemeId = customThemes[0]?.id ?? builtInThemes.find(theme => theme.value === themeSelect.value)?.value ?? "tether";
const apply = (next: ThemeDesign) => applyDesign(preview, next.base, next);
const fonts = createFontLoader();
const maker = createThemeMaker(trigger, {
  selected: () => selected,
  template: id => structuredClone(customThemes.find(theme => theme.id === id) ?? builtInDesign(id) ?? design),
  library: () => customThemes, preview: apply, restore: () => apply(design),
  async save(theme) { customThemes = [theme]; selected = theme.id; design = theme; apply(theme); },
  async remove() { customThemes = []; design = builtInDesign(design.base)!; selected = design.base; apply(design); },
  loadFont: fonts.load,
});
const fileActions = createFileActions({
  path: () => "/notes/makeover.md", notice: message => { notice.textContent = message; },
  async copy() {}, async reveal() {}, async export() {},
  async move(target) { notice.textContent = `Simulated move to ${target}`; },
});
let unmountUpdate: (() => void) | undefined;
const show = () => {
  const surface = surfaceSelect.value;
  // Switching surfaces resets the preview, while real Settings remains mounted.
  unmountUpdate?.(); unmountUpdate = undefined;
  document.querySelector<HTMLDialogElement>("dialog[data-tether-relaunch]")?.remove();
  document.querySelector<HTMLDialogElement>(".wm-move-dialog")?.close();
  if (maker.isOpen() && surface !== "theme-maker") document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
  notice.textContent = ""; conflict.hidden = true; update.hidden = true;
  preview.hidden = surface === "settings" || surface === "theme-maker";
  if (surface === "theme-maker") { if (!maker.isOpen()) maker.open(); return; }
  if (["update", "installing", "failed"].includes(surface)) {
    unmountUpdate = mountUpdateNotice(update, `/stage/updates/${surface}/${crypto.randomUUID()}`, undefined, undefined, false); return;
  }
  if (surface === "relaunch") { renderRelaunchNotice(notice, 'Placement unavailable. In cmux, run: `tether host connect cmux`'); return; }
  if (surface === "move") { fileActions.root.querySelector("button")!.click(); document.querySelector<HTMLButtonElement>('.wm-file-menu button:nth-child(3)')!.click(); return; }
  if (surface === "reconnect") notice.textContent = "Disconnected: connection lost. Retrying…";
  if (surface === "draft") notice.textContent = "Recovered unsaved draft.";
  if (surface === "conflict" || surface === "draft-conflict") {
    conflict.hidden = false;
    conflict.querySelector("#conflict-message")!.textContent = surface === "conflict"
      ? "This file changed elsewhere. Your unsaved version has not been overwritten."
      : "Recovered draft: the file changed. Review your draft before saving or reload the file.";
    conflict.querySelector<HTMLButtonElement>("#reload")!.onclick = () => { conflict.hidden = true; notice.textContent = "Simulated disk reload."; };
  }
};
row.querySelector<HTMLButtonElement>("#stage-show")!.onclick = show;
surfaceSelect.onchange = () => { const url = new URL(location.href); url.searchParams.set("surface", surfaceSelect.value); history.replaceState(null, "", url); show(); };
surfaceSelect.value = new URL(location.href).searchParams.get("surface") ?? "settings";
show();
