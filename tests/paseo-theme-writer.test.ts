import { expect, test } from 'bun:test';
import { createPaseoThemes, type PaseoThemeEnv } from '../integrations/paseo/client/paseo-theme';
import { paseoThemeRequest } from '../src/web/paseo-theme';
import { builtInDesign, tetherDesign } from '../src/shared/themes';

function fixture(settings: unknown, options: { keeps?: boolean; client?: boolean } = {}) {
  let data = structuredClone(settings);
  const items = new Map<string, string>([['@paseo:app-settings', JSON.stringify({ theme: 'dark', language: 'fr' })]]);
  const added: string[] = [], removed: string[] = [];
  const client = { getQueryData: () => data, setQueryData: (_: unknown, value: unknown) => { if (options.keeps !== false) data = value; } };
  const env: PaseoThemeEnv = {
    findClient: () => options.client === false ? null : client,
    storage: { getItem: key => items.get(key) ?? null, setItem: (key, value) => { items.set(key, value); } },
    addTheme: theme => { added.push(theme.id); return () => { removed.push(theme.id); }; },
  };
  return { env, items, added, removed, data: () => data, stored: () => JSON.parse(items.get('@paseo:app-settings')!) };
}
const request = (id: string, design = tetherDesign(true)) => paseoThemeRequest(id as never, 'Name', design);

test('the Paseo theme writer merges the theme into Paseo settings without touching others', () => {
  const f = fixture({ theme: 'dark', pluginThemeId: null, sendBehavior: 'queue' });
  const themes = createPaseoThemes(f.env);
  expect(themes.writer()).toBe('direct');
  expect(themes.apply(request('tether-dark'))).toBe('direct');
  expect(f.data()).toEqual({ theme: 'plugin', pluginThemeId: 'tether/theme/tether-dark', sendBehavior: 'queue' });
  expect(f.stored()).toEqual({ theme: 'plugin', pluginThemeId: 'tether/theme/tether-dark', language: 'fr' });
  expect(f.added).toEqual([]);
  expect(themes.apply(request('paseo-midnight', builtInDesign('paseo-midnight')!))).toBe('direct');
  expect(f.data()).toMatchObject({ theme: 'midnight', pluginThemeId: 'tether/theme/tether-dark' });
  expect(themes.apply(request('paseo-nikus', builtInDesign('paseo-nikus')!))).toBe('direct');
  expect(f.data()).toMatchObject({ theme: 'nikus', pluginThemeId: 'tether/theme/tether-dark' });
  expect(themes.apply(request('paseo-pure-black', builtInDesign('paseo-pure-black')!))).toBe('direct');
  expect(f.data()).toMatchObject({ theme: 'pureBlack', pluginThemeId: 'tether/theme/tether-dark' });
  expect(f.added).toEqual([]);
  // Custom themes register, and register again when the plugin next starts.
  expect(themes.apply(request('custom-ocean'))).toBe('direct');
  expect(f.added).toEqual(['custom-ocean']);
  expect(f.data()).toMatchObject({ theme: 'plugin', pluginThemeId: 'tether/theme/custom-ocean' });
  const restarted = createPaseoThemes(f.env);
  const stop = restarted.start();
  expect(f.added).toEqual(['custom-ocean', 'custom-ocean']);
  stop();
  expect(f.removed).toEqual(['custom-ocean']);
  expect(themes.apply({ ...request('custom-bad'), colors: { background: 'red' } })).toBeNull();
  expect(themes.apply(request('follows-reader'))).toBeNull();
});

test('the Paseo theme writer feature-detects each internal and falls back to the follows-reader theme', () => {
  const cases = [
    fixture({ theme: 'dark', pluginThemeId: null }, { client: false }),
    fixture(undefined),
    fixture({ theme: 'dark' }),
    fixture({ theme: 'dark', pluginThemeId: 'unexpected-format' }),
    fixture({ theme: 3, pluginThemeId: null }),
  ];
  for (const f of cases) {
    const before = structuredClone(f.data());
    const themes = createPaseoThemes(f.env);
    expect(themes.writer()).toBe('fallback');
    expect(themes.apply(request('tether-dark'))).toBe('fallback');
    expect(f.added).toEqual(['follows-reader']);
    expect(f.data()).toEqual(before);
    expect(f.stored()).toEqual({ theme: 'dark', language: 'fr' });
  }
  // A write Paseo does not keep is put back, and the writer stays on the fallback.
  const ignored = fixture({ theme: 'dark', pluginThemeId: null }, { keeps: false });
  const themes = createPaseoThemes(ignored.env);
  let notified = 0;
  themes.subscribe(() => { notified++; });
  expect(themes.apply(request('tether'))).toBe('fallback');
  expect([themes.writer(), notified, ignored.stored()]).toEqual(['fallback', 1, { theme: 'dark', language: 'fr' }]);
  // The fallback theme follows each request and returns on the next start.
  expect(themes.apply(request('custom-ocean'))).toBe('fallback');
  expect(ignored.added).toEqual(['follows-reader', 'custom-ocean', 'follows-reader']);
  const restarted = createPaseoThemes(ignored.env);
  restarted.start();
  expect(ignored.added.slice(3)).toEqual(['custom-ocean', 'follows-reader']);
});
