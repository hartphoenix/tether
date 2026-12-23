import "./no-system-browser";
import { chatCss } from '../integrations/paseo/chat/style';
import { installedPaseo } from './fixtures/installed-paseo';
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';

// Other browser checks isolate Bun's browser lifecycles too: closing Chromium
// before WebKit in one process can stall WebKit during GC. Keep each host case
// independent and bound even evaluate()/browser.close(), which have no timeout.
const cases = ['chromium:light', 'chromium:dark', 'webkit:light', 'webkit:dark'];
const selected = process.env.TETHER_INSTALLED_PILL_CASE;
if (!selected) {
  for (const testCase of cases) {
    const child = Bun.spawn([process.execPath, import.meta.path, ...process.argv.slice(2)], {
      env: { ...process.env, TETHER_INSTALLED_PILL_CASE: testCase }, stdout: 'inherit', stderr: 'inherit',
      timeout: 60_000, killSignal: 'SIGKILL',
    });
    const code = await child.exited;
    assert.equal(code, 0, `${testCase}: installed-host check failed (exit ${code}; 60s process deadline). Last phase above identifies the stalled operation.`);
  }
  process.exit(0);
}
assert(cases.includes(selected), 'Unknown installed-host pill case');
const phase = (name: string) => console.log(`[${selected}] ${name}`);
phase('discover bundle and build fixtures');

// Execute Paseo's installed React Native Menu/Tooltip components, not substitutes.
// Keep the app entrypoint off: no daemon connection, account state or visible app window.
const { source, ids } = await installedPaseo(process.argv[2]);
const build = await Bun.build({ entrypoints: ['integrations/paseo/chat/pill-style.ts'], target: 'browser' });
assert(build.success);
const hook = await build.outputs[0].text();
const rowsBuild = await Bun.build({ entrypoints: ['integrations/paseo/client/go-docs.ts'], target: 'browser' });
assert(rowsBuild.success);
const rowsModule = await rowsBuild.outputs[0].text();
const screenshots = process.env.TETHER_PASEO_SCREENSHOTS;
if (screenshots) await mkdir(screenshots, { recursive: true });
const server = Bun.serve({ port: 0, fetch: request => new URL(request.url).pathname === '/host.js'
  ? new Response(source, { headers: { 'content-type': 'text/javascript' } })
  : new Response('<!doctype html><div id="root"></div><script src="/host.js"></script>', { headers: { 'content-type': 'text/html' } }) });
