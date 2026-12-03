import "./no-system-browser";
/** Real React reconciliation and Paseo 0.18.2's unmodified UserMessage body.
 * Host widgets are small DOM stand-ins; desktop appearance remains a human check. */
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { chromium, webkit } from "playwright";
import { formatDrafts } from "../integrations/paseo/chat/model";
import { themePresets } from "../src/shared/theme-presets";

const sourceRoot = process.argv[2] ?? "/tmp/tether-paseo-v0182-probe";
assert.equal(Bun.spawnSync(["git", "-C", sourceRoot, "rev-parse", "HEAD"]).stdout.toString().trim(), "7762ce06398a365a31befd507da9319d0175b6b6");
const messageSource = await Bun.file(`${sourceRoot}/packages/app/src/components/message.tsx`).text();
const native = messageSource.slice(messageSource.indexOf("function UserMessageImagePill("), messageSource.indexOf("interface AssistantTurnFooterProps"));
assert.ok(native.includes('dataSet={MESSAGE_TEXT_DATASET}'));
// A test-only seam: a later Paseo that filters attachments before keying its pills.
const attachmentMap = '{attachments.map((attachment, index) => {';
assert.equal(native.split(attachmentMap).length, 2);
const entry = `
import React, { memo, useCallback, useMemo, useState } from ${JSON.stringify(resolve("node_modules/react"))};
import { createRoot } from ${JSON.stringify(resolve("node_modules/react-dom/client"))};
import { startSubmittedAnnotations } from ${JSON.stringify(resolve("integrations/paseo/chat/submitted-ui.ts"))};
import { readSelection, findAnchor } from ${JSON.stringify(resolve("integrations/paseo/chat/dom.ts"))};
import { findRenderedMatches } from ${JSON.stringify(`${sourceRoot}/packages/app/src/agent-stream/chat-find/ranges.web.ts`)};
import { applyRootUiFont } from ${JSON.stringify(`${sourceRoot}/packages/app/src/appearance/apply-root-font.web.ts`)};
applyRootUiFont('sans-serif');
const w = window;
const flatten = style => Array.isArray(style) ? Object.assign({}, ...style.filter(Boolean).map(flatten)) : style;
function View({ testID, dataSet, style, children, onPointerEnter, onPointerLeave, ...rest }) {
  return <div data-testid={testID} style={flatten(style)} onPointerEnter={onPointerEnter} onPointerLeave={onPointerLeave}>{children}</div>;
}
function Text({ testID, dataSet, style, children }) {
  return <span data-testid={testID} data-message-text={dataSet?.messageText} style={flatten(style)}>{children}</span>;
}
const useIsCompactFormFactor = () => true, isNative = false;
const useTranslation = () => ({t: key => key});
const useDisableOuterSpacing = () => true;
const formatMessageTimestamp = () => '12:30';
const useRewindAgentMutation = () => ({isPending:false, rewindAgent: input => {w.rewound = input.rewoundText;}});
const userMessageStylesheet = {text:{fontSize:16,lineHeight:'24px',color:'var(--colors-foreground)'}, bubble:{padding:16,background:'var(--colors-surface1)',borderRadius:16}, trailingRow:{display:'flex',gap:8,marginTop:8}};
const getAgentAttachmentPillContent = attachment => ({title:attachment.name ?? attachment.title ?? attachment.id});
function AttachmentFrame({onPress,accessibilityLabel,children}) { return onPress ? <button aria-label={accessibilityLabel} onClick={onPress}>{children}</button> : <div>{children}</div>; }
const AttachmentThumbnail = ({metadata}) => <span>{metadata.name}</span>;
const AttachmentLabel = ({title}) => <span>{title}</span>;
const AttachmentLightbox = ({source,onClose}) => source ? <div role="dialog">{source.metadata.name}<button onClick={onClose}>Close image</button></div> : null;
const TurnCopyButton = ({getContent}) => <button onClick={() => {w.copied = getContent();}}>Copy message</button>;
const RewindMenu = ({onRewind,rewoundText}) => <button onClick={() => onRewind({mode:'edit',rewoundText})}>Rewind</button>;
// Paseo 0.18.2 stand-ins: the image pill split by storage, and the collapsible preview's two wrapping views.
const LocalUserMessageImagePill = ({image,onOpen,accessibilityLabel}) => <AttachmentFrame onPress={() => onOpen(image)} accessibilityLabel={accessibilityLabel}><AttachmentThumbnail metadata={image} /></AttachmentFrame>;
const DaemonUserMessageImagePill = LocalUserMessageImagePill;
const MessageSender = () => null;
const MessagePreview = ({children}) => <div><div>{children}</div></div>;
const isRewindableMessage = (messageId, text) => Boolean(messageId) && text.trim().length > 0;
${native.replace(attachmentMap, '{(window.filterAttachments ? attachments.filter(window.filterAttachments) : attachments).map((attachment, index) => {')}
let root = createRoot(document.getElementById('root'));
w.render = (message, extra = {}) => root.render(<div data-message-id="submitted"><UserMessage serverId="host" agentId="agent" messageId="submitted" message={message} timestamp={new Date()} capabilities={{}} client={{}} images={[{id:'image',name:'image.png'}]} attachments={[{type:'uploaded_file',name:'notes.txt'}]} {...extra}/></div>);
w.unmount = () => root.unmount();
w.remount = () => { root.unmount(); root = createRoot(document.getElementById('root')); };
w.start = () => startSubmittedAnnotations();
w.select = selector => {
  const element = document.querySelector(selector), range = document.createRange();
  range.selectNodeContents(element.firstChild);
  const selection = getSelection(); selection.removeAllRanges(); selection.addRange(range);
  const passage = readSelection();
  return passage ? {draft:passage.draft, found:passage.draft.anchor && findAnchor(document.querySelector('[data-testid="agent-chat-scroll"]'), passage.draft.anchor)?.toString()} : null;
};
w.find = query => findRenderedMatches(document.querySelector('[data-message-id]'), query).map(range => range.toString());
const input = document.querySelector('textarea');
Reflect.set(input, '__reactFiber$fixture', {memoizedProps:{voiceServerId:'host',voiceAgentId:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',attachments:[],onSubmit(){},client:{sendAgentMessage(){},fetchAgentTimeline(){}}}});
`;
const build = await Bun.build({ entrypoints: ["fixture:submitted"], target: "browser", plugins: [{ name: "fixture", setup(build) {
  build.onResolve({ filter: /^fixture:/ }, args => ({ path: args.path, namespace: "fixture" }));
  build.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({ contents: entry, loader: "tsx", resolveDir: process.cwd() }));
} }] });
if (!build.success) throw new Error(build.logs.join("\n"));
const source = await build.outputs[0].text();
const wire = `Before the quotes.\n\n${formatDrafts([
  { id: "1", from: "assistant", quote: "A selected passage.", feedback: "My feedback." },
  { id: "2", from: "user", quote: 'const text = "</chat-selection>";', code: "ts", feedback: "" },
  { id: "3", quote: '**Bold** and *italic*, ~~removed~~, `inline code`, [link](https://example.com).\n\n<img src=x onerror="alert(1)">', feedback: '<img src=x onerror="alert(1)"> literal text.' },
  { id: "4", quote: "Tool output line.", code: true, feedback: "" },
])}\n\nAfter the quotes.`;

