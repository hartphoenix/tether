import "./no-system-browser";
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
const windowBuild = await Bun.build({ entrypoints: ['src/web/note-window.ts'], target: 'browser' });
assert(windowBuild.success);
const windowSource = await windowBuild.outputs[0].text();
const goBuild = await Bun.build({ entrypoints: ['src/web/turn-button.ts'], target: 'browser' });
assert(goBuild.success); const goSource = await goBuild.outputs[0].text();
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
  const rpcCounts: Record<string, number> = {};
  let failSave = false, failRemove = false, failRead = false;
  let failSaveFeedback: string | undefined;
  await page.exposeFunction("chatRpc", async (raw: unknown) => {
    const request = parseChatRequest(raw);
    rpcCounts[request.operation.kind] = (rpcCounts[request.operation.kind] ?? 0) + 1;
    const selectedScope = await page.evaluate(() => (window as any).storageScope);
    if (selectedScope && selectedScope !== 'original') request.host = `host-${selectedScope}`;
    if (request.operation.kind === "read" && failRead) throw Error("fixture load failure");
    if (request.operation.kind === "save") { await new Promise(r => setTimeout(r, 80)); if (failSave || request.operation.draft.feedback === failSaveFeedback) throw Error("fixture disk failure"); }
    if (request.operation.kind === "remove" && failRemove) throw Error("fixture delete failure");
    return store.operate(request);
  });
  // Each change reaches the page's subscriptions, as the plugin pushes it.
  store.subscribe(change => { void page.evaluate(value => (window as any).chatEvent?.(value), change).catch(() => {}); });
  await page.exposeFunction("receiptRpc", async ({ host, agent }: { host: string; agent: string }) => {
    const state = store.read(JSON.stringify([host, agent])), pending = state.submission;
    const accepted = pending?.messageId && await page.evaluate(id => (window as any).receipts.has(id), pending.messageId);
    for (const batch of state.batches ?? []) if (batch.messageId && await page.evaluate(id => (window as any).receipts.has(id), batch.messageId)) store.operate({ host, agent, operation: { kind: "finishBatch", id: batch.id } });
    return { accepted: !!accepted, state: accepted ? store.operate({ host, agent, operation: { kind: "accepted", id: pending!.id, messageId: pending!.messageId } }) : store.read(JSON.stringify([host, agent])) };
  });
  await page.setContent(`<style>:root { --colors-foreground:#eee; --colors-foreground-muted:#ccc; --colors-surface0:#171717; --colors-surface1:#242424; --colors-surface2:#333; --colors-border:#666; --colors-border-accent:#aaa; --colors-accent:#e7a641; --colors-accent-foreground:#111; } body {background:var(--colors-surface0);color:var(--colors-foreground);display:flex;gap:30px;padding:30px;font:16px system-ui} .fixture-pill {height:28px;padding:0 10px;background:#444;border:2px solid #666;border-radius:6px;display:inline-flex;cursor:pointer} .fixture-pill span {font-size:14px;color:#999} section.pane {width:450px} .scroll {height:250px;overflow:auto;border:1px solid #777} .content {min-height:650px;padding:20px} p {margin-top:20px} [data-prompt-editor] {height:70px;width:340px;border:1px solid #666;padding:6px;white-space:pre-wrap;overflow:auto} .tool {width:250px;overflow:auto} pre {width:1400px}</style>
  ${["a", "b"].map(key => `<section class="pane" id="${key}"><div class="scroll" data-testid="agent-chat-scroll"><div class="content"><div data-message-id="row-${key}" data-testid="assistant-message"><p>First passage in chat ${key} with useful text.</p><p>Second passage in chat ${key}.</p><div class="tool"><pre data-pmono>Long tool line with a unique anchor and more content ${"abcdef ".repeat(50)}</pre></div></div></div></div><div data-testid="message-input-root"><div class="paseo-prompt-editor" data-prompt-editor="" contenteditable="true" role="textbox" aria-multiline="true"></div><button aria-label="Send">Send</button></div></section>`).join("")}<section id="new"><div data-testid="message-input-root"><div class="paseo-prompt-editor" data-prompt-editor="" contenteditable="true" role="textbox" aria-multiline="true"></div></div></section>`);
  await page.evaluate(async ({ source, pillSource, windowSource, a, b }) => {
    const pill = await import(URL.createObjectURL(new Blob([pillSource], { type: "text/javascript" })));
    const w = window as any; w.paseoDesktop = {}; w.storageScope = 'original'; w.sent = []; w.props = {}; w.inputs = new Map(); w.receipts = new Set(); w.lose = false; w.newSends = 0;
    w.native = { async sendAgentMessage(agent: string, text: string, options: any = { messageId: crypto.randomUUID() }) { w.sent.push({ agent, text, options }); w.receipts.add(options.messageId); if (w.lose) { w.lose = false; throw Error("fixture lost acceptance"); } return { deliveryStatus: options.activeTurnBehavior === "queue" ? "queued" : "dispatched" }; }, async fetchAgentTimeline() { return { entries: [], hasOlder: false, startCursor: null }; }, async deleteAgent() {} };
    w.createNoteWindow = (await import(URL.createObjectURL(new Blob([windowSource], { type: 'text/javascript' })))).createNoteWindow;
    w.original = w.native.sendAgentMessage;
    for (const [key, agent] of [["a", a], ["b", b], ["new", "tab_draft"]]) {
      const input = document.querySelector<HTMLElement>(`#${key} [data-prompt-editor]`)!;
      w.inputs.set(agent, input);
      const p = { voiceServerId: "host", voiceAgentId: agent, client: w.native, attachments: [{ kind: "file", attachment: { type: "uploaded_file", id: "fixture-file", path: "/fixture" } }], onSubmit() {}, defaultSendBehavior: "steer", sendShortcut: "enter", isAgentRunning: false };
      w.props[key] = p;
      Reflect.set(input, "__reactFiber$fixture", { memoizedProps: p });
      const send = async () => {
        if (key === "new") { w.newSends++; input.textContent = ""; return; }
        const text = (input.textContent ?? "").trim(); if (!text) return; input.textContent = "";
        const behavior = p.isAgentRunning && p.defaultSendBehavior === "queue" ? "queue" : p.defaultSendBehavior;
        try { w.lastSendResult = await w.native.sendAgentMessage(agent, text, { messageId: crypto.randomUUID(), activeTurnBehavior: behavior, images: [{ data: "fixture-png", mimeType: "image/png" }], attachments: p.attachments.map((x: any) => x.attachment) }); }
        catch (error) { w.lastError = String(error); input.textContent = text; }
      };
      input.addEventListener("keydown", e => {
        if (e.key !== "Enter" || e.shiftKey || e.defaultPrevented) return;
        if (p.sendShortcut === "mod-enter" && !(e.metaKey || e.ctrlKey)) return;
        e.preventDefault(); void send();
      });
      const button = document.querySelector<HTMLButtonElement>(`#${key} button`);
      if (button) { button.onclick = () => { void send(); }; Reflect.set(button, "__reactFiber$fixture", { memoizedProps: { onDefaultSendAction() {}, submitAccessibilityLabel: "Send", shouldShow: true } }); }
    }
    const module = await import(URL.createObjectURL(new Blob([source], { type: "text/javascript" })));
    // A composer's chat subscription as the plugin serves it: one event at once, then one per change of that agent's chat.
    const chatListeners = new Set<{ agent: string; onEvent: (event: unknown) => void }>();
    w.chatEvent = (change: { agent: string; revision: string }) => { for (const entry of chatListeners) if (entry.agent === change.agent) entry.onEvent({ revision: change.revision }); };
    const subscribe = (_contract: any, input: any, onEvent: (event: unknown) => void) => {
      const entry = { agent: input.agent, onEvent };
      chatListeners.add(entry);
      queueMicrotask(() => onEvent({ revision: null }));
      const release = () => { chatListeners.delete(entry); };
      return Object.assign(release, { ready: Promise.resolve(), release: async () => release() });
    };
    const composers = (selector: { agentId?: string }) => {
      if (w.hidePluginComposer) return [];
      const el = selector.agentId ? w.inputs.get(selector.agentId) : undefined;
      if (!el) return [];
      return [{ context: "agent", prompt: el.textContent ?? "", setPrompt(text: string) { el.textContent = text; } }];
    };
    w.start = () => module.startChatAnnotations({ composers, subscribe, rpc: (contract: any, input: any) => contract.name === "tether.chat-reconcile" ? w.receiptRpc(input) : w.chatRpc(input) }, () => "fixture-generation", (() => {
      const hosts = new Map();
      return {
        update(key: string, input: HTMLElement, panel: HTMLElement, label: string, visible: boolean) {
          let host = hosts.get(key);
          if (!host) { host = document.createElement('details'); host.dataset.tetherChat = 'collection-host'; const padded = document.createElement('div'); padded.append(panel); const summary = document.createElement('summary'); summary.setAttribute('role', 'button'); summary.className = 'fixture-pill'; summary.innerHTML = '<div><div></div></div><span></span>'; summary.addEventListener('pointerover', () => { summary.dataset.tooltipShown = 'true'; }); host.append(summary, padded); host.releasePill = pill.styleComposerPillIcon(summary.querySelector('div div'));  input.closest('[data-testid="message-input-root"]')!.before(host); hosts.set(key, host); }
          host.querySelector('summary span').textContent = String(parseInt(label, 10) || 0); host.hidden = !visible;
        },
        remove(key: string) { hosts.get(key)?.releasePill(); hosts.get(key)?.remove(); hosts.delete(key); },
        dispose() { for (const host of hosts.values()) { host.releasePill(); host.remove(); } hosts.clear(); },
      };
    })(), () => w.storageScope);
    w.stop = w.start();
  }, { source, pillSource, windowSource, a, b });
  const input = page.locator('#a [data-prompt-editor]');
  await page.waitForFunction(() => document.querySelector('#a summary')?.textContent === "0");
  await page.locator('#new [data-prompt-editor]').fill("create"); await page.locator('#new [data-prompt-editor]').press("Enter");
  assert.equal(await page.evaluate(() => (window as any).newSends), 1); assert.equal(await page.locator('#new [data-tether-chat]').count(), 0);
  await input.fill("ordinary"); await input.press("Enter"); await page.waitForFunction(() => (window as any).sent.length === 1);
  const select = async (key: string, index = 0) => {
    await page.evaluate(({ key, index }) => {
      const text = document.querySelectorAll(`#${key} [data-message-id] p`)[index].firstChild!;
      const range = document.createRange(); range.selectNodeContents(text); const selection = window.getSelection()!; selection.removeAllRanges(); selection.addRange(range);
      document.dispatchEvent(new Event("selectionchange"));
    }, { key, index });
    await page.getByRole("button", { name: "Add note", exact: true }).waitFor();
  };
  const card = page.locator('[data-tether-chat="card"]');
  for (const theme of ['tether', 'tether-dark', 'paseo-claude', 'custom'] as const) {
    await applyTheme(theme);
    await select('a'); await page.getByRole('button', { name: 'Add note', exact: true }).click();
    assert.equal(await card.getByRole('button', { name: 'Delete', exact: true }).count(), 0);
    await card.locator('textarea').fill('Staged feedback');
    if (screenshots && engineName === 'chromium') await page.screenshot({ path: join(screenshots, `${theme}-new-note.png`) });
    await card.getByRole('button', { name: 'Add note', exact: true }).click();
    await card.waitFor({ state: 'detached' });
    await page.locator('#a [data-tether-chat="badge"]').click();
    await card.getByRole('button', { name: 'Delete', exact: true }).waitFor();
    await card.locator('textarea').fill('Edited staged feedback');
    await card.getByRole('button', { name: 'Save', exact: true }).click();
    await card.waitFor({ state: 'detached' });
    await page.waitForTimeout(250);
    assert.equal(saved().drafts[0].feedback, 'Edited staged feedback');
    await page.locator('#a [data-tether-chat="badge"]').click();
    if (screenshots && engineName === 'chromium') await page.screenshot({ path: join(screenshots, `${theme}-edit-note.png`) });

    await card.getByRole('button', { name: 'Delete', exact: true }).click();
    await card.waitFor({ state: 'detached' });
    await page.waitForTimeout(250);
    assert.equal(saved().drafts.length, 0);
    assert.equal(await page.locator('#a [data-tether-chat="badge"]').count(), 0);
    assert.equal(await page.locator('#a summary').isVisible(), false);
  }
  await applyTheme('tether');
  await select("a");
  assert.equal(await page.locator('[data-tether-chat="menu"] button').count(), 2);
  await page.getByRole("button", { name: "Add note", exact: true }).click();
  await page.locator('[data-tether-chat="card"] textarea').fill('cancel this draft');
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  assert.equal(saved().drafts.length, 0);
  await select('a'); await page.getByRole('button', { name: 'Add note', exact: true }).click();
  assert.equal(await page.locator('[data-tether-chat="card"] header,[data-tether-chat="card"] blockquote').count(), 0);
  assert.equal(await page.locator('[data-tether-chat="card"] textarea').getAttribute('placeholder'), 'Note...');
  // Compare against the exact component used by the reader.
  await page.evaluate(() => {
    const w = window as any; w.previousThemeStyle = document.documentElement.getAttribute('style');
    const reference = w.createNoteWindow({ onSave() {}, onClose() {} }).node;
    reference.id = 'shared-note-reference'; reference.style.cssText = 'position:fixed;left:-1000px';
    document.body.append(reference);
  });
  for (const theme of ['tether', 'tether-dark', 'paseo-claude', 'custom'] as const) {
    await applyTheme(theme);
    const pair = await page.evaluate(() => {
      const properties = ['backgroundColor', 'color', 'borderTopColor', 'borderTopWidth', 'borderRadius', 'boxShadow', 'fontSize', 'fontFamily', 'padding', 'height', 'outlineStyle'];
      return ['[data-tether-chat="card"]', '#shared-note-reference'].map(selector => {
        const root = document.querySelector(selector)!;
        return [root, root.querySelector('textarea')!, ...root.querySelectorAll('button')].map(node => {
          const css = getComputedStyle(node); return Object.fromEntries(properties.map(key => [key, (css as any)[key]]));
        });
      });
    });
    assert.deepEqual(pair[0], pair[1], `${theme}: chat differs from the shared note window`);
    if (screenshots) await page.screenshot({ path: join(screenshots, `${theme}-chat-note-window.png`) });
  }
  await page.evaluate(() => {
    document.querySelector('#shared-note-reference')!.remove();
    const w = window as any;
    if (w.previousThemeStyle === null) document.documentElement.removeAttribute('style'); else document.documentElement.setAttribute('style', w.previousThemeStyle);
  });
  await page.getByRole("textbox", { name: "Note", exact: true }).fill("first feedback");
  // Pointer dismissal and Enter race must include the completed save.
  await page.mouse.click(1040, 740); await input.fill("with annotation"); await input.press("Enter");
  await page.waitForFunction(() => (window as any).sent.length === 2);
  assert.equal(saved().drafts.length, 0);
  const sent = await page.evaluate(() => (window as any).sent[1]); assert.match(sent.text, /first feedback/); assert.equal(sent.options.images[0].data, "fixture-png");
  assert.equal(await page.locator('[data-tether-chat="card"]').count(), 0);
  // Empty feedback and no additional prose, while another chat retains its batch.
  await select("b"); await page.getByRole("button", { name: "Add note", exact: true }).click(); await page.getByRole("button", { name: "Add note", exact: true }).click();
  await page.waitForFunction(() => document.querySelector('#b summary')?.textContent === "1");
  await select("a", 1); await page.getByRole("button", { name: "Add note", exact: true }).click(); await page.getByRole("button", { name: "Add note", exact: true }).click();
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
    // Tooltip suppression is exercised against the installed host in check-installed-paseo-pill.ts.
    assert.equal(await page.locator('#a summary svg').count(), 1);
    assert.equal(await page.locator('#a summary').getAttribute('aria-label'), '1 staged annotations');
    assert.equal(await page.locator('#a summary .tether-annotations-count').evaluate(el => getComputedStyle(el).backgroundColor), await page.locator('#a [data-tether-chat="badge"]').first().evaluate(el => getComputedStyle(el).backgroundColor), 'Count uses active annotation color');
    assert.equal(skin.size, '11px'); assert.equal(skin.radius, '999px');
    assert.equal(skin.badgeSize, '9px'); assert.equal(skin.badgeRadius, '999px');
    if (screenshots) await page.screenshot({ path: join(screenshots, `${theme}-chat-pill-badges.png`) });
  }
  await input.press("Enter"); await page.waitForFunction(() => (window as any).sent.length === 3);
  for (let n = 0; n < 100 && saved().drafts.length; n++) await page.waitForTimeout(20);
  assert.equal(saved(b).drafts.length, 1); assert.equal(saved().drafts.length, 0);
  // Save failure stays invisible; the completed local note remains editable and sendable.
  failSave = true; await select("a"); await page.getByRole("button", { name: "Add note", exact: true }).click();
  await page.getByRole("textbox", { name: "Note", exact: true }).fill("preserve me"); await page.mouse.click(1040, 740);
  await card.waitFor({ state: 'detached' });
  await page.locator('#a [data-tether-chat="badge"]').click();
  assert.equal(await card.locator('textarea').inputValue(), 'preserve me');
  assert.equal(await card.getByRole('status').isVisible(), false);
  await card.getByRole('button', { name: 'Cancel', exact: true }).click();
  await input.fill('send despite save failure'); await input.press('Enter');
  await page.waitForFunction(() => (window as any).sent.at(-1).text.includes('preserve me'));
  assert.equal(await page.locator('#a [data-tether-chat="batch"] li').count(), 0);
  assert.equal(await page.getByRole('button', { name: /Retry|Copy notes|Check acceptance/ }).count(), 0);
  failSave = false; await page.waitForTimeout(2500);
  await select('a'); await page.getByRole('button', { name: 'Add note', exact: true }).click();
  await card.locator('textarea').fill('preserve me'); await card.getByRole('button', { name: 'Add note', exact: true }).click();
  await card.waitFor({ state: 'detached' }); await page.waitForTimeout(250);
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
  // Daemon-side queue (Paseo 0.23+): sendAgentMessage carries activeTurnBehavior: "queue" directly and preserves resolved return values.
  await page.evaluate(() => { document.querySelector('#a .scroll')!.scrollTop = 0; (window as any).props.a.isAgentRunning = true; (window as any).props.a.defaultSendBehavior = "queue"; });
  await input.fill("queued prose"); await input.press("Enter");
  await page.waitForFunction(() => (window as any).sent.at(-1)?.options?.activeTurnBehavior === "queue");
  const queuedSent = await page.evaluate(() => (window as any).sent.at(-1));
  assert.deepEqual(await page.evaluate(() => (window as any).lastSendResult), { deliveryStatus: "queued" });
  assert.match(queuedSent.text, /queued prose/); assert.match(queuedSent.text, /preserve me/);
  assert.equal(queuedSent.options.attachments.length, 1);
  assert.equal(await page.locator('#a [data-tether-chat="batch"] li').count(), 0);
  await page.waitForTimeout(250);
  assert.equal(saved().drafts.length, 0); assert.equal(saved().batches, undefined);
  // Remote-host composer fallback: when client.composers returns [] for another host's agent, fall back to the live editor handle.
  await page.evaluate(() => {
    const w = window as any;
    w.props.a.isAgentRunning = false; w.props.a.defaultSendBehavior = 'steer';
    w.hidePluginComposer = true;
    const el = document.querySelector<HTMLElement>('#a [data-prompt-editor]')!;
    w.remoteReplaced = 0;
    const ref = { current: { getText: () => el.textContent ?? '', replaceText: (t: string) => { w.remoteReplaced++; el.textContent = t; } } };
    Reflect.set(el, '__reactFiber$fixture', { memoizedProps: w.props.a, ref });
  });
  await select('a'); await page.getByRole('button', { name: 'Add note', exact: true }).click();
  await card.locator('textarea').fill('remote host feedback'); await page.getByRole('button', { name: 'Add note', exact: true }).click();
  await card.waitFor({ state: 'detached' });
  await input.fill('remote host prose'); await input.press('Enter');
  await page.waitForFunction(() => (window as any).sent.at(-1).text.includes('remote host feedback'));
  assert.ok((await page.evaluate(() => (window as any).remoteReplaced)) > 0);
  // Unavailable writer: if neither client.composers nor a live handle exists, surface the recovery notice instead of silently dropping notes.
  await page.evaluate(() => {
    const w = window as any;
    const el = document.querySelector<HTMLElement>('#a [data-prompt-editor]')!;
    Reflect.set(el, '__reactFiber$fixture', { memoizedProps: w.props.a });
  });
  await select('a'); await page.getByRole('button', { name: 'Add note', exact: true }).click();
  await card.locator('textarea').fill('unattachable note'); await page.getByRole('button', { name: 'Add note', exact: true }).click();
  await card.waitFor({ state: 'detached' });
  await input.fill('plain without writer'); await input.press('Enter');
  await page.waitForFunction(() => document.querySelector('#a [aria-live]')?.textContent === 'Notes weren’t attached');
  await page.locator('#a [data-tether-chat="collection-host"]').evaluate(e => (e as HTMLDetailsElement).open = true);
  await page.getByRole('button', { name: 'Copy notes', exact: true }).waitFor();
  await page.getByRole('button', { name: 'Remove all annotations', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('#a [aria-live]')?.textContent === '');
  await page.evaluate(() => { (window as any).hidePluginComposer = false; });
  // mod-enter sendShortcut: plain Enter does not attach or send; Ctrl/Meta+Enter sends with notes.
  await page.evaluate(() => { const w = window as any; w.props.a.isAgentRunning = false; w.props.a.defaultSendBehavior = 'steer'; w.props.a.sendShortcut = 'mod-enter'; });
  await select('a', 1); await page.getByRole('button', { name: 'Add note', exact: true }).click();
  await card.locator('textarea').fill('separate B'); await page.getByRole('button', { name: 'Add note', exact: true }).click();
  await card.waitFor({ state: 'detached' });
  const beforeModCount = await page.evaluate(() => (window as any).sent.length);
  await input.fill('mod shortcut prose'); await input.press('Enter');
  await page.waitForTimeout(100);
  assert.equal(await page.evaluate(() => (window as any).sent.length), beforeModCount);
  assert.equal((await input.textContent())?.includes('<chat-selection'), false);
  await input.press('Control+Enter');
  await page.waitForFunction(n => (window as any).sent.length === n + 1, beforeModCount);
  assert.match(await page.evaluate(() => (window as any).sent.at(-1).text), /separate B/);
  await page.evaluate(() => { (window as any).props.a.sendShortcut = 'enter'; });
  // Lost response belongs to Paseo; receipt checks run without delivery UI or a send gate.
  await page.evaluate(() => { (window as any).lose = true; });
  await select("a"); await page.getByRole("button", { name: "Add note", exact: true }).click(); await card.locator('textarea').fill('lost response feedback'); await input.fill('lost prose'); await input.press("Enter");
  await page.waitForFunction(() => (window as any).lastError?.includes("lost acceptance"));
  await input.fill("newer unsent message");
  await page.evaluate(() => { Object.defineProperty(document, "hidden", { configurable: true, get: () => true }); document.dispatchEvent(new Event("visibilitychange")); });
  await page.waitForTimeout(2500);
  await page.evaluate(() => { Object.defineProperty(document, "hidden", { configurable: true, get: () => false }); document.dispatchEvent(new Event("visibilitychange")); });
  assert.equal(await input.textContent(), "newer unsent message");
  assert.equal(await page.getByRole('button', { name: /Check acceptance|Restore queued batch|Check status/ }).count(), 0);
  assert.equal(saved().drafts.length, 0);
  // A failed annotation read never delays plain button sends.
  failRead = true; await page.evaluate(() => { const w = window as any; w.stop(); w.stop = w.start(); });
  await input.fill('plain while loading fails'); await page.locator('#a button[aria-label="Send"]').click();
  await page.waitForFunction(() => (window as any).sent.at(-1).text === 'plain while loading fails');
  await page.locator('#a summary').click(); await page.getByRole('button', { name: 'Retry', exact: true }).first().waitFor();
  failRead = false; await page.getByRole('button', { name: 'Retry', exact: true }).first().click();
  await page.waitForTimeout(250);
  assert.equal(await page.locator('#a [aria-live]').textContent(), '');
  // Missing/virtualized anchors retain drafts without falsely painting another row.
  await page.evaluate(() => { document.querySelector('#b [data-message-id]')!.remove(); });
  await page.waitForFunction(() => !document.querySelector('#b [data-tether-chat="badge"]'));
  assert.equal(saved(b).drafts.length, 1);
  await page.evaluate(b => (window as any).native.sendAgentMessage(b, "ordinary API message"), b);
  assert.equal(saved(b).drafts.length, 1);
  // Permanent deletion clears B, ordinary reads/reloads did not.
  await page.evaluate(b => (window as any).native.deleteAgent(b), b); await page.waitForTimeout(250); assert.equal(saved(b).drafts.length, 0);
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
    await page.getByRole('button', { name: 'Add note', exact: true }).click();
    await page.getByRole('button', { name: 'Add note', exact: true }).click();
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
  await page.waitForTimeout(250);
  assert.deepEqual(saved().drafts.map(d => d.quote), ['selection', 'context']);
  await page.getByRole('button', { name: 'Remove all annotations', exact: true }).click();
  await page.waitForFunction(() => !document.querySelector('#a [data-tether-chat="badge"]'));
  // The badges leave before the store write lands; wait for the store, not the screen.
  for (let i = 0; i < 100 && saved().drafts.length; i++) await page.waitForTimeout(20);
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
  await page.locator('[data-tether-chat="menu"]').getByRole('button', { name: 'Add note', exact: true }).click();
  await page.locator('[data-tether-chat="card"] textarea').fill('Adding a note to the submitted quote.');
  await page.locator('[data-tether-chat="card"]').getByRole('button', { name: 'Add note', exact: true }).click();
  await page.waitForFunction(() => !document.querySelector('[data-tether-chat="card"]'));
  await page.waitForTimeout(250);
  assert.equal(saved().drafts[0].quote, 'A delivered passage.');
  assert.equal(saved().drafts[0].from, 'user');
  assert.equal(saved().drafts[0].anchor?.text, 'A delivered passage.');
  assert.equal(await page.locator('#a [data-tether-chat="badge"]').count(), 1);
  await input.fill(''); await input.press('Enter');
  await page.waitForFunction(() => !document.querySelector('#a [data-tether-chat="badge"]'));
  assert.equal(saved().drafts.length, 0);
  assert.ok((await page.evaluate(() => (window as any).sent.at(-1).text)).includes('Adding a note to the submitted quote.'));
  // A Go press accepts outside the native composer; its open collection must
  // refresh without a chat reload, another send, or a manual reconciliation.
  await page.evaluate(() => {
    const row = document.querySelector('#a [data-message-id]')!;
    row.setAttribute('data-testid', 'assistant-message'); row.innerHTML = '<p>Finished Go note passage.</p>';
  });
  await select('a'); await page.getByRole('button', { name: 'Add note', exact: true }).click();
  await card.locator('textarea').fill('Finished Go feedback'); await card.getByRole('button', { name: 'Add note', exact: true }).click();
  await card.waitFor({ state: 'detached' }); await page.waitForTimeout(250);
  await page.waitForFunction(() => document.querySelector('#a summary')?.textContent === "1");
  let goText = '';
  await page.exposeFunction('pressFinishedGo', () => {
    const external = captureTurnAnnotations(store, { host: 'host', agent: a }, 'external-signal', '<tether-turn path="/tmp/doc.md" />');
    goText = external.text;
    external.dispatch('external-signal', { messageId: 'external-signal', activeTurnBehavior: 'steer' }); external.accepted('external-signal');
    return { signalId: 'external-signal', agentId: a, state: 'underway' };
  });
  await page.evaluate(async ({ goSource, a }) => {
    const module = await import(URL.createObjectURL(new Blob([goSource], { type: 'text/javascript' })));
    const controls = module.createTurnControls({ request: () => (window as any).pressFinishedGo().then((result: any) => { (window as any).goPressed = true; return result; }), notice() {} });
    controls.root.id = 'finished-go'; controls.update([{ agentId: a, state: 'ready' }]); document.body.append(controls.root);
  }, { goSource, a });
  await page.locator('#finished-go .wm-turn-button:not(:disabled)').click();
  await page.waitForFunction(() => (window as any).goPressed);
  assert.match(goText, /Finished Go feedback/); assert.match(goText, /tether-turn/);
  assert.equal((goText.match(/Finished Go feedback/g) ?? []).length, 1);
  await page.locator('#finished-go').evaluate(node => node.remove());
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
    await page.locator('[data-tether-chat="menu"]').getByRole('button', { name: 'Add note', exact: true }).click();
    await page.locator('[data-tether-chat="card"] textarea').fill(`Note on ${id}`);
    await page.locator('[data-tether-chat="card"]').getByRole('button', { name: 'Add note', exact: true }).click();
    await page.waitForFunction(() => !document.querySelector('[data-tether-chat="card"]'));
    await page.waitForTimeout(250);
    assert.equal(saved().drafts.at(-1)?.anchor?.text, expected);
  }
  await page.evaluate(() => { const w = window as any; w.stop(); w.stop = w.start(); });
  await page.waitForFunction(count => document.querySelectorAll('#a [data-tether-chat="badge"]').length === count, passages.length);
  assert.deepEqual(await page.evaluate(() => [...(CSS as any).highlights.get('tether-chat-pending')].map((range: Range) => range.toString())), passages.map(([, text]) => text));
  await page.evaluate(() => { (window as any).storageScope = 'other-profile'; });
  await input.fill('plain in other profile'); await input.press('Enter');
  await page.waitForFunction(() => (window as any).sent.at(-1).text === 'plain in other profile');
  await page.waitForTimeout(600);
  assert.equal(await page.locator('#a [data-tether-chat="badge"]').count(), 0);
  await page.evaluate(() => { (window as any).storageScope = 'original'; document.dispatchEvent(new Event('focusin')); });
  await page.waitForFunction(count => document.querySelectorAll('#a [data-tether-chat="badge"]').length === count, passages.length);
  await page.waitForTimeout(200);
  const beforeIdle = { ...rpcCounts };
  await page.waitForTimeout(1000);
  assert.equal(rpcCounts.read, beforeIdle.read, "idle visible chats do not refresh on a fixed scan");
  assert.equal(rpcCounts.wait, beforeIdle.wait, "idle invalidation stays in its long poll");
  await page.evaluate(() => (window as any).stop());
  assert.equal(await page.locator('[data-tether-chat]').count(), 0);
  assert.equal(await page.evaluate(() => (window as any).native.sendAgentMessage === (window as any).original), true);
  assert.deepEqual(errors, []);
  console.log(`PASS ${engineName}: shared note create/edit/delete, silent background save failure/recovery, four themes, selection, local send, isolation, daemon queue, mod-enter shortcut, receipt cleanup, finished-note Go, badge scrolling and teardown.`);
} finally { store.close(); await browser.close(); owner.close(); }
