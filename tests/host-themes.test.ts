import { expect, test } from 'bun:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { HostThemes, paseoThemeMode } from '../src/server/host-themes';
import { preferencesFrom } from '../src/shared/themes';
import { matchingTheme, reportTheme, clearThemeReports } from '../integrations/paseo/client/theme-sync';
import { tetherThemes } from '../integrations/paseo/client/themes';
type PluginTheme = Parameters<typeof matchingTheme>[0];

test('host themes retain unknown matches, persist last theme, and isolate clients and normal hosts', async () => {
  const dir = await mkdtemp('/tmp/tether-host-themes-');
  const id = crypto.randomUUID(), other = crypto.randomUUID(), base = preferencesFrom(null);
  const path = join(dir, 'themes.json');
  try {
    const store = new HostThemes(path, () => {});
    await store.observe(id, 'paseo-claude');
    expect((await store.preferences(id, base)).theme).toBe(base.theme);
    await store.select(id, { paseoTheme: 'inherit' }, base);
    expect((await store.preferences(id, base)).theme).toBe('paseo-claude');
    await store.observe(id, null);
    expect(await store.preferences(id, base)).toMatchObject({ paseoTheme: 'inherit', theme: 'paseo-claude' });
    expect(await store.preferences(undefined, base)).toEqual(base);
    expect((await store.preferences(other, base)).theme).toBe(base.theme);
    await store.observe(id, 'light-treason');
    expect((await store.preferences(id, base)).theme).toBe('light-treason');
    await store.select(id, { theme: 'dark-academia' }, base);
    await store.observe(id, 'paseo-light');
    expect(await store.preferences(id, base)).toMatchObject({ paseoTheme: 'separate', theme: 'dark-academia' });
    expect(await new HostThemes(path, () => {}).preferences(id, base)).toMatchObject({ theme: 'dark-academia' });
    await expect(store.observe(id, 'custom-injected')).rejects.toThrow();
    await expect(store.observe('../escape', 'tether')).rejects.toThrow();
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('Paseo theme modes migrate from the inherit flag and a pick returns to the mode used before inherit', async () => {
  const dir = await mkdtemp('/tmp/tether-host-themes-');
  const legacyOn = crypto.randomUUID(), legacyOff = crypto.randomUUID(), base = preferencesFrom(null);
  const path = join(dir, 'themes.json');
  try {
    expect([paseoThemeMode(undefined), paseoThemeMode({ enabled: true }), paseoThemeMode({ enabled: false }), paseoThemeMode({ enabled: true, mode: 'set' })]).toEqual(['separate', 'inherit', 'separate', 'set']);
    await writeFile(path, JSON.stringify({ [legacyOn]: { enabled: true, theme: 'paseo-zinc', detected: 'paseo-zinc' }, [legacyOff]: { enabled: false, theme: 'tether', detected: null } }));
    const store = new HostThemes(path, () => {});
    expect(await store.preferences(legacyOn, base)).toMatchObject({ paseoTheme: 'inherit', theme: 'paseo-zinc' });
    expect(await store.preferences(legacyOff, base)).toMatchObject({ paseoTheme: 'separate', theme: 'tether' });
    // No earlier mode: a pick from inherit separates.
    await store.select(legacyOn, { theme: 'tether' }, base);
    expect(await store.preferences(legacyOn, base)).toMatchObject({ paseoTheme: 'separate', theme: 'tether' });
    await store.select(legacyOn, { paseoTheme: 'set' }, base);
    await store.observe(legacyOn, 'paseo-midnight');
    expect(await store.preferences(legacyOn, base)).toMatchObject({ paseoTheme: 'set', theme: 'tether' });
    await store.select(legacyOn, { paseoTheme: 'inherit' }, base);
    expect(await store.preferences(legacyOn, base)).toMatchObject({ paseoTheme: 'inherit', theme: 'paseo-midnight' });
    await store.select(legacyOn, { theme: 'dark-academia' }, base);
    expect(await store.preferences(legacyOn, base)).toMatchObject({ paseoTheme: 'set', theme: 'dark-academia' });
    // Older daemons read `enabled`; the file keeps it in step.
    const saved = JSON.parse(await readFile(path, 'utf8'));
    expect(saved[legacyOn]).toMatchObject({ enabled: false, mode: 'set' });
    await store.select(legacyOn, { paseoTheme: 'inherit' }, base);
    expect(JSON.parse(await readFile(path, 'utf8'))[legacyOn]).toMatchObject({ enabled: true, mode: 'inherit', resume: 'set' });
    expect(await new HostThemes(path, () => {}).preferences(legacyOn, base)).toMatchObject({ paseoTheme: 'inherit' });
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('recognizes Tether palettes and Paseo source colors without matching unknown colors', () => {
  for (const t of tetherThemes) {
    const colors = { surface0: t.colors.background.toUpperCase(), foreground: t.colors.foreground, accent: t.colors.accent } as PluginTheme['colors'];
    expect(matchingTheme({ colors })).toBe(t.id);
  }
  expect(matchingTheme({ colors: { surface0: '#FFF', foreground: '#1a1a1e', accent: '#20744A' } as PluginTheme['colors'] })).toBe('paseo-light');
  expect(matchingTheme({ colors: { surface0: '#282c34', foreground: '#fafafa', accent: '#3570e0' } as PluginTheme['colors'] })).toBe('paseo-ghostty');
  expect(matchingTheme({ colors: { surface0: '#282c34', foreground: '#fafafa', accent: '#89b4fa' } as PluginTheme['colors'] })).toBeNull();
  expect(matchingTheme({ colors: { surface0: '#222222', foreground: '#dad7cb', accent: '#e1cd81' } as PluginTheme['colors'] })).toBe('paseo-nikus');
  expect(matchingTheme({ colors: { surface0: '#000000', foreground: '#fafafa', accent: '#20744a' } as PluginTheme['colors'] })).toBe('paseo-pure-black');
  expect(matchingTheme({ colors: { surface0: '#abcdef', foreground: '#fff', accent: '#123456' } as PluginTheme['colors'] })).toBeNull();
});

test('theme reports deduplicate mounts, serialize changes, and retry failures', async () => {
  clearThemeReports();
  let calls = 0;
  const send = async () => { calls++; };
  await Promise.all([reportTheme('a', 'tether', send), reportTheme('a', 'tether', send)]);
  expect(calls).toBe(1);
  await reportTheme('a', null, send); expect(calls).toBe(2);
  await expect(reportTheme('b', null, async () => { throw new Error('offline'); })).rejects.toThrow();
  await reportTheme('b', null, send); expect(calls).toBe(3);
  clearThemeReports();
});


test('a delivered theme is not sent again by a remount; a changed one is', async () => {
  clearThemeReports();
  const sent: string[] = [];
  await reportTheme('client-host-profile', 'tether', async () => { sent.push('first'); });
  const remount = () => reportTheme('client-host-profile', 'tether', async () => { sent.push('remount'); });
  await Promise.all([remount(), remount()]);
  expect(sent).toEqual(['first']);
  await reportTheme('client-host-profile', 'tether-dark', async () => { sent.push('changed'); });
  await reportTheme('other-client', 'tether', async () => { sent.push('other'); });
  expect(sent).toEqual(['first', 'changed', 'other']);
});