try {
  for (const engine of [chromium, webkit]) for (const colorScheme of ['light', 'dark'] as const) {
    if (`${engine.name()}:${colorScheme}` !== selected) continue;
    phase('launch browser');
    const browser = await engine.launch();
    try {
      phase('load installed host');
      const page = await browser.newPage({ colorScheme, viewport: { width: 900, height: 500 } });
      await page.goto(server.url.toString());
      await page.addStyleTag({ content: await Bun.file('src/web/components.css').text() });
      await page.evaluate(ids => {
        const r = (window as any).__r;
        r(ids.theme); // Installed theme configuration, before any host stylesheets.
        const React = r(ids.react), { Tooltip, TooltipTrigger, TooltipContent } = r(ids.tooltip);
        const { MenuRoot, MenuTrigger } = r(ids.menu), { View } = r(ids.view);
        const styles = r(ids.pillStyles), composerPillStyles = styles.composerPillStyles ?? styles.pillStyles;
        const pill = (id: string, title: string) => React.createElement(MenuRoot, { compactMode: 'sheet' },
          React.createElement(Tooltip, null,
            React.createElement(TooltipTrigger, { asChild: true },
              React.createElement(MenuTrigger, { accessibilityRole: 'button', accessibilityLabel: title,
                style: ({ hovered, pressed, open }: any) => [composerPillStyles.body, { margin: 60 },
                  (hovered || pressed || open) && composerPillStyles.bodyActive], testID: id },
                React.createElement(View, { style: { width: 16, height: 16 } }, React.createElement(View)), React.createElement('span', null, '2'))),
            React.createElement(TooltipContent, null, React.createElement('span', null, title))));
        // From Paseo 0.20, menus and tooltips need the app's action registry above them.
        const withActions = (child: unknown) => { if (ids.actions === undefined) return child; const A = r(ids.actions), scopes = A.createActionScopeStore(); return React.createElement(A.ActionRegistryProvider, { actions: A.createActionRegistry({ scopes }), scopes }, child); };
        r(ids.reactDOM).createRoot(document.querySelector('#root')).render(withActions(React.createElement(React.Fragment, null,
          pill('annotations', 'Annotations'), pill('unrelated', 'Other host pill'))));
      }, ids);
      phase('baseline tooltip and legacy focus');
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
      phase('install pill style and verify colors');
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
      phase('suppressed tooltip on keyboard focus and hover');
      // Re-enter focus after mounting, as the live plugin does.
      await page.keyboard.press('Tab'); await page.keyboard.press('Shift+Tab');
      await tooltip.waitFor({ state: 'hidden' });
      await pill.hover(); await page.waitForTimeout(700);
      assert.equal(await tooltip.isVisible(), false, 'Installed host tooltip stays hidden on hover and focus');
      if (screenshots) await page.screenshot({ path: join(screenshots, `${engine.name()}-${colorScheme}-installed-after.png`) });
      phase('unrelated tooltip and cleanup restoration');
      await page.getByTestId('unrelated').hover();
      await page.locator('[role="tooltip"]').filter({ hasText: 'Other host pill' }).first().waitFor({ state: 'visible' });
      await page.evaluate(() => (window as any).releasePill());
      await pill.hover(); await tooltip.waitFor({ state: 'visible' });
      console.log(`PASS ${engine.name()} ${colorScheme}: installed Paseo menu/tooltip baseline, legacy focus leak, suppression, unrelated tooltip and cleanup`);
      phase('mount installed Go-docs popover');
      await page.addStyleTag({ content: await Bun.file('src/web/folio.css').text() });
      await page.evaluate(async ({ source, ids }) => {
        const r = (window as any).__r, React = r(ids.react), { MenuRoot, MenuTrigger } = r(ids.menu), { PluginPopoverSurface } = r(ids.popover);
        const module = await import(URL.createObjectURL(new Blob([source], { type: 'text/javascript' })));
        document.documentElement.classList.add('tether-go-docs-host');
        const container = document.createElement('div'); document.body.append(container);
        const Rows = () => {
          const ref = React.useRef(null);
          React.useEffect(() => { module.renderGoDocuments(ref.current, [
            {documentId:'00000000-0000-4000-8000-000000000001',name:'Build spec',path:'/Users/me/notes/build-spec.md',pinned:false,missing:false,attentionCount:2,agents:[],openedAt:1},
            {documentId:'00000000-0000-4000-8000-000000000002',name:'Review notes',path:'/Users/me/notes/review.md',pinned:false,missing:false,attentionCount:1,agents:[],openedAt:1},
          ], {open:async()=>{},send:async()=>({}),menu:()=>{},notice:()=>{}}); }, []);
          return React.createElement(r(ids.view).View, null, React.createElement('div', {ref}));
        };
        const withActions = (child: unknown) => { if (ids.actions === undefined) return child; const A = r(ids.actions), scopes = A.createActionScopeStore(); return React.createElement(A.ActionRegistryProvider, { actions: A.createActionRegistry({ scopes }), scopes }, child); };
        r(ids.reactDOM).createRoot(container).render(withActions(React.createElement(MenuRoot, {open:true,compactMode:'sheet'},
          React.createElement(MenuTrigger, {testID:'go-trigger',style:{margin:80}}, React.createElement('span',null,'Go')),
          React.createElement(PluginPopoverSurface, {testID:'go-surface',sheetTitle:'Builder',side:'bottom',align:'start'}, React.createElement(Rows)))));
      }, { source: rowsModule, ids });
      phase('measure popover width and Folio gutters');
      const surface = page.getByTestId('go-surface');
      await page.locator('.tether-go-docs .file-row').first().waitFor();
      await page.waitForTimeout(400);
      const bounds = await surface.boundingBox();
      assert(bounds && bounds.width >= 280 && bounds.width <= 282 && bounds.height <= 440);
      const spacing = await page.locator('.tether-go-docs').evaluate(node => {
        const host = document.querySelector<HTMLElement>('[data-testid="go-surface"]')!;
        const outer = host.getBoundingClientRect(), box = {top:outer.top+host.clientTop, bottom:outer.bottom-host.clientTop, left:outer.left+host.clientLeft, right:outer.right-host.clientLeft}, first = node.firstElementChild!.getBoundingClientRect(), last = node.lastElementChild!.getBoundingClientRect();
        const probe = document.createElement('span'); probe.style.cssText = 'position:absolute;width:var(--folio-gutter)'; node.append(probe);
        const gutter = parseFloat(getComputedStyle(probe).width); probe.remove();
        return { gutter, top:first.top-box.top, bottom:box.bottom-last.bottom, left:first.left-box.left, right:box.right-first.right };
      });
      for (const side of ['top','bottom','left','right'] as const) assert.equal(spacing[side], spacing.gutter, `Folio gutter on ${side}`);
      console.log(`${engine.name()} ${colorScheme}: Go-docs surface ${bounds.width}px; equal Folio gutters ${spacing.gutter}px`);
      if (screenshots) await page.screenshot({ path: join(screenshots, `${engine.name()}-${colorScheme}-installed-go-docs.png`) });
      phase('long list scrolling and truncation');
      await page.locator('.tether-go-docs').evaluate(node => {
        const row = node.firstElementChild!;
        for(let i=0;i<30;i++) {
          const clone = row.cloneNode(true) as HTMLElement;
          clone.querySelector('.name')!.textContent = 'An unusually long document title '.repeat(20);
          node.append(clone);
        }
      });
      await page.waitForTimeout(300);
      const scroll = await surface.evaluate(node => {
        const elements = [node, ...node.querySelectorAll<HTMLElement>('*')];
        const scrolling = elements.find(el => el.scrollHeight > el.clientHeight && ['auto','scroll'].includes(getComputedStyle(el).overflowY));
        if (!scrolling) return null;
        scrolling.scrollTop = 100;
        return {height:scrolling.clientHeight,scrollTop:scrolling.scrollTop,width:scrolling.clientWidth,scrollWidth:scrolling.scrollWidth,
          horizontal:elements.filter(el => ['auto','scroll'].includes(getComputedStyle(el).overflowX)).every(el => el.scrollWidth === el.clientWidth)};
      });
      assert(scroll && scroll.height <= 440 && scroll.scrollTop > 0, 'Installed host scrolls a long list within its height cap');
      assert.equal(scroll.scrollWidth, scroll.width, 'Long titles never create horizontal scrolling');
      assert(scroll.horizontal);
      assert.equal(await page.locator('.tether-go-docs').evaluate(node => node.scrollWidth === node.clientWidth), true);
      console.log(`${engine.name()} ${colorScheme}: long list scrolls inside ${scroll.height}px cap; horizontal extent ${scroll.scrollWidth} = ${scroll.width}px`);
      if (screenshots) await page.screenshot({ path: join(screenshots, `${engine.name()}-${colorScheme}-installed-go-docs-long.png`) });
      phase('annotations popover edges');
      // The annotations batch spans the installed popover edge to edge, neither padded twice nor clipped.
      await page.addStyleTag({ content: chatCss });
      await page.evaluate(({ ids }) => {
        const r = (window as any).__r, React = r(ids.react), { MenuRoot, MenuTrigger } = r(ids.menu), { PluginPopoverSurface } = r(ids.popover);
        const withActions = (child: unknown) => { if (ids.actions === undefined) return child; const A = r(ids.actions), scopes = A.createActionScopeStore(); return React.createElement(A.ActionRegistryProvider, { actions: A.createActionRegistry({ scopes }), scopes }, child); };
        const Batch = () => {
          const ref = React.useRef(null);
          React.useEffect(() => {
            const panel = document.createElement('div'); panel.dataset.tetherChat = 'batch';
            panel.innerHTML = '<ol><li><button class="tether-collection-edit"><span class="tether-collection-label">A note</span></button></li></ol><p></p><div><button>Send</button></div>';
            (ref.current as HTMLElement).append(panel);
          }, []);
          return React.createElement(r(ids.view).View, { ref });
        };
        const container = document.createElement('div'); document.body.append(container);
        r(ids.reactDOM).createRoot(container).render(withActions(React.createElement(MenuRoot, {open:true,compactMode:'sheet'},
          React.createElement(MenuTrigger, {testID:'notes-trigger',style:{margin:80}}, React.createElement('span',null,'Notes')),
          React.createElement(PluginPopoverSurface, {testID:'notes-surface',sheetTitle:'Annotations',side:'bottom',align:'start'}, React.createElement(Batch)))));
      }, { ids });
      await page.locator('[data-tether-chat="batch"] li').waitFor();
      const edges = await page.locator('[data-tether-chat="batch"]').evaluate(batch => {
        const host = document.querySelector<HTMLElement>('[data-testid="notes-surface"]')!, outer = host.getBoundingClientRect(), box = batch.getBoundingClientRect();
        return { top: box.top - (outer.top + host.clientTop), left: box.left - (outer.left + host.clientLeft), right: (outer.right - host.clientLeft) - box.right, bottom: (outer.bottom - host.clientTop) - box.bottom };
      });
      for (const side of ['top', 'left', 'right', 'bottom'] as const) assert(Math.abs(edges[side]) < 1, `Annotations batch meets the popover's ${side} edge: ${JSON.stringify(edges)}`);
      console.log(`${engine.name()} ${colorScheme}: annotations batch fills the popover edge to edge`);
    } finally { phase('close browser'); await browser.close(); phase('browser closed'); }
  }
} finally { server.stop(); }
