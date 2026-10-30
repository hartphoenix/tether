import { readFile, writeFile, rename } from 'node:fs/promises';
import { builtInDesign, isBuiltInTheme, isPaseoThemeMode, type BuiltInTheme, type PaseoThemeMode, type ThemeId, type ThemePreferences } from '../shared/themes';

// `enabled` mirrors inherit so an older daemon still reads the file; `resume` is the mode a theme pick leaves inherit for.
type Entry = { enabled: boolean; mode?: PaseoThemeMode; resume?: 'set' | 'separate'; theme?: ThemeId; detected: BuiltInTheme | null };
/** Entries written before modes existed hold only `enabled`. */
export const paseoThemeMode = (entry: Pick<Entry, 'enabled' | 'mode'> | undefined): PaseoThemeMode =>
  isPaseoThemeMode(entry?.mode) ? entry.mode : entry?.enabled ? 'inherit' : 'separate';
export const isThemeClient = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value);

/** Per desktop-client appearance; never replaces the profile's normal theme. */
export class HostThemes {
  private entries: Record<string, Entry> = {};
  private queue: Promise<unknown> = Promise.resolve();
  private loaded: Promise<void>;
  constructor(private path: string, private changed: () => void) {
    this.loaded = readFile(path, 'utf8').then(raw => {
      const data = JSON.parse(raw);
      for (const [id, value] of Object.entries(data).slice(0, 128)) {
        const e = value as Entry;
        if (isThemeClient(id) && e && typeof e.enabled === 'boolean' && (e.detected === null || isBuiltInTheme(e.detected))) this.entries[id] = { ...e, resume: e.resume === 'set' ? 'set' : e.resume === 'separate' ? 'separate' : undefined };
      }
    }).catch(() => {});
  }
  async preferences(id: string | undefined, base: ThemePreferences): Promise<ThemePreferences> {
    await this.loaded;
    if (!id) return base;
    const entry = this.entries[id];
    const theme = entry?.theme;
    return { ...base, theme: theme && (builtInDesign(theme) || base.customThemes.some(t => t.id === theme)) ? theme : base.theme, paseoTheme: paseoThemeMode(entry) };
  }
  private update(id: string, change: (entry: Entry) => Entry): Promise<void> {
    if (!isThemeClient(id)) return Promise.reject(new Error('Invalid theme client'));
    const next = this.queue.then(async () => {
      await this.loaded;
      const previous = this.entries[id];
      if (!previous && Object.keys(this.entries).length >= 128) throw new Error('Theme client limit reached');
      const entry = change(previous ?? { enabled: false, detected: null });
      if (JSON.stringify(entry) === JSON.stringify(previous)) return;
      const entries = { ...this.entries, [id]: entry };
      const temp = this.path + '.tmp';
      await writeFile(temp, JSON.stringify(entries), { mode: 0o600 });
      await rename(temp, this.path);
      this.entries = entries;
      this.changed();
    });
    this.queue = next.catch(() => {});
    return next;
  }
  observe(id: string, theme: unknown): Promise<void> {
    if (theme !== null && !isBuiltInTheme(theme)) return Promise.reject(new Error('Unknown host theme'));
    return this.update(id, entry => ({ ...entry, detected: theme, ...(paseoThemeMode(entry) === 'inherit' && theme ? { theme } : {}) }));
  }
  select(id: string, selection: { paseoTheme?: PaseoThemeMode; theme?: ThemeId }, base: ThemePreferences): Promise<void> {
    return this.update(id, entry => {
      const current = paseoThemeMode(entry);
      const next = (mode: PaseoThemeMode, theme: ThemeId | undefined, resume = entry.resume): Entry =>
        ({ enabled: mode === 'inherit', mode, ...(resume ? { resume } : {}), theme: theme ?? entry.theme ?? base.theme, detected: entry.detected });
      if (selection.paseoTheme === 'inherit') return next('inherit', entry.detected ?? undefined, current === 'inherit' ? entry.resume : current);
      if (selection.paseoTheme) return next(selection.paseoTheme, selection.theme);
      // Picking a theme leaves inherit for the mode used before it.
      return next(current === 'inherit' ? entry.resume ?? 'separate' : current, selection.theme);
    });
  }
}
