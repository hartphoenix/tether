import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { builtInDesign, contrastRatio } from "../src/shared/themes";
import { themePresets } from "../src/shared/theme-presets";
import { chromium, webkit } from "playwright";
import assert from "node:assert/strict";
import { PrivateStore } from "../src/storage/private-store";
import { ChatStore } from "../src/chat/store";
import { captureTurnAnnotations } from "../src/server/turn-annotations";
import { formatDrafts, parseChatRequest } from "../integrations/paseo/chat/model";
// Isolate browser runtimes, as in the other daemon-backed geometry checks.
const engineName = process.argv.find(arg => arg.startsWith('--engine='))?.slice(9);
if (!engineName) {
  for (const engine of ['chromium', 'webkit']) {
    const child = Bun.spawn([process.execPath, import.meta.path, `--engine=${engine}`], { stdout: 'inherit', stderr: 'inherit' });
    assert.equal(await child.exited, 0, `${engine}: Paseo chat checks failed`);
  }
  process.exit(0);
}
assert(['chromium', 'webkit'].includes(engineName));
const a = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", b = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const build = await Bun.build({ entrypoints: ["integrations/paseo/chat/client.ts"], target: "browser" });
if (!build.success) throw new Error(build.logs.join("\n"));
const pillBuild = await Bun.build({ entrypoints: ["integrations/paseo/chat/pill-style.ts"], target: "browser" });
if (!pillBuild.success) throw Error(pillBuild.logs.join("\n"));
const pillSource = await pillBuild.outputs[0].text();
const windowBuild = await Bun.build({ entrypoints: ['src/web/comment-window.ts'], target: 'browser' });
assert(windowBuild.success);
const windowSource = await windowBuild.outputs[0].text();
const screenshots = process.env.TETHER_PASEO_SCREENSHOTS;
if (screenshots) await mkdir(screenshots, { recursive: true });
const source = await build.outputs[0].text(), owner = new PrivateStore(), store = new ChatStore(owner.db);
const browser = await (engineName === 'webkit' ? webkit : chromium).launch({ headless: true });
const saved = (agent = a) => store.read(JSON.stringify(["host", agent]));
try {
  const page = await browser.newPage({ viewport: { width: 1100, height: 800 } });
  page.setDefaultTimeout(10000);
  const applyTheme = async (theme: 'tether' | 'tether-dark' | 'paseo-claude' | 'custom') => {
    const colors = theme === 'custom' ? { ...themePresets.tether.colors, background: '#f7f1fa', primary: '#713a82', annotation: '#a84667' } : builtInDesign(theme)!.colors;
    const ink = contrastRatio(colors.primary, '#18212b') >= contrastRatio(colors.primary, '#ffffff') ? '#18212b' : '#ffffff';
    await page.evaluate(({ colors, dark, ink }) => {
      const root = document.documentElement;
      root.style.colorScheme = dark ? 'dark' : 'light';
      for (const [key, value] of Object.entries({ surface0: colors.background, surface1: colors.surface, surface2: colors['surface-low'], foreground: colors['on-background'], 'foreground-muted': colors['on-surface-variant'], border: colors.outline, destructive: colors.error, accent: colors.primary, 'accent-foreground': ink })) root.style.setProperty(`--colors-${key}`, value);
    }, { colors, dark: theme === 'tether-dark' || theme === 'paseo-claude', ink });
    await page.waitForTimeout(600); // Adapter's theme refresh interval.
  };
  const errors: string[] = []; page.on("pageerror", e => errors.push(e.message));
  await page.route("http://localhost/chat", route => route.fulfill({ contentType: "text/html", body: "<!doctype html><body></body>" }));
  await page.goto("http://localhost/chat");
  let failSave = false, failRemove = false;
  let failSaveFeedback: string | undefined;
  await page.exposeFunction("chatRpc", async (raw: unknown) => {
    const request = parseChatRequest(raw);
    if (request.operation.kind === "save") { await new Promise(r => setTimeout(r, 80)); if (failSave || request.operation.draft.feedback === failSaveFeedback) throw Error("fixture disk failure"); }
    if (request.operation.kind === "remove" && failRemove) throw Error("fixture delete failure");
    return store.operate(request);
  });
  await page.exposeFunction("receiptRpc", async ({ host, agent }: { host: string; agent: string }) => {
    const state = store.read(JSON.stringify([host, agent])), pending = state.submission;
    const accepted = pending?.messageId && await page.evaluate(id => (window as any).receipts.has(id), pending.messageId);
    return { accepted: !!accepted, state: accepted ? store.operate({ host, agent, operation: { kind: "accepted", id: pending!.id, messageId: pending!.messageId } }) : state };
  });
  await page.setContent(`<style>:root { --colors-foreground:#eee; --colors-foreground-muted:#ccc; --colors-surface0:#171717; --colors-surface1:#242424; --colors-surface2:#333; --colors-border:#666; --colors-border-accent:#aaa; --colors-accent:#e7a641; --colors-accent-foreground:#111; } body {background:var(--colors-surface0);color:var(--colors-foreground);display:flex;gap:30px;padding:30px;font:16px system-ui} .fixture-pill {height:28px;padding:0 10px;background:#444;border:2px solid #666;border-radius:6px;display:inline-flex;cursor:pointer} .fixture-pill span {font-size:14px;color:#999} section.pane {width:450px} .scroll {height:250px;overflow:auto;border:1px solid #777} .content {min-height:650px;padding:20px} p {margin-top:20px} textarea[data-composer-input] {height:70px;width:340px} .tool {width:250px;overflow:auto} pre {width:1400px}</style>
  ${["a", "b"].map(key => `<section class="pane" id="${key}"><div class="scroll" data-testid="agent-chat-scroll"><div class="content"><div data-message-id="row-${key}" data-testid="assistant-message"><p>First passage in chat ${key} with useful text.</p><p>Second passage in chat ${key}.</p><div class="tool"><pre data-pmono>Long tool line with a unique anchor and more content ${"abcdef ".repeat(50)}</pre></div></div></div></div><div data-testid="message-input-root"><textarea data-composer-input></textarea><button aria-label="Send">Send</button></div></section>`).join("")}<section id="new"><div data-testid="message-input-root"><textarea data-composer-input></textarea></div></section>`);
  await page.evaluate(async ({ source, pillSource, windowSource, a, b }) => {
    const pill = await import(URL.createObjectURL(new Blob([pillSource], { type: "text/javascript" })));
    const w = window as any; w.paseoDesktop = {}; w.sent = []; w.queues = new Map(); w.props = {}; w.receipts = new Set(); w.lose = false; w.newSends = 0;
    w.native = { async sendAgentMessage(agent: string, text: string, options: any = { messageId: crypto.randomUUID() }) { w.sent.push({ agent, text, options }); w.receipts.add(options.messageId); if (w.lose) { w.lose = false; throw Error("fixture lost acceptance"); } }, async fetchAgentTimeline() { return { entries: [], hasOlder: false, startCursor: null }; }, async deleteAgent() {} };
    w.createCommentWindow = (await import(URL.createObjectURL(new Blob([windowSource], { type: 'text/javascript' })))).createCommentWindow;
    w.original = w.native.sendAgentMessage;
    for (const [key, agent] of [["a", a], ["b", b], ["new", "tab_draft"]]) {
      const input = document.querySelector<HTMLTextAreaElement>(`#${key} textarea`)!;
      const q = { read: (id: string) => w.queues.get(id) ?? [], write: (update: any) => { w.queues = update(w.queues); } };
      const p = { voiceServerId: "host", voiceAgentId: agent, client: w.native, attachments: [{ kind: "file", attachment: { type: "uploaded_file", id: "fixture-file", path: "/fixture" } }], onSubmit() {}, defaultSendBehavior: "steer", isAgentRunning: false };
      w.props[key] = p; w.props[key].q = q;
      Reflect.set(input, "__reactFiber$fixture", { memoizedProps: p, memoizedState: { memoizedState: [q, []] } });
      const send = async () => {
        if (key === "new") { w.newSends++; input.value = ""; return; }
        const text = input.value.trim(); if (!text) return; input.value = "";
        if (p.isAgentRunning && p.defaultSendBehavior === "queue") { q.write((before: Map<string, any[]>) => new Map(before).set(agent, [...(before.get(agent) ?? []), { id: crypto.randomUUID(), text, attachments: p.attachments }])); return; }
        try { await w.native.sendAgentMessage(agent, text, { messageId: crypto.randomUUID(), activeTurnBehavior: p.defaultSendBehavior, images: [{ data: "fixture-png", mimeType: "image/png" }], attachments: p.attachments.map((x: any) => x.attachment) }); }
        catch (error) { w.lastError = String(error); input.value = text; }
      };
      input.addEventListener("keydown", e => { if (e.key === "Enter" && !e.shiftKey && !e.defaultPrevented) { e.preventDefault(); void send(); } });
      const button = document.querySelector<HTMLButtonElement>(`#${key} button`);
      if (button) { button.onclick = () => { void send(); }; Reflect.set(button, "__reactFiber$fixture", { memoizedProps: { onDefaultSendAction() {}, submitAccessibilityLabel: "Send", shouldShow: true } }); }
    }
    w.drain = async (agent: string) => {
      const item = w.queues.get(agent)?.[0]; if (!item) return;
      w.queues.set(agent, w.queues.get(agent).slice(1));
      try { await w.native.sendAgentMessage(agent, item.text, { messageId: crypto.randomUUID(), activeTurnBehavior: "steer", images: [], attachments: item.attachments.map((x: any) => x.attachment) }); }
      catch (e) { w.queues.set(agent, [item, ...(w.queues.get(agent) ?? [])]); throw e; }
    };
    const module = await import(URL.createObjectURL(new Blob([source], { type: "text/javascript" })));
    w.start = () => module.startChatAnnotations({ rpc: (contract: any, input: any) => contract.name === "tether.chat-reconcile" ? w.receiptRpc(input) : w.chatRpc(input) }, () => "fixture-generation", (() => {
      const hosts = new Map();
      return {
        update(key: string, input: HTMLTextAreaElement, panel: HTMLElement, label: string, visible: boolean) {
          let host = hosts.get(key);
          if (!host) { host = document.createElement('details'); host.dataset.tetherChat = 'collection-host'; const padded = document.createElement('div'); padded.style.padding = '12px'; padded.append(panel); const summary = document.createElement('summary'); summary.setAttribute('role', 'button'); summary.className = 'fixture-pill'; summary.innerHTML = '<div><div></div></div><span></span>'; summary.addEventListener('pointerover', () => { summary.dataset.tooltipShown = 'true'; }); host.append(summary, padded); host.releasePill = pill.styleComposerPillIcon(summary.querySelector('div div'));  input.closest('[data-testid="message-input-root"]')!.before(host); hosts.set(key, host); }
          host.querySelector('summary span').textContent = String(parseInt(label, 10) || 0); host.hidden = !visible;
        },
        remove(key: string) { hosts.get(key)?.releasePill(); hosts.get(key)?.remove(); hosts.delete(key); },
        dispose() { for (const host of hosts.values()) { host.releasePill(); host.remove(); } hosts.clear(); },
      };
    })());
    w.stop = w.start();
  }, { source, pillSource, windowSource, a, b });
  const input = page.locator('#a textarea[data-composer-input]');
  await page.waitForFunction(() => document.querySelector('#a summary')?.textContent === "0");
  await page.locator('#new textarea').fill("create"); await page.locator('#new textarea').press("Enter");
  assert.equal(await page.evaluate(() => (window as any).newSends), 1); assert.equal(await page.locator('#new [data-tether-chat]').count(), 0);
  await input.fill("ordinary"); await input.press("Enter"); await page.waitForFunction(() => (window as any).sent.length === 1);
  const select = async (key: string, index = 0) => {
    await page.evaluate(({ key, index }) => {
      const text = document.querySelectorAll(`#${key} [data-message-id] p`)[index].firstChild!;
      const range = document.createRange(); range.selectNodeContents(text); const selection = window.getSelection()!; selection.removeAllRanges(); selection.addRange(range);
      document.dispatchEvent(new Event("selectionchange"));
    }, { key, index });
    await page.getByRole("button", { name: "Comment", exact: true }).waitFor();
  };
  const card = page.locator('[data-tether-chat="card"]');
  for (const theme of ['tether', 'tether-dark', 'paseo-claude', 'custom'] as const) {
    await applyTheme(theme);
    await select('a'); await page.getByRole('button', { name: 'Comment', exact: true }).click();
    assert.equal(await card.getByRole('button', { name: 'Delete', exact: true }).count(), 0);
    await card.locator('textarea').fill('Staged feedback');
    if (screenshots && engineName === 'chromium') await page.screenshot({ path: join(screenshots, `${theme}-new-comment.png`) });
    await card.getByRole('button', { name: 'Comment', exact: true }).click();
    await card.waitFor({ state: 'detached' });
    await page.locator('#a [data-tether-chat="badge"]').click();
    await card.getByRole('button', { name: 'Delete', exact: true }).waitFor();
    await card.locator('textarea').fill('Edited staged feedback');
    await card.getByRole('button', { name: 'Save', exact: true }).click();
    await card.waitFor({ state: 'detached' });
    assert.equal(saved().drafts[0].feedback, 'Edited staged feedback');
    await page.locator('#a [data-tether-chat="badge"]').click();
    if (screenshots && engineName === 'chromium') await page.screenshot({ path: join(screenshots, `${theme}-edit-comment.png`) });
    if (theme === 'tether') {
      failRemove = true;
      await card.getByRole('button', { name: 'Delete', exact: true }).click();
      await card.getByRole('status').filter({ hasText: 'fixture delete failure' }).waitFor();
      assert.equal(saved().drafts.length, 1);
      assert.equal(await card.locator('textarea').inputValue(), 'Edited staged feedback');
      failRemove = false;
    }
    await card.getByRole('button', { name: 'Delete', exact: true }).click();
    await card.waitFor({ state: 'detached' });
    assert.equal(saved().drafts.length, 0);
    assert.equal(await page.locator('#a [data-tether-chat="badge"]').count(), 0);
    assert.equal(await page.locator('#a summary').isVisible(), false);
  }
  // First-save edits drain before closing. A failed drain retains newer text and
  // still enters the persisted lifecycle, including remote capture and acceptance.
  for (const outcome of ['drain', 'recover', 'accept']) {
    failSaveFeedback = outcome === 'drain' ? undefined : 'typed during save';
    await select('a'); await page.getByRole('button', { name: 'Comment', exact: true }).click();
    await card.evaluate(node => {
      const field = node.querySelector('textarea')!;
      field.value = 'first save';
      node.querySelector<HTMLButtonElement>('button[type="submit"]')!.click();
      field.value = 'typed during save';
    });
    if (outcome !== 'drain') {
      await card.getByRole('status').filter({ hasText: 'fixture disk failure' }).waitFor();
      assert.equal(saved().drafts[0].feedback, 'first save');
      assert.equal(await card.locator('textarea').inputValue(), 'typed during save');
      failSaveFeedback = undefined;
      const pending = store.operate({ host: 'host', agent: a, operation: { kind: 'capture', id: `first-save-${outcome}`, prose: '', attachments: [] } }).submission!;
      await page.waitForFunction(() => document.querySelector<HTMLTextAreaElement>('[data-tether-chat="card"] textarea')?.readOnly);
      assert(await card.getByRole('button', { name: 'Comment', exact: true }).isDisabled());
      if (outcome === 'accept') {
        store.operate({ host: 'host', agent: a, operation: { kind: 'dispatch', id: pending.id, messageId: 'first-save-message', text: pending.text, options: { messageId: 'first-save-message' } } });
        store.operate({ host: 'host', agent: a, operation: { kind: 'accepted', id: pending.id, messageId: 'first-save-message' } });
      } else {
        store.operate({ host: 'host', agent: a, operation: { kind: 'cancelPrepared', id: pending.id } });
        await page.waitForFunction(() => document.querySelector<HTMLTextAreaElement>('[data-tether-chat="card"] textarea')?.readOnly === false);
        assert.equal(await card.locator('textarea').inputValue(), 'typed during save');
        await card.getByRole('button', { name: 'Comment', exact: true }).click();
      }
    }
    await card.waitFor({ state: 'detached' });
    if (outcome !== 'accept') {
      assert.equal(saved().drafts[0].feedback, 'typed during save');
      await page.locator('#a [data-tether-chat="badge"]').click();
      await card.getByRole('button', { name: 'Delete', exact: true }).click();
      await card.waitFor({ state: 'detached' });
    }
    assert.equal(saved().drafts.length, 0);
    assert.equal(await page.locator('#a [data-tether-chat="badge"]').count(), 0);
    assert.equal(await page.locator('#a summary').isVisible(), false);
  }
  // Capture in another view locks an already-open editor; accepted drafts cannot linger or be recreated.
  await select('a'); await page.getByRole('button', { name: 'Comment', exact: true }).click();
  await card.getByRole('button', { name: 'Comment', exact: true }).click(); await card.waitFor({ state: 'detached' });
  await page.locator('#a [data-tether-chat="badge"]').click();
  let locked = store.operate({ host: 'host', agent: a, operation: { kind: 'capture', id: 'lock-test', prose: '', attachments: [] } }).submission!;
  await page.waitForFunction(() => document.querySelector<HTMLTextAreaElement>('[data-tether-chat="card"] textarea')?.readOnly);
  assert.equal(await card.getByRole('button', { name: 'Delete', exact: true }).count(), 0);
  assert(await card.getByRole('button', { name: 'Save', exact: true }).isDisabled());
  store.operate({ host: 'host', agent: a, operation: { kind: 'cancelPrepared', id: locked.id } });
  await card.getByRole('button', { name: 'Delete', exact: true }).waitFor();
  assert.equal(await card.locator('textarea').evaluate(field => (field as HTMLTextAreaElement).readOnly), false);
  assert.equal(await card.getByRole('status').isVisible(), false);
  locked = store.operate({ host: 'host', agent: a, operation: { kind: 'capture', id: 'lock-test-again', prose: '', attachments: [] } }).submission!;
  store.operate({ host: 'host', agent: a, operation: { kind: 'dispatch', id: locked.id, messageId: 'locked-message', text: locked.text, options: { messageId: 'locked-message' } } });
  store.operate({ host: 'host', agent: a, operation: { kind: 'accepted', id: locked.id, messageId: 'locked-message' } });
  await card.waitFor({ state: 'detached' });
  assert.equal(await page.locator('#a [data-tether-chat="badge"]').count(), 0);
  await applyTheme('tether');
  await select("a");
  assert.equal(await page.locator('[data-tether-chat="menu"] button').count(), 2);
  await page.getByRole("button", { name: "Comment", exact: true }).click();
  await page.locator('[data-tether-chat="card"] textarea').fill('cancel this draft');
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  assert.equal(saved().drafts.length, 0);
  await select('a'); await page.getByRole('button', { name: 'Comment', exact: true }).click();
  assert.equal(await page.locator('[data-tether-chat="card"] header,[data-tether-chat="card"] blockquote').count(), 0);
  assert.equal(await page.locator('[data-tether-chat="card"] textarea').getAttribute('placeholder'), 'Comment...');
  // Compare against the exact component used by the reader.
  await page.evaluate(() => {
    const w = window as any; w.previousThemeStyle = document.documentElement.getAttribute('style');
    const reference = w.createCommentWindow({ onSave() {}, onClose() {} }).node;
    reference.id = 'shared-comment-reference'; reference.style.cssText = 'position:fixed;left:-1000px';
    document.body.append(reference);
  });
  for (const theme of ['tether', 'tether-dark', 'paseo-claude', 'custom'] as const) {
    await applyTheme(theme);
    const pair = await page.evaluate(() => {
      const properties = ['backgroundColor', 'color', 'borderTopColor', 'borderTopWidth', 'borderRadius', 'boxShadow', 'fontSize', 'fontFamily', 'padding', 'height', 'outlineStyle'];
      return ['[data-tether-chat="card"]', '#shared-comment-reference'].map(selector => {
        const root = document.querySelector(selector)!;
        return [root, root.querySelector('textarea')!, ...root.querySelectorAll('button')].map(node => {
          const css = getComputedStyle(node); return Object.fromEntries(properties.map(key => [key, (css as any)[key]]));
        });
      });
    });
    assert.deepEqual(pair[0], pair[1], `${theme}: chat differs from the shared comment window`);
    if (screenshots) await page.screenshot({ path: join(screenshots, `${theme}-chat-comment-window.png`) });
  }
  await page.evaluate(() => {
    document.querySelector('#shared-comment-reference')!.remove();
    const w = window as any;
    if (w.previousThemeStyle === null) document.documentElement.removeAttribute('style'); else document.documentElement.setAttribute('style', w.previousThemeStyle);
  });
  await page.getByRole("textbox", { name: "Comment", exact: true }).fill("first feedback");
  // Pointer dismissal and Enter race must include the completed save.
  await page.mouse.click(1040, 740); await input.fill("with annotation"); await input.press("Enter");
  await page.waitForFunction(() => (window as any).sent.length === 2);
  assert.equal(saved().drafts.length, 0);
  const sent = await page.evaluate(() => (window as any).sent[1]); assert.match(sent.text, /first feedback/); assert.equal(sent.options.images[0].data, "fixture-png");
  assert.equal(await page.locator('[data-tether-chat="card"]').count(), 0);
  // Empty feedback and no additional prose, while another chat retains its batch.
  await select("b"); await page.getByRole("button", { name: "Comment", exact: true }).click(); await page.getByRole("button", { name: "Comment", exact: true }).click();
  await page.waitForFunction(() => document.querySelector('#b summary')?.textContent === "1");
  await select("a", 1); await page.getByRole("button", { name: "Comment", exact: true }).click(); await page.getByRole("button", { name: "Comment", exact: true }).click();
  await page.waitForFunction(() => document.querySelector('#a summary')?.textContent === "1");
  // A host render can replace its classes without remounting the registered icon.
  await page.locator('#a summary').evaluate(pill => { pill.setAttribute('class', 'fixture-pill'); });
  await page.waitForFunction(() => document.querySelector('#a summary')?.classList.contains('tether-pill--host'));
  // Native-like pill markup uses the production ownership hook, with no host selectors added.
  for (const theme of ['tether', 'tether-dark', 'paseo-claude', 'custom'] as const) {
    await applyTheme(theme);
    const skin = await page.locator('#a summary').evaluate(pill => {
      const parent = getComputedStyle(pill), label = getComputedStyle(pill.querySelector('span')!);
      const badge = getComputedStyle(document.querySelector('#a [data-tether-chat="badge"]')!);
      return { font: parent.font, labelFont: label.font, color: parent.color, labelColor: label.color, size: parent.fontSize, radius: parent.borderRadius, badgeSize: badge.fontSize, badgeRadius: badge.borderRadius };
    });
    await page.locator('#a summary').hover();
    assert.equal(await page.locator('#a summary').getAttribute('data-tooltip-shown'), null, 'Annotations pill suppresses the host hover tooltip');
    assert.equal(await page.locator('#a summary svg').count(), 1);
    assert.equal(await page.locator('#a summary').getAttribute('aria-label'), '1 staged annotations');
    assert.equal(await page.locator('#a summary .tether-annotations-count').evaluate(el => getComputedStyle(el).backgroundColor), await page.locator('#a [data-tether-chat="badge"]').first().evaluate(el => getComputedStyle(el).backgroundColor), 'Count uses active annotation color');
    assert.equal(skin.size, '11px'); assert.equal(skin.radius, '999px');
    assert.equal(skin.badgeSize, '9px'); assert.equal(skin.badgeRadius, '999px');
    if (screenshots) await page.screenshot({ path: join(screenshots, `${theme}-chat-pill-badges.png`) });
  }
  await input.press("Enter"); await page.waitForFunction(() => (window as any).sent.length === 3);
  assert.equal(saved(b).drafts.length, 1); assert.equal(saved().drafts.length, 0);
  // Save failure stays open; a deliberate second dismissal retries the original card.
  failSave = true; await select("a"); await page.getByRole("button", { name: "Comment", exact: true }).click();
  await page.getByRole("textbox", { name: "Comment", exact: true }).fill("preserve me"); await page.mouse.click(1040, 740);
  await page.locator('[data-tether-chat="card"] [role="status"]').filter({ hasText: "fixture disk failure" }).waitFor();
  assert.equal(await page.getByRole("textbox", { name: "Comment", exact: true }).inputValue(), "preserve me");
  failSave = false; await page.getByRole("button", { name: "Comment", exact: true }).click();
  await page.waitForFunction(() => !document.querySelector('[data-tether-chat="card"]'));
  // Source-relative badge moves exactly with the text; card remains stationary.
  await page.locator('#a [data-tether-chat="badge"]').click();
  await page.locator('[data-tether-chat="card"] textarea').fill('cancel these edits');
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  assert.equal(saved().drafts[0].feedback, 'preserve me');
  await page.locator('#a [data-tether-chat="badge"]').click();
  assert.equal(await page.locator('[data-tether-chat="card"] textarea').inputValue(), 'preserve me');
  const before = await page.locator('[data-tether-chat="card"]').boundingBox();
  const drift = await page.evaluate(() => {
    const scroll = document.querySelector<HTMLElement>('#a .scroll')!, badge = document.querySelector<HTMLElement>('#a [data-tether-chat="badge"]')!, text = document.querySelector('#a p')!;
    const start = badge.getBoundingClientRect().top - text.getBoundingClientRect().top;
    scroll.scrollTop = 37;
    return badge.getBoundingClientRect().top - text.getBoundingClientRect().top - start;
  });
  assert.equal(drift, 0); assert.equal((await page.locator('[data-tether-chat="card"]').boundingBox())!.y, before!.y);
  // Drag deliberately, preserve the preferred position, and clamp on resize.
  const header = await page.locator('[data-tether-chat="card"]').boundingBox();
  await page.mouse.move(header!.x + 4, header!.y + 4); await page.mouse.down(); await page.mouse.move(850, 650); await page.mouse.up();
  const dragged = await page.locator('[data-tether-chat="card"]').boundingBox(); assert.ok(dragged!.x > before!.x);
  await page.setViewportSize({ width: 800, height: 550 });
  await page.waitForFunction(() => { const r = document.querySelector('[data-tether-chat="card"]')!.getBoundingClientRect(); return r.right <= innerWidth - 8 && r.bottom <= innerHeight - 8; });
  const resized = await page.locator('[data-tether-chat="card"]').boundingBox(); assert.ok(resized!.x + resized!.width <= 792); assert.ok(resized!.y + resized!.height <= 542);
  await page.setViewportSize({ width: 1100, height: 800 });
  await page.evaluate(() => { const s = document.documentElement.style; s.setProperty("--colors-surface1", "#f1e5cf"); s.setProperty("--colors-surface0", "#fffaf0"); s.setProperty("--colors-foreground", "#30271a"); });
  assert.equal(await page.locator('[data-tether-chat="card"]').evaluate(e => getComputedStyle(e).backgroundColor), "rgb(241, 229, 207)");
  await page.screenshot({ path: "/tmp/tether-v1-card.png" });
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await page.evaluate(() => { document.querySelector('#a .scroll')!.scrollTop = 0; (window as any).props.a.isAgentRunning = true; (window as any).props.a.defaultSendBehavior = "queue"; });
  await input.fill("queued prose"); await input.press("Enter"); await page.waitForFunction(a => (window as any).queues.get(a)?.length === 1, a);
  const batch = saved().submission!; assert.equal(batch.state, "prepared"); assert.equal(await page.evaluate(a => (window as any).queues.get(a)[0].id, a), batch.id);
  // Plugin reload and loss of native in-memory queue retain the saved batch identity.
  await page.evaluate(() => { const w = window as any; w.stop(); w.queues = new Map(); w.stop = w.start(); });
  await page.locator('#a summary').click(); await page.getByRole("button", { name: "Restore queued batch", exact: true }).click();
  await page.waitForFunction(a => (window as any).queues.get(a)?.length === 1, a);
  await page.evaluate(a => (window as any).drain(a), a);
  assert.equal(saved().submission, null); assert.equal(saved().drafts.length, 0);
  const queuedSent = await page.evaluate(() => (window as any).sent.at(-1)); assert.equal(queuedSent.text, batch.text); assert.equal(queuedSent.options.attachments.length, 1); assert.ok(!JSON.stringify(queuedSent).includes("tether-annotation-batch"));
  // Lost acceptance, reload, completed receipt and exact restored-composer cleanup.
  await page.evaluate(() => { const w = window as any; w.props.a.isAgentRunning = false; w.props.a.defaultSendBehavior = "steer"; w.lose = true; });
  await select("a"); await page.getByRole("button", { name: "Comment", exact: true }).click(); await page.mouse.click(1040, 740); await input.press("Enter");
  await page.waitForFunction(() => (window as any).lastError?.includes("lost acceptance"));
  const uncertain = saved().submission!; assert.equal(uncertain.state, "dispatching");
  await page.evaluate(() => { const w = window as any; w.stop(); w.stop = w.start(); });
  await page.locator('#a summary').click(); await page.getByRole("button", { name: "Check acceptance", exact: true }).click();
  await page.waitForFunction(() => document.querySelector('#a [aria-live]')?.textContent?.includes("Acceptance confirmed"));
  assert.equal(await input.inputValue(), ""); assert.equal(saved().drafts.length, 0);
  // Reconciliation must preserve text typed after the failed send.
  await page.evaluate(() => { (window as any).lose = true; (window as any).lastError = null; });
  await select("a", 1); await page.getByRole("button", { name: "Comment", exact: true }).click(); await page.mouse.click(1040, 740); await input.press("Enter");
  await page.waitForFunction(() => (window as any).lastError?.includes("lost acceptance"));
  await input.fill("newer unsent message");
  await page.getByRole("button", { name: "Check acceptance", exact: true }).click();
  await page.waitForFunction(() => document.querySelector('#a [aria-live]')?.textContent?.includes("Acceptance confirmed"));
  assert.equal(await input.inputValue(), "newer unsent message");
  // Missing/virtualized anchors retain drafts without falsely painting another row.
  await page.evaluate(() => { document.querySelector('#b [data-message-id]')!.remove(); });
  await page.waitForFunction(() => !document.querySelector('#b [data-tether-chat="badge"]'));
  assert.equal(saved(b).drafts.length, 1);
  await page.evaluate(b => (window as any).native.sendAgentMessage(b, "ordinary API message"), b);
  assert.equal(saved(b).drafts.length, 1);
  // Permanent deletion clears B, ordinary reads/reloads did not.
  await page.evaluate(b => (window as any).native.deleteAgent(b), b); assert.equal(saved(b).drafts.length, 0);
  // Wrapped inline text after inline code must place every badge at its quote.
  await page.evaluate(() => {
    const row = document.querySelector('#a [data-message-id]')!;
    row.innerHTML = '<p style="width:280px;font-size:22px">For the third selection, I can identify the selected text and its source as <code>user</code><span id="wrapped">, but I cannot tell from the selection alone whether it was ordinary prose or something else. The feedback field supplies that context.</span></p>';
    document.querySelector('#a .scroll')!.scrollTop = 0;
  });
  for (const word of ['selection', 'ordinary', 'context']) {
    await page.evaluate(async word => {
      const node = document.querySelector('#wrapped')!.firstChild!;
      const start = node.textContent!.indexOf(word), range = document.createRange();
      range.setStart(node, start); range.setEnd(node, start + word.length);
      const selection = getSelection()!; selection.removeAllRanges(); selection.addRange(range);
      document.querySelector('#a .scroll')!.scrollTop += range.getBoundingClientRect().top - document.querySelector('#a .scroll')!.getBoundingClientRect().top - 70;
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      document.dispatchEvent(new Event('selectionchange'));
    }, word);
    await page.getByRole('button', { name: 'Comment', exact: true }).click();
    await page.getByRole('button', { name: 'Comment', exact: true }).click();
    await page.waitForFunction(() => !document.querySelector('[data-tether-chat="card"]'));
    const delta = await page.evaluate(word => {
      const node = document.querySelector('#wrapped')!.firstChild!, range = document.createRange(), start = node.textContent!.indexOf(word);
      range.setStart(node, start); range.setEnd(node, start + word.length);
      const quote = range.getBoundingClientRect(), badge = [...document.querySelectorAll('#a [data-tether-chat="badge"]')].at(-1)!.getBoundingClientRect();
      return { x: badge.left - quote.left, y: badge.top - quote.top };
    }, word);
    assert.ok(Math.abs(delta.x) < 1 && Math.abs(delta.y + 9) < 1, `${word} badge misplaced: ${JSON.stringify(delta)}`);
  }
  await page.locator('#a [data-tether-chat="collection-host"]').evaluate(e => (e as HTMLDetailsElement).open = true);
  await page.getByRole('button', { name: 'Delete annotation 2', exact: true }).click();
  await page.waitForFunction(() => document.querySelectorAll('#a [data-tether-chat="badge"]').length === 2);
  assert.deepEqual(saved().drafts.map(d => d.quote), ['selection', 'context']);
  await page.getByRole('button', { name: 'Remove all annotations', exact: true }).click();
  await page.waitForFunction(() => !document.querySelector('#a [data-tether-chat="badge"]'));
  assert.equal(saved().drafts.length, 0);
  // A submitted quote remains selectable, anchorable and sendable as a new annotation.
  await page.evaluate(text => {
    const row = document.querySelector('#a [data-message-id]')!;
    row.setAttribute('data-testid', 'user-message'); row.replaceChildren();
    const source = document.createElement('span'); source.dataset.messageText = 'true'; source.textContent = text; row.append(source);
    document.querySelector('#a .scroll')!.scrollTop = 0;
  }, formatDrafts([{ id: 'delivered', from: 'assistant', quote: 'A delivered passage.', feedback: 'First response.' }]));
  await page.locator('#a [data-tether-submitted]').waitFor();
  await page.evaluate(() => {
    const node = document.querySelector('#a [data-tether-submitted] blockquote p')!.firstChild!;
    const range = document.createRange(); range.selectNodeContents(node);
    const selection = getSelection()!; selection.removeAllRanges(); selection.addRange(range);
    document.dispatchEvent(new Event('selectionchange'));
  });
  await page.locator('[data-tether-chat="menu"]').getByRole('button', { name: 'Comment', exact: true }).click();
  await page.locator('[data-tether-chat="card"] textarea').fill('Commenting on the submitted quote.');
  await page.locator('[data-tether-chat="card"]').getByRole('button', { name: 'Comment', exact: true }).click();
  await page.waitForFunction(() => !document.querySelector('[data-tether-chat="card"]'));
  assert.equal(saved().drafts[0].quote, 'A delivered passage.');
  assert.equal(saved().drafts[0].from, 'user');
  assert.equal(saved().drafts[0].anchor?.text, 'A delivered passage.');
  assert.equal(await page.locator('#a [data-tether-chat="badge"]').count(), 1);
  await input.fill(''); await input.press('Enter');
  await page.waitForFunction(() => !document.querySelector('#a [data-tether-chat="badge"]'));
  assert.equal(saved().drafts.length, 0);
  assert.ok((await page.evaluate(() => (window as any).sent.at(-1).text)).includes('Commenting on the submitted quote.'));
  // A Go press accepts outside the native composer; its open collection must
  // refresh without a chat reload, another send, or a manual reconciliation.
  store.operate({ host: "host", agent: a, operation: { kind: "save", draft: { id: "external-go", quote: "Go quote", feedback: "Go feedback" } } });
  await page.waitForFunction(() => document.querySelector('#a summary')?.textContent === "1");
  const external = captureTurnAnnotations(store, { host: "host", agent: a }, "external-signal", '<tether-turn path="/tmp/doc.md" />');
  external.dispatch("external-signal", { messageId: "external-signal", activeTurnBehavior: "steer" }); external.accepted("external-signal");
  await page.waitForFunction(() => document.querySelector('#a summary')?.textContent === "0");
  assert.equal(await page.locator('#a [data-tether-chat="batch"] li').count(), 0);
  // Element and mixed selection boundaries must survive saving and repainting.
  await page.evaluate(() => {
    const row = document.querySelector('#a [data-message-id]')!;
    row.setAttribute('data-testid', 'assistant-message');
    row.innerHTML = '<ul><li id="bullet">First bullet</li><li>Parent<ul><li id="nested">Nested bullet</li></ul></li></ul><ol><li id="numbered">First numbered item</li><li id="second">Second numbered item</li></ol><blockquote id="quote"><p>A blockquote with <strong>bold text</strong> inside it.</p></blockquote><p id="mixed">Prefix <strong>mixed boundary</strong> suffix.</p>';
  });
  const passages = [
    ['bullet', 'First bullet'], ['nested', 'Nested bullet'],
    ['numbered', 'First numbered item'], ['second', 'Second numbered item'],
    ['quote', 'A blockquote with bold text inside it.'], ['mixed', 'mixed boundary'],
  ];
  for (const [id, expected] of passages) {
    await page.locator(`#${id}`).scrollIntoViewIfNeeded();
    await page.evaluate(id => {
      const node = document.getElementById(id)!;
      const range = document.createRange(); range.selectNodeContents(node);
      if (id === 'mixed') { range.setStart(node.querySelector('strong')!.firstChild!, 0); range.setEnd(node, 2); }
      const selection = getSelection()!; selection.removeAllRanges(); selection.addRange(range);
      document.dispatchEvent(new Event('selectionchange'));
    }, id);
    await page.locator('[data-tether-chat="menu"]').getByRole('button', { name: 'Comment', exact: true }).click();
    await page.locator('[data-tether-chat="card"] textarea').fill(`Comment on ${id}`);
    await page.locator('[data-tether-chat="card"]').getByRole('button', { name: 'Comment', exact: true }).click();
    await page.waitForFunction(() => !document.querySelector('[data-tether-chat="card"]'));
    assert.equal(saved().drafts.at(-1)?.anchor?.text, expected);
  }
  await page.evaluate(() => { const w = window as any; w.stop(); w.stop = w.start(); });
  await page.waitForFunction(count => document.querySelectorAll('#a [data-tether-chat="badge"]').length === count, passages.length);
  assert.deepEqual(await page.evaluate(() => [...(CSS as any).highlights.get('tether-chat-pending')].map((range: Range) => range.toString())), passages.map(([, text]) => text));
  await page.evaluate(() => (window as any).stop());
  assert.equal(await page.locator('[data-tether-chat]').count(), 0);
  assert.equal(await page.evaluate(() => (window as any).native.sendAgentMessage === (window as any).original), true);
  assert.deepEqual(errors, []);
  console.log(`PASS ${engineName}: shared comment create/edit/delete, first-save drain/failure/recovery/acceptance, delete retry, delivery lock/recovery, four themes, selection, save barrier, isolation, sends, queue reload, receipt cleanup, badge scrolling and teardown.`);
} finally { await browser.close(); owner.close(); }
