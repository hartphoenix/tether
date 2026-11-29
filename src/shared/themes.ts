import { interfaceScale } from './interface-scale';
import { themePresets } from './theme-presets';

export const builtInThemes = [
  { value: 'tether', label: 'Tether Light' },
  { value: 'tether-dark', label: 'Tether Dark' },
  { value: 'light-treason', label: 'Light Treason' },
  { value: 'dark-academia', label: 'Dark Academia' },
  { value: 'paseo-light', label: 'Paseo Light' },
  { value: 'paseo-dark', label: 'Paseo Dark' },
  { value: 'paseo-zinc', label: 'Paseo Zinc' },
  { value: 'paseo-midnight', label: 'Paseo Midnight' },
  { value: 'paseo-claude', label: 'Paseo Claude' },
  { value: 'paseo-ghostty', label: 'Paseo Ghostty' },
  { value: 'paseo-pure-black', label: 'Paseo Pure Black' },
] as const;
export type BuiltInTheme = typeof builtInThemes[number]['value'];
export type ThemeId = BuiltInTheme | `custom-${string}`;
export const colorKeys = ['background', 'on-background', 'surface', 'surface-low', 'on-surface', 'on-surface-variant', 'outline', 'primary', 'secondary', 'on-secondary', 'inverse', 'on-inverse', 'inline-code', 'error', 'hover', 'selected', 'inline-area', 'annotation'] as const;
export const annotationColor = (dark: boolean): string => dark ? '#ffbe3e' : '#f1be5c';
export type ThemeColors = Record<typeof colorKeys[number], string>;
export const fontSlots = ['heading', 'body', 'code'] as const;
export type FontSlot = typeof fontSlots[number];
export type ThemeFont = { family: string; fallback: 'serif' | 'sans-serif' | 'monospace'; url?: string };
export const bundledFonts: ThemeFont[] = [
  { family: 'Hanken Grotesk', fallback: 'sans-serif' },
  { family: 'Cabin', fallback: 'sans-serif' },
  { family: 'Alegreya', fallback: 'serif' },
  { family: 'Source Serif 4', fallback: 'serif' },
  { family: 'Source Sans 3', fallback: 'sans-serif' },
  { family: 'DM Mono', fallback: 'monospace' },
  { family: 'Georgia', fallback: 'serif' },
  { family: 'Arial', fallback: 'sans-serif' },
  { family: 'Menlo', fallback: 'monospace' },
];
// Bounds are shared by controls and persisted-data validation.
export const metrics = {
  headingSize: { label: 'Heading size', min: 17.6, max: 64, step: 1, unit: 'px' },
  headingWeight: { label: 'Heading weight', min: 300, max: 900, step: 10, unit: '' },
  headingSpacing: { label: 'Heading tracking', min: -0.04, max: 0.08, step: 0.002, unit: 'em' },
  bodySize: { label: 'Paragraph size', min: 11.2, max: 28, step: 0.5, unit: 'px' },
  bodyWeight: { label: 'Paragraph weight', min: 300, max: 650, step: 10, unit: '' },
  bodySpacing: { label: 'Paragraph tracking', min: -0.02, max: 0.06, step: 0.002, unit: 'em' },
  lineHeight: { label: 'Line spacing', min: 1.2, max: 2.2, step: 0.05, unit: '×' },
  paragraphGap: { label: 'Paragraph gap', min: 0, max: 2, step: 0.05, unit: 'em' },
  lineWidth: { label: 'Reading width', min: 40, max: 100, step: 1, unit: 'ch' },
  codeSize: { label: 'Code size', min: 8.8, max: 24, step: 0.5, unit: 'px' },
  codeWeight: { label: 'Code weight', min: 300, max: 700, step: 10, unit: '' },
  codeLineHeight: { label: 'Code line spacing', min: 1.2, max: 2, step: 0.05, unit: '×' },
} as const;
export type Metric = keyof typeof metrics;
export type ThemeDesign = {
  base: BuiltInTheme;
  colors: ThemeColors;
  fonts: Record<FontSlot, ThemeFont>;
  metrics: Record<Metric, number>;
};
export type CustomTheme = ThemeDesign & { id: `custom-${string}`; name: string };
/** How Tether's theme relates to Paseo's; present only for Paseo clients. */
export type PaseoThemeMode = 'set' | 'inherit' | 'separate';
export const isPaseoThemeMode = (value: unknown): value is PaseoThemeMode => value === 'set' || value === 'inherit' || value === 'separate';
export type ThemePreferences = { fontSizingVersion?: 1; interfaceScaleVersion?: 1; theme: ThemeId; customThemes: CustomTheme[]; paseoTheme?: PaseoThemeMode; uiScale?: number; railWidth?: number; folioWidth?: number; noteTextSize?: number; defaultDocumentZoom?: number };
export type ThemeMutation = { paseoTheme?: PaseoThemeMode; theme?: ThemeId; saveTheme?: CustomTheme; deleteTheme?: string };

