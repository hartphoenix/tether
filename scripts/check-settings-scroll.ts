import "./no-system-browser";
import { createWebBundleResponder } from "../src/web/bundle";
import { chromium, webkit } from 'playwright';
import assert from 'node:assert/strict';
import { folioHtml, folioTheme } from '../src/web/folio-page';

const folioAssets = await createWebBundleResponder();
const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(request) {
  const path = new URL(request.url).pathname;
  if (path.startsWith("/assets/")) return folioAssets(request);
  if (path === '/settings') return new Response(folioHtml({ settingsOnly: true, apiBase: '/api' }), { headers: { 'Content-Type': 'text/html' } });
  if (path === '/api/snapshot') return Response.json({ sequence: 1, files: [], retention: { mode: 'days', days: 30 }, preferences: folioTheme() });
  return Response.json({});
} });
try {
  for (const engine of [chromium, webkit]) {
    const browser = await engine.launch();
    try {
      for (const width of [960]) {
        const page = await browser.newPage({ viewport: { width, height: 600 } });
        const waitForScroll = async (label: string, condition: () => boolean) => {
          try { await page.waitForFunction(condition, {}, { timeout: 2000 }); }
          catch (cause) { throw new Error(`${engine.name()} ${width}px ${label}: ${JSON.stringify(await page.evaluate(() => ({ y: scrollY, height: innerHeight, document: document.documentElement.scrollHeight, body: document.body.scrollHeight, bodyHeight: document.body.clientHeight, overflow: getComputedStyle(document.body).overflow })))}`, { cause }); }
        };
        await page.goto(new URL('/settings', server.url).href);
        await page.locator('#settings-save').waitFor({ state: 'attached' });
        await page.evaluate(() => window.scrollTo(0, 0));
        // Actual wheel input over Settings must reach the page scroller. Locator
        // clicks and scrollIntoView bypass scroll chaining and missed this bug.
        await page.mouse.move(width / 2, 100);
        await page.mouse.wheel(0, 600);
        await waitForScroll('wheel down', () => window.scrollY > 0);
        await page.mouse.wheel(0, 10000);
        await waitForScroll('wheel to bottom', () => window.scrollY + innerHeight >= document.documentElement.scrollHeight - 2);
        const bounds = await page.locator('#settings-save').boundingBox();
        assert(bounds && bounds.y >= 0 && bounds.y + bounds.height <= page.viewportSize()!.height, 'Save preferences must be inside the viewport');
        await page.mouse.wheel(0, -10000);
        await waitForScroll('wheel up', () => window.scrollY === 0);
        await page.locator('#settings-title').click();
        await page.keyboard.press('PageDown');
        await waitForScroll('PageDown', () => window.scrollY > 0);
        await page.close();
      }
    } finally { await browser.close(); }
  }
  console.log(`Settings scrolling passed: wheel down/up, bottom reachability, and PageDown in Chromium and WebKit (desktop).`);
} finally { server.stop(); }
