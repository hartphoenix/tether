import "./no-system-browser";
import { chromium, webkit } from 'playwright';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { createDaemon } from '../src/server/server';
import { resolveConfig } from '../src/server/config';
import { createWebBundleResponder } from '../src/web/bundle';
import assert from 'node:assert/strict';
if (!process.env.TETHER_CHECK_ENGINE) {
  for (const engine of ['chromium', 'webkit']) {
    const child = Bun.spawn([process.execPath, import.meta.path], {
      env: { ...process.env, TETHER_CHECK_ENGINE: engine }, stdout: 'inherit', stderr: 'inherit',
    });
    if (await child.exited !== 0) throw new Error(`${engine} table-layout checks failed`);
  }
  process.exit(0);
}
const root = await mkdtemp('/tmp/tether-table-check-');
const web = await createWebBundleResponder();
const daemon = createDaemon({config: resolveConfig({runtimeDir:join(root,'runtime'), configDir:join(root,'config')}), web, webAssets:web});
const browser = await (process.env.TETHER_CHECK_ENGINE === 'webkit' ? webkit : chromium).launch({headless:true});
try {
  await daemon.ready;
  const path = join(root, 'table.md');
  const source = '# Tables\n\n| Name | Description | Status |\n| --- | --- | --- |\n| Example | A long description with plenty of words that should wrap naturally across the width available to this table. Additional context keeps this example wider than the smaller desktop window. | Ready |\n';
  await writeFile(path, source);
  const grant = await daemon.service.open(path);
  const page = await browser.newPage({viewport:{width:1600,height:900}});
  page.on('pageerror', error => console.error(error.message));
  await page.goto((await daemon.launchView(grant.documentId)).url);
  const table = page.locator('table.children');
  await table.waitFor();
  await page.waitForTimeout(500);
  // Row insertion must follow the centered table, including canvas zoom.
  const checkRowInsertion = async () => {
    const cell = await table.locator('td').first().boundingBox();
    await page.mouse.move(cell!.x + cell!.width / 2, cell!.y + cell!.height / 2);
    await page.mouse.move(cell!.x + cell!.width / 2, cell!.y + cell!.height - 3, {steps: 3});
    const handle = page.locator('[data-role="x-line-drag-handle"]');
    await page.waitForFunction(() => document.querySelector('[data-role="x-line-drag-handle"]')?.getAttribute('data-show') === 'true');
    await page.waitForTimeout(100);
    const line = await handle.boundingBox(), bounds = await table.boundingBox();
    assert(line && bounds && Math.abs(line.x - bounds.x) < 2 && Math.abs(line.width - bounds.width) < 2,
      `Row insertion escaped table: ${JSON.stringify({line, bounds})}`);
    await page.mouse.move(0, 0);
  };
  await checkRowInsertion();
  const sizes = () => table.locator('th').evaluateAll(cells => cells.map(cell => cell.getBoundingClientRect().width));
  const before = await sizes();
  const bounds = await table.boundingBox();
  assert(bounds && bounds.x >= 10 && bounds.x + bounds.width <= 1590, JSON.stringify(bounds));
  const cell = await table.locator('th').first().boundingBox();
  await page.mouse.move(cell!.x + cell!.width - 1, cell!.y + cell!.height / 2);
  await page.mouse.down();
  await page.mouse.move(cell!.x + cell!.width + 150, cell!.y + cell!.height / 2, {steps:12});
  await page.mouse.up();
  await page.waitForTimeout(500);
  const inner = await sizes();
  assert(inner[0]! > before[0]! + 40, `Resize failed: ${before} -> ${inner}`);
  assert(Math.abs(inner.reduce((a,b) => a+b,0) - before.reduce((a,b) => a+b,0)) < 2, 'Inner drag changed total width');
  const outer = await table.locator('th').last().boundingBox();
  await page.mouse.move(outer!.x + outer!.width - 1, outer!.y + outer!.height / 2);
  await page.mouse.down();
  await page.mouse.move(outer!.x + outer!.width - 101, outer!.y + outer!.height / 2, {steps:12});
  const dragged = await table.boundingBox();
  await page.mouse.up(); await page.waitForTimeout(300);
  const released = await table.boundingBox();
  assert(Math.abs(released!.width - dragged!.width) < 2, `Release changed chosen width: ${dragged!.width} -> ${released!.width}`);
  assert(released!.width < bounds!.width - 150, 'Outer edge did not shrink total width');
  await checkRowInsertion();
  const resized = await sizes();
  await page.reload(); await table.waitFor(); await page.waitForTimeout(500);
  const restored = await sizes();
  assert(Math.abs(restored[0]! - resized[0]!) < 3, `Reload: ${resized} -> ${restored}`);
  assert.equal(await readFile(path, 'utf8'), source, 'Resizing changed Markdown');
  await page.setViewportSize({width:1800,height:900}); await page.waitForTimeout(200);
  assert(Math.abs((await table.boundingBox())!.width - released!.width) < 2, 'Wider view grew chosen width');
  await page.locator('#zoom-slider').evaluate((input: HTMLInputElement) => { input.value = '125'; input.dispatchEvent(new Event('input', {bubbles:true})); });
  await page.waitForTimeout(300);
  assert(Math.abs((await table.boundingBox())!.width / released!.width - 1.25) < .01, 'Zoom did not retain text-relative width');
  await checkRowInsertion();
  await page.locator('#zoom-slider').evaluate((input: HTMLInputElement) => { input.value = '100'; input.dispatchEvent(new Event('input', {bubbles:true})); });
  await page.waitForTimeout(200);
  await page.setViewportSize({width:800,height:800}); await page.waitForTimeout(200);
  const narrow = await table.boundingBox();
  assert(narrow && narrow.x >= 10 && narrow.x + narrow.width <= 790, `Viewport fit: ${JSON.stringify(narrow)}`);
  assert(narrow.width < released!.width - 20, 'Narrow view did not shrink the chosen width');
  const wordsFit = await table.locator('th, td').evaluateAll(cells => cells.every(cell => {
    const textStyle = getComputedStyle(cell.querySelector('p') ?? cell);
    const cellStyle = getComputedStyle(cell);
    const context = document.createElement('canvas').getContext('2d')!;
    context.font = textStyle.font;
    const longest = Math.max(...(cell.textContent ?? '').split(/\s+/).map(word => context.measureText(word).width));
    return cell.getBoundingClientRect().width + 1 >= longest + parseFloat(cellStyle.paddingLeft) + parseFloat(cellStyle.paddingRight);
  }));
  assert(wordsFit, 'Narrow view shrank a column below its longest word');
  await page.setViewportSize({width:1600,height:900}); await page.waitForTimeout(200);
  assert(Math.abs((await table.boundingBox())!.width - released!.width) < 2, 'Chosen width was lost after a narrow view');
  const changed = '# Tables\n\n| Name | Value |\n| --- | --- |\n| x | y |\n\n| Status | Description | Name |\n| --- | --- | --- |\n| Ready | A long description with plenty of words that should wrap naturally across the width available to this table. Additional context keeps this example wider than the smaller desktop window. | Example |\n';
  await writeFile(path, changed);
  await page.reload(); await page.waitForTimeout(800);
  // The review survives a reload (spec, Stop 2, November 27): the fixture's write is a change since the last read.
  await page.locator('#save-review').click(); await page.locator('#save-review').waitFor({ state: 'hidden' });
  const matched = page.locator('table.children').nth(1);
  const widths = await matched.locator('th').evaluateAll(cells => cells.map(cell => cell.getBoundingClientRect().width));
  assert(Math.abs(widths[2]! - resized[0]!) < 4, `Header match: ${resized} -> ${widths}`);
  const border = await matched.locator('th').first().boundingBox();
  // Cell padding retains the ordinary context menu; only the border resets layout.
  await page.mouse.click(border!.x + 4, border!.y + border!.height / 2, {button:'right'});
  await page.getByRole('menu', {name:'Insert', exact:true}).waitFor();
  assert.equal(await page.getByRole('menuitem', {name:'Reset layout', exact:true}).count(), 0);
  await page.keyboard.press('Escape');
  await page.mouse.click(border!.x + border!.width - 1, border!.y + border!.height / 2, {button:'right'});
  assert.deepEqual(await page.getByRole('menuitem').allTextContents(), ['Reset layout']);
  await page.getByRole('menuitem', {name:'Reset layout', exact:true}).click();
  await page.waitForTimeout(300);
  const reset = await matched.locator('th').nth(2).evaluate(cell => cell.getBoundingClientRect().width);
  assert(reset < widths[2]! - 40, 'Reset did not restore content sizing');
  assert(Math.abs((await matched.boundingBox())!.width - bounds!.width) < 3, 'Reset did not restore automatic total width');
  await page.reload(); await page.waitForTimeout(500);
  assert.equal(await readFile(path, 'utf8'), changed, 'Reset changed Markdown');
  const resetReload = await page.locator('table.children').nth(1).locator('th').nth(2).evaluate(cell => cell.getBoundingClientRect().width);
  assert(Math.abs(resetReload - reset) < 3, 'Reset was not persisted');
  // Restore one saved layout, then remove all its identifying headers.
  await page.evaluate(async () => { await fetch('api/position', {method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify({scroll:0, tableLayouts:[{headers:['Name','Description','Status'], widthEm:60, widths:{'name:Name':.3,'name:Description':.5,'name:Status':.2}}]})}); });
  await writeFile(path, '# New table\n\n| Fresh | Different |\n| --- | --- |\n| a | b |\n');
  await page.reload(); await page.waitForTimeout(600);
  const remaining = await page.evaluate(async () => (await (await fetch('api/bootstrap')).json()).tableLayouts);
  assert.deepEqual(remaining, [], 'Unmatched saved layouts were not dropped');
  const placement = await table.evaluate(element => {
    const bounds = element.getBoundingClientRect();
    const column = document.querySelector('.ProseMirror h1')!.getBoundingClientRect();
    return { left: bounds.left, right: bounds.right, center: (bounds.left + bounds.right) / 2,
      columnLeft: column.left, columnRight: column.right, columnCenter: (column.left + column.right) / 2,
      alignment: getComputedStyle(element.querySelector('td')!).textAlign };
  });
  assert(placement.left >= placement.columnLeft && placement.right <= placement.columnRight,
    `Narrow table escaped prose margins: ${JSON.stringify(placement)}`);
  assert(Math.abs(placement.center - placement.columnCenter) < 1,
    `Narrow table is not centered: ${JSON.stringify(placement)}`);
  assert(['left', 'start'].includes(placement.alignment), `Cell alignment changed: ${placement.alignment}`);
  // Typography changes must resize content columns even when outer boxes stay fixed.
  const settleFonts = () => page.evaluate(async () => {
    document.querySelector('table.children')!.getBoundingClientRect();
    await document.fonts.ready;
    await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
  });
  await page.evaluate(() => {
    document.documentElement.style.setProperty('--wm-bodySpacing', '2px');
  });
  await settleFonts();
  const fontWidths = await sizes();
  await page.setViewportSize({width:1101,height:800});
  await settleFonts();
  await page.setViewportSize({width:1100,height:800});
  await settleFonts();
  const remeasured = await sizes();
  assert(fontWidths.every((width, i) => Math.abs(width - remeasured[i]!) < 1), `Font change left stale columns: ${fontWidths} -> ${remeasured}`);
  console.log('PASS inner/outer resize, held total across release/reload/window/zoom, word minima, private persistence, reordered headers/table insertion, reset, viewport fit, unmatched-header removal, typography reflow, Markdown unchanged');
} finally { await browser.close(); await daemon.stop(); await rm(root,{recursive:true,force:true}); }