// Migrate retired presets without losing custom designs based on them.
function migrateTheme(value: unknown): unknown {
  if (['frame', 'crepe', 'nord'].includes(value as string)) return 'tether';
  if (['frame-dark', 'crepe-dark', 'nord-dark'].includes(value as string)) return 'tether-dark';
  return value;
}

export function isBuiltInTheme(value: unknown): value is BuiltInTheme {
  return builtInThemes.some(t => t.value === value);
}
export function googleFontUrl(value: string): string {
  const url = new URL(value);
  if (url.origin !== 'https://fonts.googleapis.com' || url.pathname !== '/css2' || url.username || url.password || url.hash || value.length > 2000) throw new Error('Use a Google Fonts CSS2 stylesheet URL.');
  if ([...url.searchParams.keys()].some(k => !['family', 'display'].includes(k)) || url.searchParams.getAll('family').length !== 1) throw new Error('Import one font family at a time, without text subsetting.');
  const family = url.searchParams.get('family')!;
  if (!/^[\p{L}\p{N} -]+(?::[a-zA-Z0-9,@;. -]+)?$/u.test(family)) throw new Error('Invalid Google Fonts family.');
  url.searchParams.set('display', 'swap');
  return url.href;
}
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid theme data.');
  return value as Record<string, unknown>;
}
export function validateCustomTheme(value: unknown): CustomTheme {
  const raw = object(value);
  if (typeof raw.id !== 'string' || !/^custom-[a-zA-Z0-9-]{1,80}$/.test(raw.id)) throw new Error('Invalid theme ID.');
  if (typeof raw.name !== 'string' || !raw.name.trim() || raw.name.trim().length > 64) throw new Error('Theme names must contain 1–64 characters.');
  const base = migrateTheme(raw.base);
  if (!isBuiltInTheme(base)) throw new Error('Invalid template theme.');
  const colors = object(raw.colors), fonts = object(raw.fonts), values = object(raw.metrics);
  const result = { id: raw.id, name: raw.name.trim(), base, colors: {}, fonts: {}, metrics: {} } as CustomTheme;
  for (const key of colorKeys) {
    if (key === 'annotation' && colors[key] === undefined) {
      result.colors[key] = annotationColor(base.endsWith('-dark'));
      continue;
    }
    if (typeof colors[key] !== 'string' || !/^#[0-9a-f]{6}$/i.test(colors[key] as string)) throw new Error(`Invalid color: ${key}`);
    result.colors[key] = colors[key] as string;
  }
  for (const slot of fontSlots) {
    const font = object(fonts[slot]);
    if (typeof font.family !== 'string' || !/^[\p{L}\p{N} -]{1,80}$/u.test(font.family) || !['serif', 'sans-serif', 'monospace'].includes(font.fallback as string)) throw new Error('Invalid font family.');
    const url = font.url === undefined ? undefined : googleFontUrl(String(font.url));
    if (url && new URL(url).searchParams.get('family')!.split(':')[0] !== font.family) throw new Error('Font family must match the stylesheet.');
    result.fonts[slot] = { family: font.family, fallback: font.fallback as ThemeFont['fallback'], ...(url ? { url } : {}) };
  }
  for (const key of Object.keys(metrics) as Metric[]) {
    const value = values[key];
    if (typeof value !== 'number' || !Number.isFinite(value) || value < metrics[key].min || value > metrics[key].max) throw new Error(`Invalid ${metrics[key].label.toLowerCase()}.`);
    result.metrics[key] = value;
  }
  return result;
}
function appearancePreferences(raw: Record<string, unknown> | ThemePreferences, strict: boolean): { uiScale?: number; railWidth?: number; folioWidth?: number; noteTextSize?: number; defaultDocumentZoom?: number } {
  const result: { uiScale?: number; railWidth?: number; folioWidth?: number; noteTextSize?: number; defaultDocumentZoom?: number } = {};
  for (const [key, min, max] of [['uiScale', interfaceScale.min, interfaceScale.max], ['railWidth', 228, 640], ['folioWidth', 280, 640], ['noteTextSize', 12, 24], ['defaultDocumentZoom', 75, 175]] as const) {
    const value = raw[key];
    if (value === undefined) continue;
    if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
      if (strict) throw new Error(`Invalid ${key}`);
      continue;
    }
    result[key] = value;
  }
  return result;
}

