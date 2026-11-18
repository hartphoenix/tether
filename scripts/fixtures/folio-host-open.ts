import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Browser } from 'playwright';
import { createDaemon } from '../../src/server/server';
import { resolveConfig } from '../../src/server/config';
import { controlRecentsAdd, controlRecentsLaunch, controlRequest, statusDaemon } from '../../src/server/lifecycle';
import { startCmuxBridge, stopCmuxBridge } from '../../src/hosts/cmux-bridge';
import { MINIMUM_CMUX_VERSION, SUPPORTED_CMUX_BUILD, SUPPORTED_CMUX_COMMIT } from '../../src/hosts/cmux';
import type { WebResponder } from '../../src/web/bundle';

/** Real Folio module → daemon → bridge validation/adapter. Only native executables are faked. */
export async function checkFolioHostOpen(browser: Browser, web: WebResponder): Promise<void> {
  const directory = await mkdtemp('/tmp/tether-folio-host-open-');
  const config = resolveConfig({ profile: 'test', configDir: join(directory, 'config'), runtimeDir: join(directory, 'runtime') });
  const daemon = createDaemon({ config, web, startupGraceMs: 600_000, opener: async () => { throw Error('Host open fell back to a browser'); } });
  const ids = Array.from({ length: 6 }, (_, index) => `${index + 1}`.repeat(8) + '-1111-4111-8111-111111111111');
  const [windowId, workspaceId, surfaceId, paneId, createdId, focusedWorkspace] = ids as [string, string, string, string, string, string];
  const cmuxLog = join(directory, 'cmux.jsonl');
  const cmux = join(directory, 'cmux');
  const cmuxTarget = { host: 'cmux', version: MINIMUM_CMUX_VERSION, build: String(SUPPORTED_CMUX_BUILD), commit: SUPPORTED_CMUX_COMMIT, windowId, workspaceId, surfaceId };
  const paseoTarget = { host: 'paseo', hostId: 'paseo-host', workspaceId };
  try {
    await daemon.ready;
    const status = await statusDaemon(config);
    assert(status.running && status.accountCheck);
    const path = join(directory, 'review.md');
    await writeFile(path, '# Host open regression\n\nOpen this document from Folio.\n');
    await controlRecentsAdd(config, path);
    const grant = await daemon.service.open(path);
    const snapshot = await daemon.service.read(grant.documentId);
    await daemon.service.appendEvent({ type: "comment", documentId: grant.documentId, actor: 'reviewer', body: 'A thread to open.', anchor: { exact: 'Open this document from Folio.', prefix: '', suffix: '', projectionStart: 22, projectionEnd: 51, bodyRevision: snapshot.bodyRevision }, expectedBodyRevision: snapshot.bodyRevision, operationId: 'host-badge-thread' });
    await controlRecentsAdd(config, path);
    const identity = { window_id: windowId, workspace_id: focusedWorkspace, surface_id: surfaceId, surface_type: 'terminal' };
    const tree = { windows: [{ id: windowId, workspaces: [workspaceId, focusedWorkspace].map(id => ({ id, panes: [{ id: paneId, surfaces: [{ id: surfaceId, type: 'terminal' }] }] })) }] };
    await writeFile(cmux, `#!${process.execPath}
import { appendFileSync } from 'node:fs';
const args = process.argv.slice(2), command = args.join(' ');
appendFileSync(${JSON.stringify(cmuxLog)}, JSON.stringify({ args }) + String.fromCharCode(10));
let result = {};
if (command.includes('--version')) { console.log('cmux ${MINIMUM_CMUX_VERSION} (${SUPPORTED_CMUX_BUILD}) [${SUPPORTED_CMUX_COMMIT}]'); process.exit(); }
if (command.includes('ping')) { console.log('PONG'); process.exit(); }
if (command.includes('identify')) result = { caller: ${JSON.stringify(identity)}, focused: ${JSON.stringify(identity)} };
if (command.includes('tree')) result = ${JSON.stringify(tree)};
if (command.includes('rpc browser.open_split')) result = { window_id: '${windowId}', workspace_id: '${focusedWorkspace}', source_pane_id: '${paneId}', target_pane_id: '${paneId}', surface_id: '${createdId}', created_split: true, placement_strategy: 'split_right', show_omnibar: false };
console.log(JSON.stringify(result));
`);
    await chmod(cmux, 0o700);
    await startCmuxBridge(config, { PATH: `${directory}:/usr/bin:/bin`, CMUX_SOCKET_PATH: join(directory, 'test.sock'), CMUX_SOCKET_CAPABILITY: 'test-only', CMUX_WORKSPACE_ID: workspaceId, CMUX_SURFACE_ID: surfaceId });
    for (const target of [cmuxTarget, paseoTarget]) for (const surface of ["standalone", "drawer"]) {
      if (target.host === 'paseo') await controlRequest(config, '/control/hosts/paseo/wait', { timeoutMs: 0 });
      const page = await browser.newPage({ viewport: { width: 1100, height: 800 } });
      try {
        await page.goto(surface === "standalone" ? (await controlRecentsLaunch(config, target)).url : (await daemon.launchView((await daemon.service.open(path)).documentId, target)).url);
        if (surface === "drawer") { await page.locator(".ProseMirror").waitFor(); await page.locator("#toggle-folio").click(); }
        const row = page.locator('.file').filter({ hasText: 'Host open regression' });
        await row.waitFor();
        for (const gesture of ['click', 'keyboard', 'threads']) {
          const response = page.waitForResponse(response => response.request().method() === 'POST' && new URL(response.url()).pathname.endsWith('/api/open'));
          if (gesture === 'click') await row.click();
          else if (gesture === 'threads') await page.locator('.folio-threads').click();
          else await row.press('Enter');
          const opened = await response, body = await opened.json();
          assert.equal(opened.status(), 200, `${target.host} ${gesture}: ${JSON.stringify(body)}`);
          assert.deepEqual(opened.request().postDataJSON(), { documentId: grant.documentId, ...(gesture === 'threads' ? { openThreads: true } : {}) });
          assert.equal(body.opened, true); assert.equal(body.documentId, grant.documentId);
          await page.waitForFunction(() => document.querySelector('[data-folio-id="status"]')?.textContent === 'Opened.');
        }
      } finally { await page.close(); }
    }
    const cmuxCommands = (await readFile(cmuxLog, 'utf8')).trim().split('\n').map(line => JSON.parse(line).args as string[]);
    const splits = cmuxCommands.filter(args => args.includes('browser.open_split')).map(args => JSON.parse(args.at(-1)!));
    assert.equal(splits.length, 6);
    for (const split of splits) { assert.equal(split.workspace_id, focusedWorkspace); assert.equal(split.focus, false); assert.equal(split.show_omnibar, false); }
    assert.equal(cmuxCommands.filter(args => args.includes('focus-panel')).length, 6);
    const batch = await controlRequest<{ intents: Array<{ kind: string; origin: string; path: string; documentId: string; target: object; url: string }> }>(config, '/control/hosts/paseo/wait', { after: 0, folio: -1, timeoutMs: 0 });
    assert.equal(batch.intents.length, 6);
    for (const intent of batch.intents) {
      assert.equal(intent.kind, 'document'); assert.equal(intent.origin, 'user');
      assert.equal(intent.documentId, grant.documentId); assert.equal(intent.path, grant.path); assert.deepEqual(intent.target, paseoTarget);
      const pathname = new URL(intent.url).pathname;
      if (status.accountCheck.status === 'checked') assert.match(pathname, /^\/s\/[^/]+\/$/);
      else assert.equal(pathname, '/launch');
    }
    const threadLaunch = batch.intents.find(intent => new URL(intent.url).hash === '#tether-threads');
    assert(threadLaunch, 'Thread badge sends a drawer-opening intent to Paseo');
    const reader = await browser.newPage();
    await reader.goto(threadLaunch.url); await reader.locator('.ProseMirror').waitFor();
    await reader.locator('.wm-annotation-rail[data-open="true"]').waitFor();
    await reader.locator('#comment').click();
    await reader.evaluate(() => { location.hash = ''; });
    await reader.evaluate(() => { location.hash = 'tether-threads'; });
    await reader.locator('.wm-annotation-rail[data-open="true"]').waitFor();
    await reader.close();
    console.log(`PASS ${browser.browserType().name()}: real Folio click/keyboard opens through cmux bridge validation and Paseo queue; host placement preserved`);
  } finally {
    await stopCmuxBridge(config).catch(() => {});
    await daemon.stop(); await rm(directory, { recursive: true, force: true });
  }
}
