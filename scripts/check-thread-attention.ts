import "./no-system-browser";
/** A reader keeps its load-time seen snapshot until Go; reload starts from persisted seen. */
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium, webkit, type Route } from 'playwright';
import { createDaemon } from '../src/server/server';
import { resolveConfig, readControlToken } from '../src/server/config';
import { createWebBundleResponder } from '../src/web/bundle';
import { builtInDesign, tetherDesign } from '../src/shared/themes';
import { markdownProjection } from '../src/server/quote-anchor';
import type { DerivedThread } from '../src/core/annotation-ledger';
import { checkBatchLayout } from '../tests/browser/batch-layout';

if (!process.env.ENGINE) {
  for (const ENGINE of ['chromium', 'webkit']) {
    const child = Bun.spawn([process.execPath, import.meta.path], { env: { ...process.env, ENGINE }, stdout: 'inherit', stderr: 'inherit' });
    const code = await child.exited;
    if (code) process.exit(code);
  }
  process.exit(0);
}
const scratch = await mkdtemp('/tmp/tether-thread-attention-');
const daemon = createDaemon({ config: resolveConfig({ profile: 'test', configDir: join(scratch, 'config'), runtimeDir: join(scratch, 'runtime') }), web: await createWebBundleResponder() });
const engineName = process.env.ENGINE!;
const browser = await (engineName === 'chromium' ? chromium : webkit).launch();
const out = process.env.OUT_DIR;
try {
  await daemon.ready;
  if (out) await mkdir(out, { recursive: true });
  const path = join(scratch, 'activity.md');
  await writeFile(path, '# Card activity\n\nAlpha passage.\n\nBeta passage.\n\nGamma passage.\n');
  const grant = await daemon.service.open(path), initial = await daemon.service.read(grant.documentId);
  for (const exact of ['Alpha passage.', 'Beta passage.', 'Gamma passage.']) {
    const start = markdownProjection(initial.body).indexOf(exact);
    await daemon.service.appendEvent({ type: "note",  documentId: grant.documentId, actor: 'assistant', body: `Review ${exact}`, expectedBodyRevision: initial.bodyRevision,
      anchor: { exact, prefix: '', suffix: '', projectionStart: start, projectionEnd: start + exact.length, bodyRevision: initial.bodyRevision } });
  }
  const before = await daemon.service.read(grant.documentId);
  const [alpha, beta, gamma] = before.annotations.threads as DerivedThread[];
  await daemon.service.markSeen(grant.documentId, { bodyRevision: initial.bodyRevision, threadSequence: before.annotations.maxSequence });
  await daemon.service.appendEvent({ type: "resolve",  documentId: grant.documentId, actor: 'assistant', threadId: gamma!.id });
  const page = await browser.newPage({ viewport: { width: 1200, height: 800 } });
  page.setDefaultTimeout(15000);
  const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
  await page.goto((await daemon.launchView(grant.documentId)).url);
  await page.locator('.ProseMirror').waitFor();
  await page.locator('#note').click();
  const rail = page.locator('.wm-annotation-rail');
  const card = (id: string) => rail.locator(`.wm-thread-card[data-thread-id="${id}"]`);
  const attention = async (id: string, expected: boolean) => {
    await page.waitForFunction(({ id, expected }) => document.querySelector(`.wm-thread-card[data-thread-id="${id}"]`)?.classList.contains('is-attention') === expected, { id, expected });
  };
  await rail.getByRole('button', { name: 'Filter threads', exact: true }).click();
  await rail.locator('[data-filter="all"]').click();
  await attention(alpha!.id, false); await attention(beta!.id, false); await attention(gamma!.id, true);
  await daemon.service.appendEvent({ type: "reply",  documentId: grant.documentId, actor: 'assistant', threadId: alpha!.id, body: 'Live agent reply' });
  await attention(alpha!.id, true);
  await daemon.service.appendEvent({ type: "reply",  documentId: grant.documentId, actor: 'human', threadId: beta!.id, body: 'My own reply' });
  await card(beta!.id).getByText('My own reply', { exact: true }).first().waitFor({ state: 'attached' });
  await attention(beta!.id, false);
  const max = (await daemon.service.read(grant.documentId)).annotations.maxSequence;
  await page.waitForFunction(async seq => (await (await fetch('api/file')).json()).seenThreadSequence >= seq, max);
  await attention(alpha!.id, true); await attention(gamma!.id, true); // Heartbeats must not clear this reader's snapshot.
  await card(gamma!.id).locator('.wm-thread-summary').click();
  await page.waitForTimeout(300);
  await rail.locator('.wm-annotation-rail-scroll').evaluate(node => { node.scrollTop = 0; });
  const custom = { ...tetherDesign(false), id: 'custom-attention-sage' as const, name: 'Attention sage' };
  custom.colors.primary = '#385c40'; custom.colors.selected = '#d6e8d9'; custom.colors.background = '#f4f7ef'; custom.colors['surface-low'] = '#e9eee4';
  for (const theme of ['tether', 'tether-dark', 'paseo-midnight', custom.id] as const) {
    const design = theme === custom.id ? custom : builtInDesign(theme)!;
    await page.evaluate(async mutation => {
      const response = await fetch('api/preferences', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(mutation) });
      if (!response.ok) throw Error('Theme save failed');
    }, { theme, ...(theme === custom.id ? { saveTheme: custom } : {}) });
    await page.waitForFunction(color => document.documentElement.style.getPropertyValue('--wm-color-background') === color, design.colors.background);
    const changed = await card(alpha!.id).evaluate(node => getComputedStyle(node).boxShadow);
    assert.notEqual(changed, 'none');
    assert.equal(await card(beta!.id).evaluate(node => getComputedStyle(node).boxShadow), 'none');
    assert.notEqual(await card(gamma!.id).evaluate(node => getComputedStyle(node).boxShadow), changed, 'Selection glow must override agent activity glow');
    await page.waitForTimeout(220);
    if (out && engineName === 'chromium') await page.screenshot({ path: join(out, `${theme}-activity.png`) });
    await rail.getByRole('button', { name: 'Select threads', exact: true }).click();
    await checkBatchLayout(rail);
    await page.waitForTimeout(220);
    if (out && engineName === 'chromium') await page.screenshot({ path: join(out, `${theme}-activity-batch.png`) });
    await rail.getByRole('button', { name: 'Select threads', exact: true }).click();
  }
  const token = await readControlToken(daemon.config);
  /** An agent session that names itself, then waits briefly for Go: it gets a pull Go button. */
  const watch = async (name: string) => {
    for (const [verb, body] of [['review', { name }], ['wait', { timeout: 0.02 }]] as const) {
      const response = await fetch(`${daemon.origin}/control/${verb}`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ doc: path, agent: `codex:${name}`, ...body }) });
      assert(response.ok);
    }
  };
  await watch('reviewer');
  // The watcher's wait has ended, so its button says it isn't listening; a press is still accepted.
  await rail.getByRole('button', { name: /^reviewer/ }).click(); // the Go button, not its «+» (Add note: reviewer)
  await attention(alpha!.id, false); await attention(gamma!.id, false);
  await daemon.service.appendEvent({ type: "reply",  documentId: grant.documentId, actor: 'assistant', threadId: alpha!.id, body: 'Activity after Go' });
  await attention(alpha!.id, true);
  const afterGo = (await daemon.service.read(grant.documentId)).annotations.maxSequence;
  await page.waitForFunction(async seq => (await (await fetch('api/file')).json()).seenThreadSequence >= seq, afterGo);
  await page.reload(); await page.locator('.ProseMirror').waitFor();
  // The view restores its open drawer after the reload (spec, Stop 2, November 27); a click would close it.
  await page.waitForFunction(() => document.querySelector('.wm-annotation-rail')?.getAttribute('data-open') === 'true');
  await attention(alpha!.id, false); await attention(beta!.id, false);
  await rail.getByRole('button', { name: 'Filter threads', exact: true }).click(); await rail.locator('[data-filter="all"]').click();
  await attention(gamma!.id, false);
  // Different Go slots can complete in reverse order; an older completion must not restore glow.
  for (const name of ['first', 'second']) await watch(name);
  let capture: (route: Route) => void;
  const nextRequest = () => new Promise<Route>(resolve => { capture = resolve; });
  await page.route('**/api/turn', route => capture(route));
  const olderRequest = nextRequest();
  await rail.getByRole('button', { name: /^first: / }).click();
  const older = await olderRequest;
  await daemon.service.appendEvent({ type: "reply",  documentId: grant.documentId, actor: 'assistant', threadId: beta!.id, body: 'Activity between Go presses' });
  await attention(beta!.id, true);
  const newerRequest = nextRequest();
  await rail.getByRole('button', { name: /^second: / }).click();
  const newer = await newerRequest;
  await daemon.service.appendEvent({ type: "reply",  documentId: grant.documentId, actor: 'assistant', threadId: alpha!.id, body: 'Activity after both Go presses' });
  await attention(alpha!.id, true);
  await newer.fulfill({ json: { state: 'underway' } });
  await attention(beta!.id, false); await attention(alpha!.id, true);
  await older.fulfill({ json: { state: 'underway' } });
  // Wait for the older request's UI completion, not merely the already-cleared card.
  await rail.getByRole('button', { name: 'first: Go underway', exact: true }).waitFor();
  await attention(beta!.id, false); await attention(alpha!.id, true);
  assert.deepEqual(errors, []);
  console.log(`PASS ${engineName}: load snapshot, agent status, live reply, human reply, seen heartbeat, Go clearing, reload, reversed Go responses, four-theme states`);
} finally { await browser.close(); await daemon.stop(); await rm(scratch, { recursive: true, force: true }); }
