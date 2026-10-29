import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { Page } from 'playwright';
import { builtInDesign, type CustomTheme } from '../../src/shared/themes';
import { interfaceScaleFactor } from '../../src/shared/interface-scale';

/** Real reader styles, including the late theme stylesheet and Folio's local stylesheet. */
export async function checkDrawerConsistency(page: Page, engine: string, screenshots?: string, standalone?: Page): Promise<void> {
  const original = await page.evaluate(async () => (await fetch('api/preferences')).json());
  const custom: CustomTheme = { ...structuredClone(builtInDesign('tether')!), id: 'custom-drawer-consistency', name: 'Drawer consistency' };
  Object.assign(custom.colors, { background: '#f0f3f5', surface: '#e4ebef', 'surface-low': '#d9e2e8' });
  if (screenshots) await mkdir(screenshots, { recursive: true });
  const save = async (value: object) => page.evaluate(async value => {
    const response = await fetch('api/preferences', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(value) });
    if (!response.ok) throw Error('Cannot save drawer fixture preferences');
    dispatchEvent(new Event('online'));
  }, value);
  await page.getByRole('button', { name: 'Threads', exact: true }).click();
  await page.getByRole('button', { name: 'Filter threads', exact: true }).click();
  try {
    for (const theme of ['tether', 'tether-dark', 'paseo-midnight', custom.id] as const) for (const uiScale of [.8, 1, 1.8]) {
      const factor = interfaceScaleFactor(uiScale);
      const colors = theme === custom.id ? custom.colors : builtInDesign(theme)!.colors;
      await save({ theme, uiScale, ...(theme === custom.id ? { saveTheme: custom } : {}) });
      await page.waitForFunction(({ factor, background }) => Math.abs(Number(getComputedStyle(document.documentElement).getPropertyValue('--wm-ui-scale')) - factor) < .000001
        && document.documentElement.style.getPropertyValue('--wm-color-background') === background, { factor, background: colors.background });
      if (standalone) {
        await standalone.evaluate(() => dispatchEvent(new Event('online')));
        await standalone.waitForFunction(({ factor, background }) => Math.abs(Number(getComputedStyle(document.documentElement).getPropertyValue('--wm-ui-scale')) - factor) < .000001
          && document.documentElement.style.getPropertyValue('--wm-color-background') === background, { factor, background: colors.background });
      }
      const measure = () => page.evaluate(() => {
        const css = (selector: string) => getComputedStyle(document.querySelector(selector)!);
        const field = (selector: string) => {
          const skin = css(selector), input = css(selector + ' input');
          return { font: input.fontSize, radius: skin.borderRadius, background: skin.backgroundColor, border: skin.borderColor, height: skin.height };
        };
        const probe = document.createElement('div'); probe.style.background = 'var(--tether-low)'; document.body.append(probe);
        const low = getComputedStyle(probe).backgroundColor; probe.remove();
        return { threads: field('.wm-thread-filters .tether-field'), folio: field('#folio-drawer .filter-entry'), low,
          grounds: [css('.wm-annotation-rail').backgroundColor, css('#folio-drawer').backgroundColor],
          headers: [css('.wm-annotation-rail-header').backgroundColor, css('#folio-drawer .top').backgroundColor] };
      });
      for (const query of ['', 'Document']) {
        await page.locator('#folio-drawer [data-folio-id="filter"]').fill(query);
        const state = await measure(), label = `${engine} ${theme} ${uiScale} query=${query}`;
        assert.deepEqual(state.folio, state.threads, `${label}: shared field skin`);
        assert(Math.abs(parseFloat(state.folio.font) - 13 * factor) < .01, `${label}: scaled field type`);
        assert(Math.abs(parseFloat(state.folio.radius) - 7 * factor) < .01, `${label}: scaled field radius`);
        assert.deepEqual(state.grounds, [state.low, state.low], `${label}: shared drawer ground`);
        assert.equal(state.headers[0], state.headers[1], `${label}: shared header ground`);
        if (standalone) {
          await standalone.locator('#filter').fill(query);
          const skin = await standalone.locator('.filter-entry').evaluate(node => {
            const skin = getComputedStyle(node), input = getComputedStyle(node.querySelector('input')!);
            return { font: input.fontSize, radius: skin.borderRadius, background: skin.backgroundColor, border: skin.borderColor, height: skin.height };
          });
          assert.deepEqual(skin, state.threads, `${label}: standalone shares the field skin`);
        }
      }
      await page.locator('#folio-drawer [data-folio-id="filter"]').fill('');
      if (standalone) await standalone.locator('#filter').fill('');
      if (screenshots) await page.screenshot({ path: join(screenshots, `${engine}-${theme}-${uiScale * 100}.png`) });
    }
    console.log(`PASS ${engine}: drawer filter/ground parity, four themes, persisted 80/100/180 scales, empty and active filters`);
  } finally {
    await save({ theme: original.theme ?? 'tether', uiScale: original.uiScale ?? 1 });
    await page.waitForFunction(factor => Math.abs(Number(getComputedStyle(document.documentElement).getPropertyValue('--wm-ui-scale')) - factor) < .000001, interfaceScaleFactor(original.uiScale));
    await page.getByRole('button', { name: 'Filter threads', exact: true }).click();
    await page.getByRole('button', { name: 'Hide threads', exact: true }).click();
  }
}
