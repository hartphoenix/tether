import { resolve } from 'node:path';
import type { JSDOM } from 'jsdom';

// JSDOM does not load ES modules. Execute the same browser entry as an IIFE.
const build = await Bun.build({ entrypoints: [resolve(import.meta.dir, '../src/web/folio-entry.ts')], target: 'browser', format: 'iife' });
if (!build.success) throw new Error(build.logs.map(String).join('\n'));
const javascript = await build.outputs.find(output => output.path.endsWith('.js'))!.text();
const css = await build.outputs.find(output => output.path.endsWith('.css'))!.text();
export function mountFolioPage(dom: JSDOM): void {
  const style = dom.window.document.createElement('style'); style.textContent = css;
  dom.window.document.head.prepend(style);
  const close = dom.window.close.bind(dom.window);
  dom.window.close = () => { dom.window.dispatchEvent(new dom.window.PageTransitionEvent("pagehide")); close(); };
  dom.window.eval(javascript);
}