// Only persisted preferences cross this boundary; browser state is already normalized.
export function storedPreferencesFrom(value: unknown): ThemePreferences {
  const raw = value && typeof value === 'object' ? value as Record<string, unknown> : {};
  const migrated = { ...raw };
  // Tether before the rename stored the note text size as commentTextSize; read it once under its new name.
  if (raw.noteTextSize === undefined && raw.commentTextSize !== undefined) migrated.noteTextSize = raw.commentTextSize;
  delete migrated.commentTextSize;
  if (value && typeof value === 'object' && !Array.isArray(value) && raw.interfaceScaleVersion !== interfaceScale.version) {
    const oldScale = typeof raw.uiScale === 'number' && Number.isFinite(raw.uiScale) && raw.uiScale >= .7 && raw.uiScale <= 1.5 ? raw.uiScale : 1;
    // Do not round: a legacy 100% must still render at exactly its original size.
    migrated.uiScale = oldScale / interfaceScale.base;
  }
  if (raw.fontSizingVersion !== 1 && Array.isArray(raw.customThemes)) {
    migrated.customThemes = raw.customThemes.map(item => {
      try {
        const theme = object(item), values = { ...object(theme.metrics) };
        for (const key of ['headingSize', 'bodySize', 'codeSize']) {
          if (typeof values[key] === 'number') values[key] = Number((values[key] * .8).toFixed(10));
        }
        return { ...theme, metrics: values };
      } catch { return item; }
    });
  }
  return preferencesFrom(migrated);
}

export function preferencesFrom(value: unknown): ThemePreferences {
  const raw = value && typeof value === 'object' ? value as Record<string, unknown> : {};
  const customThemes: CustomTheme[] = [];
  if (Array.isArray(raw.customThemes)) for (const item of raw.customThemes.slice(0, 100)) {
    try { const theme = validateCustomTheme(item); if (!customThemes.some(t => t.id === theme.id)) customThemes.push(theme); } catch { /* Ignore corrupt entries, preserving valid themes. */ }
  }
  const selected = migrateTheme(raw.theme);
  const theme = isBuiltInTheme(selected) || customThemes.some(t => t.id === selected) ? selected as ThemeId : 'tether-dark';
  return { fontSizingVersion: 1, interfaceScaleVersion: interfaceScale.version, theme, customThemes, ...appearancePreferences(raw, false) };
}
export function updatePreferences(current: ThemePreferences, value: unknown): ThemePreferences {
  const raw = object(value);
  let customThemes = [...current.customThemes];
  if (raw.saveTheme !== undefined) {
    const saved = validateCustomTheme(raw.saveTheme);
    if (customThemes.some(t => t.id !== saved.id && t.name.toLocaleLowerCase() === saved.name.toLocaleLowerCase()) || builtInThemes.some(t => t.label.toLocaleLowerCase() === saved.name.toLocaleLowerCase())) throw new Error('That theme name is already in use.');
    customThemes = [...customThemes.filter(t => t.id !== saved.id), saved];
    if (customThemes.length > 100) throw new Error('The theme library is full (100 themes).');
  }
  if (raw.deleteTheme !== undefined) {
    if (typeof raw.deleteTheme !== 'string' || !customThemes.some(t => t.id === raw.deleteTheme)) throw new Error('Custom theme not found.');
    customThemes = customThemes.filter(t => t.id !== raw.deleteTheme);
  }
  const theme = raw.theme ?? (current.theme === raw.deleteTheme ? 'tether-dark' : current.theme);
  if (!isBuiltInTheme(theme) && !customThemes.some(t => t.id === theme)) throw new Error('Theme not found.');
  return { fontSizingVersion: 1, interfaceScaleVersion: interfaceScale.version, theme: theme as ThemeId, customThemes, ...appearancePreferences(current, false), ...appearancePreferences(raw, true) };
}
// Solid border color for built-ins whose borders should not derive from outline (matches Paseo's border for the theme).
export const builtInBorders = { 'tether-dark': '#154651' } as const;
export function builtInDesign(id: ThemeId): ThemeDesign | undefined {
  if (!Object.hasOwn(themePresets, id)) return undefined;
  return structuredClone(themePresets[id as keyof typeof themePresets]);
}
export function tetherDesign(dark: boolean): ThemeDesign {
  return builtInDesign(dark ? 'tether-dark' : 'tether')!;
}
export function contrastRatio(a: string, b: string): number {
  const luminance = (color: string) => {
    const channels = [1, 3, 5].map(i => parseInt(color.slice(i, i + 2), 16) / 255).map(v => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
    return channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722;
  };
  const [x, y] = [luminance(a), luminance(b)];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

/** Theme-derived edge that stays visible even when amber and light text coincide. */
export function chipRing(colors: ThemeColors, fill: string): string {
  const ink = [colors['on-surface'], colors.background].sort((a, b) => contrastRatio(b, fill) - contrastRatio(a, fill))[0]!;
  for (let step = 11; step <= 20; step++) {
    const weight = step / 20;
    const mixed = '#' + [1, 3, 5].map(i => Math.round(parseInt(ink.slice(i, i + 2), 16) * weight + parseInt(fill.slice(i, i + 2), 16) * (1 - weight)).toString(16).padStart(2, '0')).join('');
    if (contrastRatio(mixed, fill) >= 3) return mixed;
  }
  return ink;
}
