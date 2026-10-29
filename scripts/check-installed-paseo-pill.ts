import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';

// Execute Paseo's installed React Native Menu/Tooltip components, not substitutes.
// Keep the app entrypoint off: no daemon connection, account state or visible app window.
const bundlePath = process.argv[2] ?? '/Applications/Paseo.app/Contents/Resources/app-dist/_expo/static/js/web/index-0984fceda5b699fc1e01227ab559194b.js';
const installed = await Bun.file(bundlePath).text();
assert(installed.endsWith('__r(0);'), 'Expected the installed Metro app entrypoint');
const source = installed.slice(0, -'__r(0);'.length);
const build = await Bun.build({ entrypoints: ['integrations/paseo/chat/pill-style.ts'], target: 'browser' });
assert(build.success);
const hook = await build.outputs[0].text();
const screenshots = process.env.TETHER_PASEO_SCREENSHOTS;
if (screenshots) await mkdir(screenshots, { recursive: true });
const server = Bun.serve({ port: 0, fetch: request => new URL(request.url).pathname === '/host.js'
  ? new Response(source, { headers: { 'content-type': 'text/javascript' } })
  : new Response('<!doctype html><div id="root"></div><script src="/host.js"></script>', { headers: { 'content-type': 'text/html' } }) });
try {
  for (const engine of [chromium, webkit]) for (const colorScheme of ['light', 'dark'] as const) {
    const browser = await engine.launch();
    try {
      const page = await browser.newPage({ colorScheme, viewport: { width: 900, height: 500 } });
      await page.goto(server.url.toString());
      await page.addStyleTag({ content: await Bun.file('src/web/components.css').text() });
      await page.evaluate(() => {
        const r = (window as any).__r;
        r(159); // Installed theme configuration, before any host stylesheets.
        const React = r(35), { Tooltip, TooltipTrigger, TooltipContent } = r(3926);
        const { MenuRoot, MenuTrigger } = r(3918), { View } = r(1007);
        const { composerPillStyles } = r(4808);
        const pill = (id: string, title: string) => React.createElement(MenuRoot, { compactMode: 'sheet' },
          React.createElement(Tooltip, null,
            React.createElement(TooltipTrigger, { asChild: true },
              React.createElement(MenuTrigger, { accessibilityRole: 'button', accessibilityLabel: title,
                style: ({ hovered, pressed, open }: any) => [composerPillStyles.body, { margin: 60 },
                  (hovered || pressed || open) && composerPillStyles.bodyActive], testID: id },
                React.createElement(View, { style: { width: 16, height: 16 } }, React.createElement(View)), React.createElement('span', null, '2'))),
            React.createElement(TooltipContent, null, React.createElement('span', null, title))));
        r(87).createRoot(document.querySelector('#root')).render(React.createElement(React.Fragment, null,
          pill('annotations', 'Annotations'), pill('unrelated', 'Other host pill')));
      });
      const pill = page.getByTestId('annotations');
      const tooltip = page.locator('[role="tooltip"]:visible').filter({ hasText: /^Annotations$/ }).first();
      await pill.hover(); await tooltip.waitFor({ state: 'visible' });
      // The old target-level hover capture leaves the host's focus-triggered tooltip intact.
      await page.mouse.move(880, 480); await tooltip.waitFor({ state: 'hidden' });
      await pill.evaluate(node => {
        const stop = (event: Event) => event.stopImmediatePropagation();
        const events = ['pointerover', 'mouseover', 'pointerenter', 'mouseenter'];
        for (const name of events) node.addEventListener(name, stop, true);
        (window as any).removeLegacy = () => { for (const name of events) node.removeEventListener(name, stop, true); };
      });
      await page.keyboard.press('Tab'); await tooltip.waitFor({ state: 'visible' });
      if (screenshots) await page.screenshot({ path: join(screenshots, `${engine.name()}-${colorScheme}-installed-before.png`) });
      await page.evaluate(async source => {
        (window as any).removeLegacy();
        const module = await import(URL.createObjectURL(new Blob([source], { type: 'text/javascript' })));
        (window as any).releasePill = module.styleComposerPillIcon(document.querySelector('[data-testid="annotations"] > div > div'));
      }, hook);
      await page.mouse.move(880, 480);
      const background = (id: string) => page.getByTestId(id).evaluate(node => getComputedStyle(node).backgroundColor);
      const idleBackground = await background('unrelated');
      assert.equal(await background('annotations'), 'rgba(0, 0, 0, 0)', 'Annotations is transparent');
      await page.getByTestId('unrelated').hover();
      const activeBackground = await background('unrelated');
      assert.notEqual(activeBackground, idleBackground, 'Host active and idle tokens differ');
      await pill.hover();
      assert.equal(await background('annotations'), 'rgba(0, 0, 0, 0)', 'Annotations stays transparent on hover');
      assert.equal(await pill.evaluate(node => getComputedStyle(node).borderTopColor), 'rgba(0, 0, 0, 0)');
      console.log(`${engine.name()} ${colorScheme}: idle=${idleBackground}, active=${activeBackground}`);
      // Re-enter focus after mounting, as the live plugin does.
      await page.keyboard.press('Tab'); await page.keyboard.press('Shift+Tab');
      await tooltip.waitFor({ state: 'hidden' });
      await pill.hover(); await page.waitForTimeout(700);
      assert.equal(await tooltip.isVisible(), false, 'Installed host tooltip stays hidden on hover and focus');
      if (screenshots) await page.screenshot({ path: join(screenshots, `${engine.name()}-${colorScheme}-installed-after.png`) });
      await page.getByTestId('unrelated').hover();
      await page.locator('[role="tooltip"]').filter({ hasText: 'Other host pill' }).first().waitFor({ state: 'visible' });
      await page.evaluate(() => (window as any).releasePill());
      await pill.hover(); await tooltip.waitFor({ state: 'visible' });
      console.log(`PASS ${engine.name()} ${colorScheme}: installed Paseo menu/tooltip baseline, legacy focus leak, suppression, unrelated tooltip and cleanup`);
    } finally { await browser.close(); }
  }
} finally { server.stop(); }
