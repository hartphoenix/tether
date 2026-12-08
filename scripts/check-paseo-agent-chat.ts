import "./no-system-browser";
/** Reader → daemon → plugin hub → mounted panel navigation, without a native host. */
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium, webkit } from 'playwright';
import { createDaemon } from '../src/server/server';
import { resolveConfig } from '../src/server/config';
import { controlRequest } from '../src/server/lifecycle';
import { PaseoHostAdapter } from '../src/hosts/paseo';
import { createWebBundleResponder } from '../src/web/bundle';
import { runCli } from '../src/cli/main';
import { builtInDesign, type CustomTheme } from '../src/shared/themes';
import { Hub, type WaitBatch } from '../integrations/paseo/server/hub';
import { TetherConnection } from '../integrations/paseo/server/connection';
import { readPaseoHostId } from '../integrations/paseo/server/turn-sdk';
import { acceptBatch, lendAgentOpener, lendOpener, runOrHold, sourceKey } from '../integrations/paseo/client/state';
import { openAgentChat } from '../integrations/paseo/client/agent-chat';

const engines = { chromium, webkit };

async function checkBrowser(name: keyof typeof engines): Promise<void> {
  const directory = await mkdtemp('/tmp/tether-agent-chat-');
  const config = resolveConfig({ profile: 'test', runtimeDir: join(directory, 'runtime'), configDir: join(directory, 'config') });
  const daemon = createDaemon({ config, web: await createWebBundleResponder(), startupGraceMs: 600_000 });
  const screenshots = process.env.TETHER_PASEO_SCREENSHOTS;
  const custom: CustomTheme = { ...builtInDesign('tether')!, id: 'custom-agent-chat', name: 'Chat review plum', colors: { ...builtInDesign('tether')!.colors, primary: '#713a82', annotation: '#a84667', selected: '#dec6eb', background: '#f7f1fa' } };
  const cli = async (args: string[], agent = 'original', host = 'host', routing?: Record<string, string>) => {
    const result = await runCli(args, { config, env: { PASEO_AGENT_ID: agent, TETHER_PASEO_HOST_ID: host, ...routing },
      // In-process CLI dependency: production receives these explicit variables via its runner.
      ...(routing ? { host: new PaseoHostAdapter({ env: routing, enqueue: intent => controlRequest(config, '/control/hosts/paseo/enqueue', intent) }) } : {}),
    });
    assert.equal(result.exitCode, 0, JSON.stringify(result.response));
    return (result.response as any).data;
  };
  try {
    await daemon.ready;
    if (screenshots) await mkdir(screenshots, { recursive: true });
    const connection = { generation: name, tetherPath: '', profile: 'test' };
    const host = `host-${name}`;
    const home = join(directory, name);
    await mkdir(home); await writeFile(join(home, 'server-id'), host);
    let connectedHost: string | undefined;
    // The plugin's one connection, to this in-process service: the stream carries the queue, requests carry commands.
    const lifetime = new AbortController();
    const tether = new TetherConnection(async args => {
      assert.deepEqual(args, ['paseo', 'turn-connection']);
      return { origin: daemon.origin };
    }, lifetime.signal, { hostId: () => readPaseoHostId(home) });
    const hub = new Hub({ connection, agentChatHost: () => connectedHost, readerHost: () => readPaseoHostId(home), tether });
    let latest: WaitBatch | undefined;
    tether.on('host', batch => { latest = batch as WaitBatch; });
    hub.start();
    /** Let the stream deliver what the last step queued, then carry out the newest batch. */
    const pullOnce = async () => { await Bun.sleep(150); if (latest) await hub.absorb(latest); };
    /** A client's subscription that shows an agent chat, as a mounted chat navigator opens; open until the hub stops. */
    const showChat = () => { void hub.watch(false, true, lifetime.signal, () => {}); };
    const browser = await engines[name].launch();
    try {
      const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
      const path = join(directory, `${name}.md`), roleId = `paseo:${name}`;
      await writeFile(path, '# Agent chat\n\nA passage for review.\n');
      /** Registration and handover need the host connected; the check runs with it disconnected. */
      const connected = async (step: () => Promise<unknown>) => { const { token } = daemon.hostTurns.lease('local', host, 'chat-fixture'); try { await step(); } finally { daemon.hostTurns.release('local', host, token); } };
      await connected(() => cli(['add', path, '--name', `Builder ${name}`], name, host));
      const grant = await daemon.service.open(path), body = await daemon.service.read(grant.documentId);
      await daemon.service.appendEvent({ type: "note",  documentId: grant.documentId, actor: roleId, body: 'Open my current chat from this signature.', anchor: { exact: 'A passage for review.', prefix: '', suffix: '', projectionStart: 11, projectionEnd: 32, bodyRevision: body.bodyRevision }, expectedBodyRevision: body.bodyRevision, operationId: name });
      let page = await context.newPage();
      page.setDefaultTimeout(12000);
      const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
      const launch = async (hostName: string, hostId = host, url?: string) => {
        page.removeAllListeners('pageerror'); await page.close();
        page = await context.newPage();
        page.setDefaultTimeout(12000); page.on('pageerror', error => errors.push(error.message));
        go = page.locator('.wm-turn-agent[data-state="unavailable"] .wm-turn-button');
        chat = page.getByRole('menuitem', { name: 'Go to agent chat', exact: true });
        await page.goto(url ?? (await daemon.launchView(grant.documentId, { host: hostName, hostId, workspaceId: 'workspace' })).url);
        await page.locator('.ProseMirror').waitFor();
        // A view restores its drawer once it's interactive; open it only if it came back closed.
        await page.waitForFunction(() => !document.querySelector<HTMLElement>('#editor')?.inert);
        if (await page.locator('.wm-annotation-rail[data-open="true"]').count() === 0) await page.locator('#note').click();
      };
      let go = page.locator('.wm-turn-agent[data-state="unavailable"] .wm-turn-button');
      let chat = page.getByRole('menuitem', { name: 'Go to agent chat', exact: true });
      const openMenu = async (available: boolean) => {
        const response = page.waitForResponse(r => new URL(r.url()).pathname.endsWith('/api/agent-chat'));
        // A chat navigator is independent of a turn adapter. Unavailable Go still exposes its menu.
        await go.waitFor();
        // A press is never refused, even for an unavailable agent; its context menu stays reachable too.
        assert.equal(await go.getAttribute('aria-disabled'), 'false');
        await go.hover();
        const box = await go.boundingBox(); assert.ok(box);
        await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2, { button: 'right' });
        assert.equal(await page.getByRole('menuitem', { name: 'Go', exact: true }).isDisabled(), false);
        assert.equal((await (await response).json()).available, available);
        if (available) await chat.waitFor(); else assert.equal(await chat.count(), 0);
      };
      // Panel restoration can launch before the turn adapter has a connected host.
      await pullOnce(); await hub.open(path, 'workspace'); await pullOnce();
      const restored = hub.batch(true).intents[0]!;
      assert(restored && restored.kind !== 'agent-chat');
      await launch('paseo', host, restored.url); await hub.ack([restored.id]);
      const savedReader = page.url();
      // No navigator, then only a navigator on another Paseo host.
      await openMenu(false); await page.keyboard.press('Escape');
      await cli(['paseo', 'wait', '--timeout', '0', '--agent-chat-host', 'unrelated-host']);
      await openMenu(false); await page.keyboard.press('Escape');
      connectedHost = host;
      showChat(); await pullOnce();
      // The already-cached reader becomes navigable without clearing or renewing it.
      assert.equal(page.url(), savedReader);
      await openMenu(true); await page.keyboard.press('Escape');
      // A launch during reconnection binds the same identity and keeps ordinary reading.
      connectedHost = undefined;
      await hub.open(path, 'workspace'); await pullOnce();
      const reconnect = hub.batch(true).intents[0]!;
      assert(reconnect && reconnect.kind !== 'agent-chat');
      await launch('paseo', host, reconnect.url); await hub.ack([reconnect.id]);
      const reconnectReader = page.url();
      connectedHost = host;
      showChat(); await pullOnce();
      await openMenu(true); await page.keyboard.press('Escape');
      for (const outside of ['browser', 'cmux']) {
        await launch(outside); await openMenu(false); await page.keyboard.press('Escape');
      }
      await launch('paseo', 'unrelated-host'); await openMenu(false); await page.keyboard.press('Escape');
      await launch('paseo', ''); await openMenu(false); await page.keyboard.press('Escape');
      await launch('paseo', host, reconnectReader);
      for (const theme of ['tether', 'tether-dark', 'paseo-claude', custom.id] as const) {
        const design = theme === custom.id ? custom : builtInDesign(theme)!;
        await page.evaluate(async mutation => {
          const response = await fetch('api/preferences', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(mutation) });
          if (!response.ok) throw Error('Theme update failed');
        }, { theme, ...(theme === custom.id ? { saveTheme: custom } : {}) });
        await page.waitForFunction(colors => document.documentElement.style.getPropertyValue('--wm-color-background') === colors.background, design.colors);
        await openMenu(true);
        assert.deepEqual(await page.getByRole('menuitem').allTextContents(), ['Go', 'Go to agent chat', 'Add another agent', 'Rename agent…', 'Remove agent', 'Copy role takeover prompt']);
        assert.equal(await chat.locator('svg.lucide-message-circle-text').count(), 1);
        assert.equal(await page.getByRole('menuitem', { name: 'Go', exact: true }).isDisabled(), false);
        await page.keyboard.press('Home'); assert.equal(await page.locator(':focus').textContent(), 'Go');
        if (screenshots && name === 'chromium') await page.screenshot({ path: join(screenshots, `${theme}-agent-menu.png`) });
        await page.keyboard.press('Escape');
      }
      // The same action from a signed message queues a role, never a cached session ID.
      await page.locator('.wm-thread-summary').click();
      await page.locator(`.wm-message-author[data-author-id="${roleId}"]`).first().press('ContextMenu');
      await chat.waitFor();
      const queued = page.waitForResponse(r => r.request().method() === 'POST' && new URL(r.url()).pathname.endsWith('/api/agent-chat'));
      await chat.click(); assert.equal((await queued).status(), 200);
      // The role is handed over the way the reader does it: a copied takeover prompt that the new session joins.
      const { prompt } = await daemon.turnOperation('adapter', { action: 'agent-menu', hostId: host, input: { action: 'prompt', documentId: grant.documentId, agentId: roleId, workspaceId: 'workspace' } }) as { prompt: string };
      await connected(() => cli(['join', /handoff:[a-f0-9-]{36}/.exec(prompt)![0]], `${name}-replacement`, host));
      await pullOnce();
      const batch = hub.batch(true, true);
      assert.equal(batch.intents.length, 1);
      assert.equal(batch.intents[0]!.kind, 'agent-chat');
      acceptBatch(batch);
      const opened: unknown[] = [], acked: string[] = [];
      const ack = (intent: { id: string }) => { acked.push(intent.id); };
      const releaseBrowser = lendOpener(() => { throw Error('Chat reached a browser opener'); }, ack);
      const release = lendAgentOpener(intent => openAgentChat(intent, input => hub.agentChat(input.documentId, input.roleId), input => { opened.push(input); }, 'panel-server', () => true), ack);
      try {
        const intent = batch.intents[0]!;
        runOrHold({ ...intent, generation: name, source: sourceKey() }, ack);
        await page.waitForTimeout(100);
        assert.deepEqual(opened, [{ agentId: `${name}-replacement`, serverId: 'panel-server' }]);
        assert.deepEqual(acked, [intent.id]);
        await hub.ack([intent.id]);
      } finally { release(); releaseBrowser(); }
      // A role without a current Go session remains renameable, with chat hidden.
      await cli(['leave', path], `${name}-replacement`, host);
      await page.locator(`.wm-message-author[data-author-id="${roleId}"]`).first().press('ContextMenu');
      await page.waitForTimeout(100);
      assert.equal(await chat.count(), 0);
      assert.deepEqual(errors, []);
      console.log(`PASS ${name}: startup/reconnect session recovery, reader/session capability gates, Go/signature menus, four themes, daemon → hub → panel openAgent, execution-time takeover`);
    } finally {
      hub.stop();
      lifetime.abort();
      await browser.close();
    }
  } finally {
    try { await daemon.stop(); } finally { await rm(directory, { recursive: true, force: true }); }
  }
}

const engine = process.argv.find(arg => arg.startsWith('--engine='))?.slice(9);
if (engine === undefined) {
  // Under Bun, Playwright can stall closing the second browser launched in one process.
  for (const name of Object.keys(engines)) {
    const child = Bun.spawn([process.execPath, import.meta.path, `--engine=${name}`], { stdout: 'inherit', stderr: 'inherit' });
    assert.equal(await child.exited, 0, `Paseo agent chat check failed in ${name}`);
  }
} else {
  assert(engine === 'chromium' || engine === 'webkit', `Unknown browser engine: ${engine}`);
  await checkBrowser(engine);
}
