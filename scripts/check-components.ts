import { turnIcons } from '../src/web/turn-icons';
import { interfaceScale, interfaceScaleFactor } from '../src/shared/interface-scale';
import { createWebBundleResponder } from "../src/web/bundle";
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium, webkit } from 'playwright';
import { builtInDesign, builtInThemes, type ThemeDesign } from '../src/shared/themes';
import { folioHtml, folioTheme } from '../src/web/folio-page';

const directory = await mkdtemp('/tmp/tether-components-');
const output = process.env.TETHER_SCREENSHOTS;
if (output) await mkdir(output, { recursive: true });
const build = await Bun.build({ entrypoints: ['tests/browser/components-fixture.ts'], outdir: directory, target: 'browser' });
assert(build.success, build.logs.join('\n'));
const custom: ThemeDesign = structuredClone(builtInDesign('tether')!);
Object.assign(custom.colors, { annotation: '#d180b9', primary: '#315b90', selected: '#bed5eb', background: '#f0f3f5', surface: '#e4ebef' });
const themes = [...builtInThemes.map(theme => [theme.value, builtInDesign(theme.value)!] as const), ['custom', custom] as const];
const screenshotThemes = new Set(['tether', 'tether-dark', 'paseo-midnight', 'custom']);
const pendingMarkup = (await Bun.file('src/web/index.html').text()).match(/<span id="pending-count"[^>]*>[^<]*<\/span>/)![0];
const html = `<!doctype html><link rel="stylesheet" href="/components-fixture.css">
<style>body{overflow:auto;padding:40px;gap:24px;background:var(--tether-bg)}h1{font:500 24px system-ui}#specimens{display:grid;gap:24px;max-width:800px}#agents{display:flex;flex-wrap:wrap;gap:18px}.agent{display:flex;align-items:center;gap:8px}.dot{width:12px;height:12px;border-radius:50%;background:var(--wm-agent-color)}#badges{display:flex;gap:16px;align-items:center}.specimen{padding:24px;border:1px solid var(--tether-line);border-radius:10px}#scroll{overflow:auto;width:200px;height:80px}#scroll>div{height:1000px}.wm-notice{top:auto;bottom:24px;right:24px}.wm-agent-menu{min-width:210px}</style>
<main id="editor"><h1>Shared components</h1><div id="specimens">
<section class="specimen" id="highlights"><p>Review <span class="wm-annotation-highlight">the marked passage</span><button class="wm-annotation-count tether-badge">2</button> and its conversation.</p><p><span class="tether-highlight is-selected">The passage in focus</span><button class="wm-annotation-count tether-badge">1</button></p><div id="agents">${Array.from({length:12},(_,i)=>`<div class="agent" style="--wm-agent-color:var(--tether-agent-${i+1})"><span class="dot"></span><span class="wm-turn-caption tether-pill tether-pill--agent">Agent ${i+1}</span></div>`).join('')}</div></section>
<section id="badges" class="specimen"><span class="tether-badge">3</span><span class="wm-pending-badge tether-badge tether-badge--pending">3 open threads</span><span class="wm-thread-count tether-badge tether-badge--messages">2 messages</span><span class="tether-badge" data-tether-chat="badge" style="position:static">4</span></section>
<section id="badge-centering" class="specimen" style="display:flex;gap:16px;letter-spacing:5px;text-indent:8px">
<button class="tether-badge">1</button><span class="tether-badge">8</span><button class="tether-badge">12</button>
<button class="tether-go">${turnIcons[0]}</button><span class="tether-go tether-agent-menu-badge">${turnIcons[1]}</span>
<span class="tether-go-docs-badge">${turnIcons[2]}</span><span class="tether-pill tether-pill--annotations"><span class="tether-annotations-count">3</span></span>
</section>
<div id="variants" style="position:absolute;left:-10000px">
<div class="tether-dialog"><button class="primary">Primary</button></div>
<div class="tether-offer tether-notice"><button data-primary>Offer</button></div>
<div class="tether-skill-review tether-dialog"><button class="review-close">Close</button></div>
<div class="wm-thread-sizing-menu tether-menu tether-menu--compound"></div>
<div class="tether-menu tether-menu--list tether-menu--theme"><button class="tether-menu-edit">Edit</button></div>
<span class="tether-badge tether-badge--pending is-selected">Selected</span>
<span class="tether-pill tether-pill--filter active"><button>Filter</button></span>
<span id="selected-color" style="background:var(--tether-selected)"></span>
<span id="primary-color" style="background:var(--tether-primary)"></span>
</div><div id="scroll"><div>Scroll motion</div></div></div></main><div id="notice" class="wm-notice tether-notice tether-notice--compact">Role takeover prompt copied.</div><script type="module" src="/components-fixture.js"></script>`;
const folioAssets = await createWebBundleResponder();
const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(request) {
  const path = new URL(request.url).pathname;
  if (path.startsWith("/assets/")) return folioAssets(request);
  if (path === '/') return new Response(html, { headers: { 'content-type': 'text/html' } });
  if (path === '/folio' || path === '/settings') return new Response(folioHtml({ settingsOnly: path === '/settings', apiBase: '/api' }), { headers: { 'content-type': 'text/html' } });
  if (path === '/api/snapshot') return Response.json({ sequence: 1, files: [], retention: { mode: 'days', days: 30 }, preferences: folioTheme() });
  if (path.startsWith('/api/')) return Response.json({});
  const asset = build.outputs.find(asset => '/' + asset.path.split('/').pop() === path);
  return asset ? new Response(Bun.file(asset.path)) : new Response(null, { status: 404 });
} });
try {
  for (const engine of [chromium, webkit]) {
    const browser = await engine.launch();
    try {
      const page = await browser.newPage({ viewport: { width: 1100, height: 800 } });
      await page.goto(server.url.href);
      await page.waitForFunction(() => !!(window as any).fixture);
      const pendingControls = await page.evaluate(markup => (window as any).fixture.pendingControls(markup), pendingMarkup);
      for (const state of [pendingControls.empty, pendingControls.cleared]) {
        for (const control of state) assert.deepEqual(control, { hidden: true, display: 'none', boxes: 0, width: 0, height: 0 }, 'empty pending controls must have no box');
      }
      for (const control of pendingControls.pending) {
        assert.equal(control.hidden, false);
        assert(control.boxes > 0 && control.width > 0 && control.height > 0, 'pending controls must reappear with attention');
      }
      // Other component roots and descendants with authored display must also honor hidden.
      const hiddenLayouts = await page.evaluate(() => {
        const host = document.createElement('div');
        host.innerHTML = '<div class="tether-menu tether-menu--toolbar" hidden><button>Action</button></div><span class="tether-pill tether-pill--filter" hidden>Filter</span><aside class="tether-drawer" hidden>Drawer</aside><button class="tether-go" hidden>Go</button><label class="tether-field" hidden>Field</label><button class="tether-chip" hidden>Chip</button><div class="tether-menu tether-menu--list"><button hidden>Menu action</button></div><div class="tether-thread-card is-expanded"><div class="tether-reply" hidden>Reply</div></div><div class="tether-dialog tether-dialog--stacked"><button hidden>Dialog action</button></div>';
        document.body.append(host);
        const controls = [...host.querySelectorAll<HTMLElement>('[hidden]')];
        const hidden = controls.map(node => node.getClientRects().length);
        controls.forEach(node => node.hidden = false);
        const shown = controls.map(node => node.getClientRects().length);
        host.remove(); return { hidden, shown };
      });
      assert(hiddenLayouts.hidden.every(boxes => boxes === 0), 'hidden component layouts must have no box');
      assert(hiddenLayouts.shown.every(boxes => boxes > 0), 'unhidden component layouts must reappear');
      for (const [name, design] of themes) {
        await page.evaluate(design => (window as any).fixture.theme(design), design);
        await page.waitForTimeout(220); // Let themed badge colors finish their shared transition.
        const state = await page.evaluate(() => {
          const css = getComputedStyle(document.documentElement);
          const colors = Array.from(document.querySelectorAll<HTMLElement>('.dot'), node => getComputedStyle(node).backgroundColor);
          return { mix: css.getPropertyValue('--tether-highlight-mix').trim(), colors, badge: getComputedStyle(document.querySelector('.tether-badge')!).backgroundColor, chat: getComputedStyle(document.querySelector('[data-tether-chat="badge"]')!).backgroundColor, glow: getComputedStyle(document.querySelector('.is-selected')!).boxShadow, motion: (window as any).fixture.motion() };
        });
        assert.equal(state.mix, design.base.endsWith('-dark') ? '58%' : '42%', name);
        assert.equal(new Set(state.colors).size, 12, `${name}: palette slots must render distinctly`);
        assert(!state.colors.includes('rgba(0, 0, 0, 0)'), name);
        assert.equal(state.badge, state.chat, `${name}: chat badge drift`);
        assert.notEqual(state.glow, 'none', name);
        assert.equal(state.motion.duration, 200);
        const variants = await page.evaluate(async () => {
          // Sample settled colors: the selected pending badge transitions background-color.
          await Promise.all(document.getAnimations().map(animation => animation.finished.catch(() => {})));
          const style = (selector: string) => getComputedStyle(document.querySelector(selector)!);
          const close = style('.review-close'), pending = style('.wm-pending-badge');
          return {
            primary: style('.tether-dialog .primary').backgroundColor,
            offer: style('.tether-offer [data-primary]').backgroundColor,
            selected: style('#selected-color').backgroundColor, accent: style('#primary-color').backgroundColor,
            close: [close.borderTopWidth, close.padding, close.fontSize],
            compound: style('.tether-menu--compound').padding,
            pending: [pending.fontSize, pending.padding, pending.minHeight],
            selectedBadge: style('.tether-badge--pending.is-selected').backgroundColor,
            edit: style('.tether-menu-edit').padding,
            filter: style('.tether-pill--filter.active').backgroundColor,
          };
        });
        assert.equal(variants.primary, variants.selected, `${name}: dialog primary`);
        assert.equal(variants.offer, variants.accent, `${name}: offer primary`);
        assert.deepEqual(variants.close, ['0px', '2px 9px', '20px'], `${name}: review close`);
        assert.equal(variants.compound, '12px', `${name}: compound menu`);
        assert.deepEqual(variants.pending, ['11px', '2px 7px', '20px'], `${name}: pending badge`);
        assert.equal(variants.selectedBadge, variants.selected, `${name}: selected badge`);
        assert.equal(variants.edit, '0px', `${name}: theme edit`);
        assert.equal(variants.filter, variants.selected, `${name}: active filter`);
        await page.evaluate(() => (window as any).fixture.menu());
        await page.getByRole('menuitem', { name: 'Go', exact: true }).waitFor();
        assert.deepEqual(await page.getByRole('menuitem').allTextContents(), ['Go', 'Add another agent', 'Rename agent…', 'Remove agent', 'Copy role takeover prompt']);
        assert.equal(await page.locator(':focus').textContent(), 'Go');
        await page.keyboard.press('ArrowDown');
        assert.equal(await page.locator(':focus').textContent(), 'Add another agent');
        await page.keyboard.press('ArrowDown');
        assert.equal(await page.locator(':focus').textContent(), 'Rename agent…');
        const centers = await page.locator('#badge-centering :is(.tether-badge, .tether-go, .tether-go-docs-badge, .tether-annotations-count)').evaluateAll(nodes => nodes.map(node => {
          const frame = node.getBoundingClientRect(), svg = node.querySelector('svg');
          const range = document.createRange(); range.selectNodeContents(node);
          const content = svg ? svg.getBoundingClientRect() : range.getBoundingClientRect();
          return { kind: node.className, dx: content.x + content.width / 2 - frame.x - frame.width / 2,
            dy: content.y + content.height / 2 - frame.y - frame.height / 2 };
        }));
        for (const center of centers) {
          assert(Math.abs(center.dx) <= 1 && Math.abs(center.dy) <= 1, `${name}: badge contents off center ${JSON.stringify(center)}`);
        }
        const badge = page.locator('.tether-menu .tether-agent-menu-badge');
        assert.equal(await badge.locator('svg').count(), 1);
        assert.equal(await badge.evaluate(node => getComputedStyle(node).borderRadius), '50%');
        if (output && engine === chromium && screenshotThemes.has(name)) {
          await page.screenshot({ path: join(output, `${name}-menu-badges-highlights.png`) });
          await page.locator('#notice').screenshot({ path: join(output, `${name}-toast.png`) });
        }
        await page.keyboard.press('Escape');
        assert.equal(await page.locator('.wm-agent-menu').count(), 0);
        await page.evaluate(() => (window as any).fixture.dialog());
        const dialog = page.getByRole('dialog', { name: 'Reconnect Tether to cmux' });
        await dialog.waitFor();
        assert.notEqual(await dialog.evaluate(node => getComputedStyle(node).backgroundColor), 'rgba(0, 0, 0, 0)');
        if (output && engine === chromium && screenshotThemes.has(name)) await page.screenshot({ path: join(output, `${name}-dialog.png`) });
        await dialog.getByRole('button', { name: 'Close', exact: true }).click();
        await page.locator('#notice').evaluate(node => node.textContent = 'Role takeover prompt copied.');
      }
      await page.setViewportSize({ width: 1000, height: 800 });
      await page.evaluate(() => (window as any).fixture.edge());
      const edgeButton = page.locator('#edge-controls .wm-turn-agent:not([hidden]) button');
      await edgeButton.click();
      await page.locator('.wm-agent-menu').waitFor();
      const anchor = (await edgeButton.boundingBox())!, menu = (await page.locator('.wm-agent-menu').boundingBox())!;
      assert(menu.x + menu.width <= anchor.x || menu.x >= anchor.x + anchor.width || menu.y + menu.height <= anchor.y || menu.y >= anchor.y + anchor.height, 'Clamped menu must not cover its invoking dot');
      assert.deepEqual(await page.evaluate(() => (window as any).edgeState), { sends: 0, actions: 0 });
      await page.keyboard.press('Escape');
      await page.mouse.dblclick(anchor.x + anchor.width / 2, anchor.y + anchor.height / 2, { delay: 100 });
      assert.deepEqual(await page.evaluate(() => (window as any).edgeState), { sends: 1, actions: 0 });
      assert.equal(await page.locator('.wm-agent-menu').count(), 0);
      await page.locator('#edge-controls').evaluate(node => node.remove());
      await page.evaluate(() => (window as any).fixture.scroll());
      await page.waitForTimeout(40);
      await page.locator('#scroll').dispatchEvent('wheel');
      const stopped = await page.locator('#scroll').evaluate(node => node.scrollTop);
      await page.waitForTimeout(240);
      assert.equal(await page.locator('#scroll').evaluate(node => node.scrollTop), stopped);
      assert(stopped < 700, 'wheel must interrupt the scroll');
      await page.emulateMedia({ reducedMotion: 'reduce' });
      assert.equal(await page.evaluate(() => (window as any).fixture.motion().duration), 0);
      await page.evaluate(() => (window as any).fixture.scroll());
      assert.equal(await page.locator('#scroll').evaluate(node => node.scrollTop), 700);
      // Real standalone pages receive the same rules without reader dependencies.
      for (const path of ['/folio', '/settings']) {
        await page.goto(new URL(path, server.url).href);
        assert.equal(await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--tether-highlight-mix').trim()), '58%');
        if (path === '/folio') {
          await page.locator('#more').click();
          for (const scale of [1, interfaceScale.min, interfaceScale.max, 1 / interfaceScale.base]) {
            // Check the untouched default before injecting the boundary cases.
            if (scale !== 1) await page.evaluate(value => document.documentElement.style.setProperty('--wm-ui-scale', String(value)), interfaceScaleFactor(scale));
            const radius = await page.locator('#app-menu').evaluate(node => parseFloat(getComputedStyle(node).borderRadius));
            assert(Math.abs(radius - 9 * interfaceScaleFactor(scale)) < .001, `Folio menu radius at ${scale}: ${radius}px`);
          }
        } else {
          assert.equal(await page.locator('#settings-dialog').evaluate(node => getComputedStyle(node).boxShadow), 'none');
        }
      }
      console.log(`${engine.name()}: hidden pending controls and component layouts, twelve themes, shared badges, palette, glows, menu keyboard, dialogs, motion interruption/reduction, Folio and Settings passed.`);
    } finally { await browser.close(); }
  }
} finally { server.stop(); await rm(directory, { recursive: true, force: true }); }