for (const engine of [chromium, webkit]) {
  const browser = await engine.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 850, height: 1000 } });
    const errors: string[] = []; page.on("pageerror", error => errors.push(error.message));
    await page.route("http://localhost/submitted", route => route.fulfill({ contentType: "text/html", body: "<!doctype html><body></body>" }));
    await page.goto("http://localhost/submitted");
    await page.setContent(`<style>:root {--colors-foreground:#ddd;--colors-foreground-muted:#aaa;--colors-accent:#6ec0b8;--colors-surface1:#292d32} body {background:#202428;color:var(--colors-foreground);font:16px system-ui} #pane {width:600px;margin:30px auto} [data-testid="agent-chat-scroll"] {height:800px;overflow:auto} button {margin:4px;padding:6px}</style><div id="pane"><div data-testid="agent-chat-scroll"><div id="root"></div></div><textarea data-composer-input></textarea></div>`);
    await page.evaluate(async ({ source, wire }) => { await import(URL.createObjectURL(new Blob([source], { type: "text/javascript" }))); const w = window as any; w.display = w.start(); w.render(wire); }, { source, wire });
    const view = page.locator('[data-tether-submitted]');
    await view.waitFor();
    assert.deepEqual(await view.locator('.tether-submitted-speaker').allTextContents(), ["Assistant", "Code", "Selected passage", "Code"]);
    assert.equal(await view.locator('section').count(), 4);
    assert.equal(await view.locator('.tether-submitted-feedback').count(), 2);
    assert.equal(await view.locator('img').count(), 0, "annotation content is text, never HTML");
    assert.equal(await view.locator('strong').textContent(), 'Bold');
    assert.equal(await view.locator('strong').evaluate(node => getComputedStyle(node).fontWeight), '700');
    assert.equal(await view.locator('em').evaluate(node => getComputedStyle(node).fontStyle), 'italic');
    assert.equal(await view.locator('del').textContent(), 'removed');
    assert.equal(await view.locator('code').textContent(), 'inline code');
    assert.match(await view.locator('code').evaluate(node => getComputedStyle(node).fontFamily), /monospace/);
    assert.equal(await view.locator('a').getAttribute('href'), 'https://example.com');
    // The whole quote uses the live page palette, including when themes change.
    for (const [name, theme] of Object.entries(themePresets)) {
      await page.evaluate(colors => {
        const style = document.documentElement.style;
        style.setProperty('--colors-surface0', colors.background);
        style.setProperty('--colors-surface1', colors.surface);
        style.setProperty('--colors-foreground', colors['on-background']);
        style.setProperty('--colors-foreground-muted', colors['on-surface-variant']);
      }, theme.colors);
      const colors = await view.locator('section > blockquote').first().evaluate(node => {
        const probe = document.createElement('div');
        probe.style.background = 'var(--colors-surface0)'; probe.style.color = 'var(--colors-foreground)';
        document.body.append(probe);
        const actual = getComputedStyle(node), expected = getComputedStyle(probe);
        const result = { background: actual.backgroundColor, foreground: actual.color, expectedBackground: expected.backgroundColor, expectedForeground: expected.color };
        probe.remove(); return result;
      });
      assert.equal(colors.background, colors.expectedBackground, name);
      assert.equal(colors.foreground, colors.expectedForeground, name);
      assert.notEqual(colors.background, 'rgba(0, 0, 0, 0)', name);
    }
    for (const font of await view.locator('pre').evaluateAll(nodes => nodes.map(node => getComputedStyle(node).fontFamily)))
      assert.match(font, /monospace/, "code keeps its font under Paseo's global UI font rule");
    assert.equal(await view.locator('.tether-submitted-feedback').first().evaluate(node => getComputedStyle(node).fontFamily), 'sans-serif');
    assert.equal(await view.locator(':scope > p').first().textContent(), 'Before the quotes.');
    assert.equal(await view.locator(':scope > p').last().textContent(), 'After the quotes.');
    assert.equal(await page.locator('[data-tether-submitted-source]').isVisible(), false);
    assert.equal(await page.locator('[data-tether-submitted-source]').textContent(), wire);
    // Native controls and attachment state survive; no replacement of the UserMessage component.
    await page.getByRole('button', { name: 'composer.attachments.openImage' }).click();
    assert.equal(await page.getByRole('dialog').textContent(), 'image.pngClose image');
    await page.getByRole('button', { name: 'Close image' }).click();
    assert.equal(await page.getByText('notes.txt', { exact: true }).isVisible(), true);
    await page.getByRole('button', { name: 'Copy message', exact: true }).click();
    assert.equal(await page.evaluate(() => (window as any).copied), wire);
    await page.getByRole('button', { name: 'Rewind', exact: true }).click();
    assert.equal(await page.evaluate(() => (window as any).rewound), wire);
    // Selection and anchors use the readable text exactly once, with the enclosing turn's speaker.
    for (const [selector, quote, code] of [
      ['blockquote p', 'A selected passage.', undefined],
      ['.tether-submitted-feedback', 'My feedback.', undefined],
      ['pre', 'const text = "</chat-selection>";', 'ts'],
      ['> p', 'Before the quotes.', undefined],
    ] as const) {
      const selection = await page.evaluate(selector => (window as any).select(`[data-tether-submitted] ${selector}`), selector);
      assert.equal(selection?.draft.quote, quote); assert.equal(selection?.found, quote);
      assert.equal(selection?.draft.from, 'user'); assert.equal(selection?.draft.code, code);
    }
    assert.deepEqual(await page.evaluate(() => (window as any).find('My feedback.')), ['My feedback.']);
    assert.deepEqual(await page.evaluate(() => (window as any).find('feedback:')), []);
    await page.screenshot({ path: `/tmp/tether-submitted-${engine.name()}.png` });
    // Theme changes, original React node updates, attachment changes and recycled rows.
    await page.evaluate(() => { document.documentElement.style.setProperty('--colors-foreground', '#202020'); (window as any).display.refresh(); });
    assert.equal(await view.evaluate(node => getComputedStyle(node).color), 'rgb(32, 32, 32)');
    await page.evaluate(wire => (window as any).render(wire.replace('My feedback.', 'Edited feedback.'), { images: [] }), wire);
    await page.waitForFunction(() => document.querySelector('[data-tether-submitted]')?.textContent?.includes('Edited feedback.'));
    assert.equal(await view.count(), 1);
    assert.equal(await page.getByRole('button', { name: 'composer.attachments.openImage' }).count(), 0);
    const malformed = `${wire}\n<chat-selection>\n broken`;
    await page.evaluate(text => (window as any).render(text), malformed);
    await page.waitForFunction(() => !document.querySelector('[data-tether-submitted]'));
    assert.equal(await page.locator('[data-message-text]').textContent(), malformed);
    assert.equal(await page.locator('[data-message-text]').isVisible(), true);
    await page.evaluate(() => (window as any).render('Ordinary message'));
    await page.waitForFunction(() => document.querySelector('[data-message-text]')?.textContent === 'Ordinary message');
    await page.evaluate(wire => (window as any).render(wire), wire); await view.waitFor();
    await page.evaluate(() => (window as any).display.dispose());
    assert.equal(await view.count(), 0);
    assert.equal(await page.locator('[data-message-text]').isVisible(), true);
    assert.equal(await page.locator('[data-message-text]').getAttribute('aria-hidden'), null);
    assert.equal(await page.locator('[data-message-text]').textContent(), wire);
    await page.evaluate(() => { const w = window as any; w.display = w.start(); }); await view.waitFor();
    // Paseo 0.18.2 shows a sent queued batch with Tether's carrier; only that exact carrier is hidden.
    const carrier = { type: 'text', mimeType: 'text/plain', text: '', contextKind: 'chat_history', id: 'tether-annotation-batch:shown' };
    const others = [{ type: 'uploaded_file', name: 'notes.txt' }, { ...carrier, id: 'tether-annotation-batch:titled', title: 'Lookalike' }, { ...carrier, id: 'fork-history' }, { ...carrier, text: 'history', id: 'tether-annotation-batch:text' }];
    const pill = (name: string) => page.getByText(name, { exact: true });
    for (const remount of [false, true]) {
      await page.evaluate(({ wire, attachments, remount }) => { const w = window as any; if (remount) w.remount(); w.render(wire, { attachments }); }, { wire, attachments: [others[0], carrier, ...others.slice(1)], remount });
      await page.waitForFunction(() => document.querySelector('[data-tether-batch-carrier]'));
      assert.equal(await pill('tether-annotation-batch:shown').isVisible(), false);
      for (const name of ['notes.txt', 'Lookalike', 'fork-history', 'tether-annotation-batch:text']) assert.equal(await pill(name).isVisible(), true, name);
    }
    // A real attachment that later takes the carrier's index shows.
    await page.evaluate(({ wire, others }) => (window as any).render(wire, { attachments: others }), { wire, others });
    await page.waitForFunction(() => !document.querySelector('[data-tether-batch-carrier]'));
    for (const name of ['notes.txt', 'Lookalike', 'fork-history', 'tether-annotation-batch:text']) assert.equal(await pill(name).isVisible(), true, name);
    // If pill keys stop matching the attachment indices, nothing is hidden.
    await page.evaluate(({ wire, attachments }) => { const w = window as any; w.filterAttachments = (a: any) => a.name !== 'notes.txt'; w.render(wire, { attachments }); }, { wire, attachments: [others[0], carrier, others[2]] });
    await page.waitForFunction(() => document.body.textContent!.includes('fork-history') && !document.body.textContent!.includes('notes.txt'));
    await page.evaluate(() => (window as any).display.refresh());
    assert.equal(await page.locator('[data-tether-batch-carrier]').count(), 0);
    for (const name of ['tether-annotation-batch:shown', 'fork-history']) assert.equal(await pill(name).isVisible(), true, name);
    await page.evaluate(() => { delete (window as any).filterAttachments; });
    // A carrier alone hides its whole attachment row.
    await page.evaluate(({ wire, carrier }) => (window as any).render(wire, { attachments: [carrier] }), { wire, carrier });
    await page.waitForFunction(() => document.querySelectorAll('[data-tether-batch-carrier]').length === 2);
    // Fail open: a row without React internals is left alone.
    await page.evaluate(() => { const row = document.createElement('div'); row.dataset.testid = 'user-message'; row.id = 'plain-row'; document.querySelector('[data-testid="agent-chat-scroll"]')!.append(row); (window as any).display.refresh(); row.remove(); });
    await page.evaluate(() => (window as any).display.dispose());
    assert.equal(await page.locator('[data-tether-batch-carrier]').count(), 0);
    assert.equal(await pill('tether-annotation-batch:shown').isVisible(), true);
    await page.evaluate(() => { const w = window as any; w.display = w.start(); }); await view.waitFor();
    await page.evaluate(() => (window as any).unmount());
    await page.waitForFunction(() => !document.querySelector('[data-tether-submitted]'));
    await page.evaluate(() => (window as any).display.dispose());
    assert.deepEqual(errors, []);
    console.log(`${engine.name()}: submitted annotations passed native UserMessage rerenders, attachment controls, whole-message copy/rewind, batch carrier hidden across remount and restored on teardown, selection, code attribution, anchors, find, malformed fallback, theme and teardown checks.`);
  } finally { await browser.close(); }
}
