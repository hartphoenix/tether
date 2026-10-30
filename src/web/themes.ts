import { createMenu } from './menus';
import { contrastRatio, chipRing, builtInThemes, colorKeys, fontSlots, metrics, preferencesFrom, updatePreferences, builtInDesign, builtInBorders, type BuiltInTheme, type CustomTheme, type Metric, type PaseoThemeMode, type ThemeDesign, type ThemeId, type ThemeMutation, type ThemePreferences } from '../shared/themes';
import { paseoHost, paseoThemeRequest, sendPaseoTheme, type PaseoHost, type PaseoThemeRequest } from './paseo-theme';
import { createThemeMaker } from './theme-maker';
import { iconSvg } from './icons';
import { createFontLoader } from './theme-fonts';
import type { mountReaderLayout, ReaderMode } from './reader-layout';
export type CrepeTheme = ThemeId;

export function applyDesign(editorRoot: HTMLElement, base: BuiltInTheme, design?: ThemeDesign, border?: string): void {
  const html = document.documentElement;
  html.dataset.wmTheme = editorRoot.dataset.wmTheme = base;
  for (const node of [html, editorRoot]) node.toggleAttribute('data-wm-designed', Boolean(design));
  for (const key of colorKeys) html.style.removeProperty(`--wm-color-${key}`);
  for (const slot of fontSlots) html.style.removeProperty(`--wm-font-${slot}`);
  for (const key of Object.keys(metrics)) html.style.removeProperty(`--wm-${key}`);
  html.style.removeProperty('--wm-page-background'); html.style.removeProperty('--wm-page-color');
  html.style.colorScheme = html.dataset.wmScheme = base.endsWith('-dark') ? 'dark' : 'light';
  html.style.removeProperty('--wm-annotation-ink'); html.style.removeProperty('--wm-border');
  if (!design) return;
  if (border) html.style.setProperty('--wm-border', border);
  html.style.setProperty('--wm-annotation-ink', contrastRatio(design.colors.annotation, '#18212b') >= contrastRatio(design.colors.annotation, '#ffffff') ? '#18212b' : '#ffffff');
  for (const key of ['annotation', 'selected'] as const) html.style.setProperty(`--wm-${key}-ring`, chipRing(design.colors, design.colors[key]));
  for (const key of colorKeys) html.style.setProperty(`--wm-color-${key}`, design.colors[key]);
  for (const slot of fontSlots) html.style.setProperty(`--wm-font-${slot}`, `"${design.fonts[slot].family}", ${design.fonts[slot].fallback}`);
  for (const key of Object.keys(metrics) as Metric[]) {
    const unit = ['px', 'em', 'ch'].includes(metrics[key].unit) ? metrics[key].unit : '';
    html.style.setProperty(`--wm-${key}`, `${design.metrics[key]}${unit}`);
  }
  html.style.setProperty('--wm-page-background', design.colors.background);
  html.style.setProperty('--wm-page-color', design.colors['on-background']);
}

