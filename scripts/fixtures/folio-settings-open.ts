import assert from 'node:assert/strict';
import type { Page } from 'playwright';
import { mountFolioWebview } from '../../integrations/paseo/client/web-folio';

/** Real reader click and emitted source → production webview adapter → host navigation callback. */
export async function checkDrawerSettingsHostOpen(page: Page): Promise<void> {
  const listeners = new Map<string, (event: object) => void>();
  const guest = {
    style: {}, setAttribute() {}, remove() {},
    addEventListener: (name: string, listener: (event: object) => void) => listeners.set(name, listener),
    removeEventListener: (name: string) => listeners.delete(name),
  };
  const original = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { createElement: () => guest } });
  const opened: string[] = [];
  const dispose = mountFolioWebview({ appendChild() {} }, {
    kind: 'reader', cacheKey: page.url(), saved: page.url(),
    launch: async () => { throw Error('Expected the loaded session'); },
    onState() {}, onOpenBrowser: url => opened.push(url),
  });
  try {
    listeners.get('did-frame-navigate')!({ isMainFrame: true, url: page.url(), httpResponseCode: 200 });
    listeners.get('dom-ready')!({});
    const emitted = page.waitForEvent('console', message => message.text().startsWith('tether:open-browser:'));
    await page.locator('#folio-drawer [data-folio-id="more"]').click();
    await page.locator('#folio-drawer [data-app-action="settings"]').click();
    const message = await emitted;
    listeners.get('console-message')!({ message: message.text(), sourceId: message.location().url });
    assert.deepEqual(opened, [new URL('folio/settings', page.url()).href], `Reader Settings reaches the bounded host navigation callback (source: ${message.location().url})`);
    const destination = await page.context().newPage();
    await destination.goto(opened[0]!);
    await destination.getByRole('heading', { name: 'Settings', exact: true }).waitFor();
    await destination.close();
  } finally {
    dispose();
    if (original) Object.defineProperty(globalThis, 'document', original);
    else Reflect.deleteProperty(globalThis, 'document');
  }
}