export function createThemePicker(
  button: HTMLButtonElement, menu: HTMLElement, editorRoot: HTMLElement,
  options: {
    initialTheme?: ThemeId; customThemes?: CustomTheme[]; makerButton?: HTMLButtonElement;
    /** Present only for Paseo clients. */
    paseoTheme?: PaseoThemeMode;
    hideInheritance?: boolean;
    paseo?: { host(): PaseoHost | undefined; send(host: PaseoHost, request: PaseoThemeRequest): void };
    readerLayout?: ReturnType<typeof mountReaderLayout>;
    onChange?: (theme: ThemeId) => void;
    persist?: (mutation: ThemeMutation) => Promise<ThemePreferences>;
    onError?: (message: string) => void;
  } = {},
): { destroy(): void; update(preferences: ThemePreferences): void } {
  let state = preferencesFrom({ theme: options.initialTheme, customThemes: options.customThemes });
  let mode = options.paseoTheme;
  const paseo = options.paseo ?? { host: () => paseoHost(), send: sendPaseoTheme };
  let pending: ThemePreferences | undefined;
  let selected = state.theme;
  let busy = false;
  let destroyed = false;
  let diagramTheme = '';
  let menuSignature = '';
  const fonts = createFontLoader();
  const designFor = (id: ThemeId) => builtInDesign(id) ?? state.customThemes.find(t => t.id === id);
  const dropdown = createMenu(button, menu);
  const close = dropdown.close;
  const preview = (design: ThemeDesign) => {
    applyDesign(editorRoot, design.base, design, builtInBorders[selected as keyof typeof builtInBorders]);
    for (const font of Object.values(design.fonts)) void fonts.load(font).catch(error => options.onError?.((error as Error).message));
    const signature = JSON.stringify([design.base, design.colors, design.fonts.code, design.metrics.codeSize]);
    if (signature === diagramTheme) return;
    diagramTheme = signature;
    // Refresh previews after the code font can be measured, including diagrams still loading.
    void fonts.load(design.fonts.code).catch(() => {}).then(() => {
      if (destroyed || diagramTheme !== signature) return;
      for (const block of editorRoot.querySelectorAll('.milkdown-code-block')) {
        block.dispatchEvent(new editorRoot.ownerDocument.defaultView!.Event('milkdown:refresh-preview'));
      }
    });
  };
  const apply = (id: ThemeId) => {
    selected = id;
    const design = designFor(id);
    if (design) preview(design); else applyDesign(editorRoot, id as BuiltInTheme);
    markSelection();
  };
  // Menu and button state only; never repaints, so it cannot replace an open theme maker's preview.
  const markSelection = () => {
    const id = selected, inherited = mode === 'inherit';
    button.title = `Theme · ${inherited ? "Inherit Paseo theme · " : ""}${themeName(id)}`; button.setAttribute('aria-label', button.title);
    menu.querySelectorAll<HTMLButtonElement>('button[data-theme]').forEach(item => {
      item.classList.toggle('is-active', (!inherited && item.dataset.theme === id));
      item.setAttribute('aria-checked', String((!inherited && item.dataset.theme === id)));
    });
    menu.querySelectorAll<HTMLButtonElement>('[data-paseo-theme]').forEach(item => {
      item.classList.toggle('is-active', item.dataset.paseoTheme === mode);
      item.setAttribute('aria-checked', String(item.dataset.paseoTheme === mode));
    });
  };
  const themeName = (id: ThemeId) => builtInThemes.find(t => t.value === id)?.label ?? state.customThemes.find(t => t.id === id)?.name ?? 'Tether';
  // Tether sets Paseo's theme only on a choice made here; Paseo-side changes stand until the next one.
  const setPaseoTheme = () => {
    const host = paseo.host(), design = designFor(state.theme);
    if (mode === 'set' && host && design) paseo.send(host, paseoThemeRequest(state.theme, themeName(state.theme), design));
  };
  function receive(next: ThemePreferences) {
    if (destroyed) return;
    if (busy || maker?.isOpen()) { pending = next; return; }
    pending = undefined;
    mode = next.paseoTheme;
    state = preferencesFrom(next); renderMenu(); apply(state.theme);
  }
  const persist = async (mutation: ThemeMutation) => {
    if (busy) throw new Error('A theme save is already in progress.');
    busy = true; button.disabled = true;
    if (options.makerButton) options.makerButton.disabled = true;
    try {
      const next = options.persist ? await options.persist(mutation) : updatePreferences(state, mutation);
      if (destroyed) return;
      if (mutation.saveTheme && next.customThemes.find(t => t.id === mutation.saveTheme!.id)?.colors.annotation !== mutation.saveTheme.colors.annotation) {
        throw new Error('The service did not save the annotation color. Relaunch Tether and try again.');
      }
      pending = undefined;
      mode = next.paseoTheme;
      state = preferencesFrom(next); renderMenu(); apply(state.theme);
      options.onChange?.(state.theme);
    } finally { busy = false; if (pending && !maker?.isOpen()) receive(pending); button.disabled = false; if (options.makerButton) options.makerButton.disabled = false; }
  };
  const maker = options.makerButton ? createThemeMaker(options.makerButton, {
    selected: () => selected,
    template: (id) => {
      return structuredClone(designFor(id)!);
    },
    library: () => state.customThemes,
    preview, restore: () => { if (pending) receive(pending); else apply(selected); }, loadFont: fonts.load,
    save: async (theme) => { await persist({ theme: theme.id, saveTheme: theme }); setPaseoTheme(); },
    remove: async (id) => persist({ deleteTheme: id }),
  }) : undefined;
  function renderMenu() {
    // Appearance and selection updates do not change the menu's buttons.
    const host = mode !== undefined && !options.hideInheritance ? paseo.host() : undefined;
    const signature = JSON.stringify([state.customThemes, mode !== undefined, mode === 'set' || Boolean(host), host?.writer]);
    if (signature === menuSignature) return;
    menuSignature = signature;
    const focused = !menu.hidden && menu.contains(document.activeElement) ? document.activeElement as HTMLButtonElement : null;
    const focusKey = focused && ['theme', 'editTheme', 'readerMode', 'paseoTheme'].find(key => key in focused.dataset);
    const labelButton = (item: HTMLButtonElement, label: string, icon?: Parameters<typeof iconSvg>[0]) => {
      item.classList.add('wm-theme-choice', 'tether-menu-choice');
      const slot = document.createElement('span'); slot.className = 'wm-theme-icon tether-menu-icon'; slot.setAttribute('aria-hidden', 'true');
      if (icon) slot.innerHTML = iconSvg(icon);
      const text = document.createElement('span'); text.className = 'wm-theme-label tether-menu-label'; text.textContent = label;
      item.replaceChildren(slot, text);
    };
    menu.replaceChildren(...[...builtInThemes, ...state.customThemes.map(t => ({ value: t.id, label: t.name }))].map(({ value, label }) => {
      const item = document.createElement('button'); item.type = 'button'; item.dataset.theme = value;
      item.setAttribute('role', 'menuitemradio'); labelButton(item, label);
      item.addEventListener('click', () => {
        if (busy || maker?.isOpen()) return;
        const previous = selected; apply(value); close();
        void persist({ theme: value }).then(setPaseoTheme, error => { apply(previous); options.onError?.(`Theme preference failed: ${(error as Error).message}`); });
      });
      const custom = state.customThemes.find(t => t.id === value);
      if (!custom || !maker) return item;
      const row = document.createElement('div'); row.className = 'wm-theme-row tether-menu-row'; row.setAttribute('role', 'none');
      const edit = document.createElement('button'); edit.type = 'button'; edit.className = 'wm-theme-edit tether-menu-edit';
      edit.dataset.editTheme = value; edit.setAttribute('role', 'menuitem');
      edit.title = `Edit ${label}`; edit.setAttribute('aria-label', edit.title); edit.innerHTML = iconSvg('pencil-line');
      edit.addEventListener('click', () => { if (busy || maker.isOpen()) return; close(); maker.open(custom); });
      row.append(item, edit); return row;
    }));
    if (options.readerLayout) {
      const group = document.createElement('div'); group.setAttribute('role', 'group'); group.setAttribute('aria-label', 'Reader layout');
      for (const mode of ['desktop', 'mobile'] as ReaderMode[]) {
        const item = document.createElement('button'); item.type = 'button'; item.dataset.readerMode = mode;
        item.textContent = mode === 'desktop' ? 'Desktop' : 'Mobile'; item.setAttribute('role', 'menuitemradio');
        item.addEventListener('click', () => {
          close();
          try { options.readerLayout!.select(mode); }
          catch { options.onError?.('Reader layout changed, but this browser could not remember it.'); }
          updateReaderMode(); button.focus();
        });
        group.append(item);
      }
      const separator = document.createElement('hr'); separator.setAttribute('role', 'separator');
      menu.prepend(group, separator); updateReaderMode();
    }
    if (mode !== undefined && !options.hideInheritance) {
      // Set needs the reader panel's bridge; a Paseo browser tab can still show it as the current mode.
      type Choice = [PaseoThemeMode, string, Parameters<typeof iconSvg>[0]];
      const set: Choice = ['set', host?.writer === 'fallback' ? 'Set Paseo theme via “Tether (follows reader)”' : 'Set Paseo theme', 'layers-arrow-up'];
      const choices: Choice[] = [...(mode === 'set' || host ? [set] : []), ['inherit', 'Inherit Paseo theme', 'layers-arrow-down'], ['separate', 'Separate themes', 'layers-2']];
      const items = choices.map(([choice, label, icon]) => {
        const item = document.createElement('button'); item.type = 'button'; item.dataset.paseoTheme = choice;
        if (choice === 'inherit') item.dataset.inheritPaseo = 'true';
        if (choice === 'set' && host?.writer === 'fallback') item.title = 'Paseo’s theme setting is out of reach. Select “Tether (follows reader)” once in Paseo’s theme settings; it follows the theme you pick here.';
        labelButton(item, label, icon); item.setAttribute('role', 'menuitemradio');
        item.addEventListener('click', () => {
          if (busy || maker?.isOpen()) return;
          close(); void persist({ paseoTheme: choice }).then(setPaseoTheme, error => options.onError?.(`Theme preference failed: ${(error as Error).message}`));
        });
        return item;
      });
      const separator = document.createElement('hr'); separator.setAttribute('role', 'separator');
      menu.prepend(...items, separator);
    }
    // The theme maker opens from the bottom of the menu, under a separator.
    if (options.makerButton) {
      const separator = document.createElement('hr'); separator.setAttribute('role', 'separator');
      options.makerButton.setAttribute('role', 'menuitem');
      labelButton(options.makerButton, 'Theme maker…', 'layers-plus');
      menu.append(separator, options.makerButton);
    }
    // Keep the same action after a library change, or the first action if it was removed.
    if (focused) {
      const items = [...menu.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')];
      const replacement = items.find(item => item === focused || (focusKey && item.dataset[focusKey] === focused.dataset[focusKey]));
      (replacement ?? items[0])?.focus({ preventScroll: true });
    }
  }
  function updateReaderMode() {
    menu.querySelectorAll<HTMLButtonElement>('[data-reader-mode]').forEach(item => {
      const active = item.dataset.readerMode === options.readerLayout?.mode();
      item.setAttribute('aria-checked', String(active)); item.classList.toggle('is-active', active);
    });
  }
  menu.setAttribute('role', 'menu');
  const toggle = (event: Event) => {
    event.stopPropagation();
    if (maker?.isOpen()) return;
    updateReaderMode();
    dropdown.toggle();
  };
  button.addEventListener('click', toggle);
  const closeForMaker = () => close();
  options.makerButton?.addEventListener('click', closeForMaker);
  const hostChanged = () => { if (!destroyed) { renderMenu(); markSelection(); } };
  const view = editorRoot.ownerDocument.defaultView;
  view?.addEventListener('tether-host-state', hostChanged);
  renderMenu(); apply(selected);
  return { update: receive, destroy() {
    destroyed = true; maker?.destroy(); fonts.destroy();
    button.removeEventListener('click', toggle); dropdown.destroy();
    options.makerButton?.removeEventListener('click', closeForMaker);
    view?.removeEventListener('tether-host-state', hostChanged);
  } };
}
