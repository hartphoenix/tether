import { expect, test } from "bun:test";
import { EditorState, TextSelection } from "@milkdown/kit/prose/state";
import { Schema } from "@milkdown/kit/prose/model";
import { JSDOM } from "jsdom";
import {
  actorColor,
  annotationUiPluginKey,
  captureAnchor,
  createAnnotationDecorations,
  createAnnotationUi,
  projectDocument,
  resolveAnchor,
  registerDocumentRevision,
  type AnnotationThread,
  type AnnotationAnchor,
} from "../src/web/annotations-ui";

const bodyRevision = "sha256:" + "0".repeat(64);

function anchor(exact: string, values: Partial<AnnotationAnchor> = {}): AnnotationAnchor {
  return {
    exact,
    prefix: "",
    suffix: "",
    projectionStart: 999,
    projectionEnd: 999 + exact.length,
    bodyRevision,
    ...values,
  };
}

function installDom(): Window & typeof globalThis {
  const dom = new JSDOM("<!doctype html><body></body>", { url: "http://localhost", pretendToBeVisual: true });
  const nextWindow = dom.window as unknown as Window & typeof globalThis;
  Object.defineProperty(nextWindow.navigator, "hardwareConcurrency", { value: 2 });
  Object.assign(globalThis, {
    window: nextWindow,
    document: nextWindow.document,
    navigator: nextWindow.navigator,
    Node: nextWindow.Node,
    Element: nextWindow.Element,
    HTMLElement: nextWindow.HTMLElement,
    Event: nextWindow.Event,
    SVGElement: nextWindow.SVGElement,
    CSS: nextWindow.CSS,
    MutationObserver: nextWindow.MutationObserver,
    getComputedStyle: nextWindow.getComputedStyle,
  });
  return nextWindow;
}

function testSchema(): Schema {
  return new Schema({
    nodes: {
      doc: { content: "block+" },
      paragraph: { content: "inline*", group: "block" },
      hardbreak: { inline: true, group: "inline", atom: true, attrs: { isInline: { default: false } } },
      text: { group: "inline" },
    },
  });
}

function documentWith(...paragraphs: string[]) {
  const schema = testSchema();
  return {
    schema,
    doc: schema.node("doc", null, paragraphs.map((text) => schema.node("paragraph", null, schema.text(text)))),
  };
}

function thread(overrides: Partial<AnnotationThread> = {}): AnnotationThread {
  return {
    id: "c-1",
    actor: "hart",
    createdAt: "2026-08-28T12:00:00.000Z",
    body: "Clarify this.",
    anchor: anchor("alpha", { suffix: " beta", projectionStart: 0, projectionEnd: 5 }),
    ...overrides,
  };
}

test("projects block text and resolves an anchor to ProseMirror ranges", () => {
  const { doc } = documentWith("alpha beta", "gamma");
  expect(projectDocument(doc).projection).toBe("alpha beta\ngamma");
  expect(resolveAnchor(doc, thread().anchor)).toEqual({
    start: 0,
    end: 5,
    ranges: [{ from: 1, to: 6 }],
  });
  expect(resolveAnchor(doc, anchor("beta", { prefix: "alpha ", suffix: "\ngamma" }))).toEqual({
    start: 6,
    end: 10,
    ranges: [{ from: 7, to: 11 }],
  });
});

test("includes a soft break in the quoted text and highlight ranges", () => {
  const schema = testSchema();
  const doc = schema.node("doc", null, [schema.node("paragraph", null, [
    schema.text("serious"),
    schema.node("hardbreak", { isInline: true }),
    schema.text("product"),
  ])]);
  expect(projectDocument(doc).projection).toBe("serious product");
  expect(resolveAnchor(doc, anchor("serious product", { projectionStart: 0, projectionEnd: 15 }))).toEqual({
    start: 0,
    end: 15,
    ranges: [{ from: 1, to: 8 }, { from: 8, to: 9 }, { from: 9, to: 16 }],
  });
});

test("captures code-block text through the canonical annotation projection", () => {
  const schema = new Schema({
    nodes: {
      doc: { content: "block+" },
      code_block: { content: "text*", group: "block", code: true },
      text: {},
    },
  });
  const doc = schema.node("doc", null, schema.node("code_block", null, schema.text("const value = 1;")));
  const state = EditorState.create({ schema, doc, selection: TextSelection.create(doc, 1, 6) });
  const captured = captureAnchor({ state } as unknown as import("@milkdown/kit/prose/view").EditorView, bodyRevision);

  expect(captured?.exact).toBe("const");
  expect(captured?.bodyRevision).toBe(bodyRevision);
});

test("ambiguous exact quotes become unresolved instead of attaching arbitrarily", () => {
  const { doc } = documentWith("same passage", "same passage");
  expect(resolveAnchor(doc, anchor("same passage"))).toBeNull();
  expect(createAnnotationDecorations(doc, [thread({ anchor: anchor("same passage") })]).find()).toHaveLength(0);
});

test("actor colors are deterministic and decorations carry thread identity", () => {
  const { doc } = documentWith("alpha beta");
  expect(actorColor("hart")).toBe(actorColor("hart"));
  expect(actorColor("hart")).not.toBe(actorColor("assistant"));
  const decorations = createAnnotationDecorations(doc, [thread()]).find();
  expect(decorations).toHaveLength(2);
  const highlight = decorations.find((decoration) => decoration.spec.annotationId === "c-1")!;
  expect(highlight.from).toBe(1);
  expect(highlight.to).toBe(6);
});

test("the rail orders threads, isolates orphans, and exposes resolve/reply controls", async () => {
  installDom();
  const root = document.createElement("div");
  document.body.append(root);
  let resolved = "";
  let replyBody = "";
  let pending = -1;
  const ui = createAnnotationUi({
    root,
    localActor: "hart",
    onPendingCountChange: (count) => { pending = count; },
    onResolve: (value) => { resolved = value.id; },
    onReply: ({ body }) => { replyBody = body; },
  });
  ui.setState({
    threads: [
      thread({
        id: "c-late",
        anchor: anchor("later", { projectionStart: 10, projectionEnd: 15 }),
        replies: [{ id: "r-agent", actor: "assistant", createdAt: "2026-08-28T12:05:00.000Z", body: "Choose a direction." }],
      }),
      thread({ id: "c-orphan", orphaned: true }),
      thread({ id: "c-resolved", resolved: true }),
    ],
  });
  expect(pending).toBe(1);
  expect(root.querySelector('[data-thread-id="c-late"]')).not.toBeNull();
  expect(root.querySelector('[data-thread-id="c-late"] .wm-thread-status')?.textContent).toBe("Open");
  expect(root.querySelector('[data-thread-id="c-late"] .wm-thread-excerpt')?.textContent).toBe("Choose a direction.");
  expect(root.querySelector(".wm-orphan-group [data-thread-id=\"c-orphan\"]")).not.toBeNull();
  expect(root.querySelector('[data-thread-id="c-orphan"] .wm-thread-location')?.textContent).toBe("Orphaned");
  expect(root.querySelector('[data-thread-id="c-orphan"] .wm-thread-status')?.textContent).toBe("Open");
  root.querySelector<HTMLButtonElement>('[data-thread-id="c-orphan"] .wm-thread-summary')!.click();
  expect(document.querySelector(".wm-thread-card.is-active .wm-annotation-reply-form")).not.toBeNull();
  expect(root.querySelector('[data-thread-id="c-resolved"]')).toBeNull();
  const filter = root.querySelector<HTMLButtonElement>(".wm-thread-filter")!;
  expect(filter.getAttribute("aria-label")).toBe("Filter threads");
  expect(filter.getAttribute("aria-pressed")).toBe("false");
  filter.click();
  root.querySelector<HTMLButtonElement>('[data-filter="all"]')!.click();
  expect(root.querySelector(".wm-thread-filter")!.getAttribute("aria-pressed")).toBe("true");
  expect(root.querySelector('[data-thread-id="c-resolved"]')).not.toBeNull();
  expect(root.querySelector('[data-thread-id="c-resolved"] .wm-thread-status')?.textContent).toBe("Resolved");
  const summary = root.querySelector<HTMLButtonElement>('[data-thread-id="c-late"] .wm-thread-summary')!;
  summary.click();
  const details = document.querySelector<HTMLElement>(".wm-thread-card.is-active .wm-thread-details")!;
  expect(details.hidden).toBe(false);
  details.querySelector<HTMLButtonElement>(".wm-button-secondary")!.click();
  expect(resolved).toBe("c-late");
  const reply = details.querySelector<HTMLTextAreaElement>(".wm-annotation-reply-form textarea")!;
  reply.value = "Done.";
  details.querySelector<HTMLFormElement>(".wm-annotation-reply-form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  await Promise.resolve();
  expect(replyBody).toBe("Done.");
  expect(details.querySelector(".wm-inline-edit")).toBeNull();
  expect(document.querySelector(".wm-thread-popover")).toBeNull();
  ui.destroy();
  expect(root.querySelector(".wm-annotation-rail")).toBeNull();
});

test("received canvas threads open and expand the drawer, and closing it deselects", () => {
  installDom();
  const root = document.createElement("div");
  const editorRoot = document.createElement("main");
  const trigger = document.createElement("button");
  editorRoot.append(trigger);
  document.body.append(editorRoot, root);
  const railStates: boolean[] = [];
  const ui = createAnnotationUi({ root, editorRoot, onRailOpenChange: (open) => railStates.push(open) });
  ui.setState({ threads: [thread()] });

  ui.setRailOpen(true);
  root.querySelector<HTMLButtonElement>(".wm-thread-summary")!.click();
  expect(root.querySelector<HTMLElement>(".wm-thread-details")!.hidden).toBe(false);
  expect(document.querySelector(".wm-thread-popover")).toBeNull();

  const hide = root.querySelector<HTMLButtonElement>(".wm-hide-threads")!;
  expect(hide.title).toBe("Hide threads");
  expect(hide.textContent).toBe("");
  hide.click();
  expect(ui.isRailOpen()).toBe(false);
  expect(root.querySelector<HTMLElement>(".wm-annotation-rail")!.hidden).toBe(true);
  expect(railStates).toEqual([true, false]);
  ui.openThread("c-1", trigger);
  expect(ui.isRailOpen()).toBe(true);
  expect(document.querySelector('.wm-thread-popover')).toBeNull();
  expect(root.querySelector('.wm-thread-card.is-active')?.getAttribute('data-thread-id')).toBe('c-1');
  hide.click();
  expect(root.querySelector('.wm-thread-card.is-active')).toBeNull();
  ui.destroy();
});

test("batch selection resolves and reopens only selected threads in the applicable state", async () => {
  installDom();
  const root = document.createElement("div");
  document.body.append(root);
  const resolved: string[] = [], reopened: string[] = [];
  const ui = createAnnotationUi({ root, localActor: "hart", onResolve: value => { resolved.push(value.id); }, onReopen: value => { reopened.push(value.id); } });
  ui.setState({ threads: [thread({ id: "c-1" }), thread({ id: "c-2" }), thread({ id: "c-3", resolved: true })] });
  ui.setRailOpen(true);
  const click = (selector: string) => root.querySelector<HTMLInputElement>(selector)!.click();
  const bar = root.querySelector<HTMLElement>(".wm-thread-batch-bar")!;
  const actions = bar.querySelectorAll<HTMLButtonElement>('button');
  click('.wm-thread-batch');
  expect(bar.hidden).toBe(false);
  expect(actions[0]!.disabled).toBe(true);
  click('[data-thread-id="c-1"] .wm-thread-select');
  expect(root.querySelector<HTMLInputElement>('.wm-select-all')!.indeterminate).toBe(true);
  click('.wm-select-all');
  expect(bar.textContent).toContain('2 selected');
  click('.wm-select-all');
  expect(bar.textContent).toContain('0 selected');
  click('[data-thread-id="c-1"] .wm-thread-select');
  actions[0]!.click();
  await Promise.resolve();
  expect(resolved).toEqual(['c-1']);
  expect(bar.hidden).toBe(true);

  click('.wm-thread-filter');
  click('[data-filter="all"]');
  click('.wm-thread-batch');
  click('.wm-select-all');
  expect(bar.textContent).toContain('3 selected');
  actions[1]!.click();
  await Promise.resolve();
  expect(reopened).toEqual(['c-3']);
  expect(resolved).toEqual(['c-1']);
  click('.wm-thread-batch');
  click('[data-thread-id="c-2"] .wm-thread-select');
  ui.setRailOpen(false);
  expect(bar.hidden).toBe(true);
  expect(root.querySelector<HTMLInputElement>('[data-thread-id="c-2"] .wm-thread-select')!.checked).toBe(false);
  expect(root.querySelector('[data-thread-id="c-3"]')).toBeNull();
  ui.destroy();
});

test("thread filters search replies, authors and anchors, reset on close, and control canvas resolution independently", () => {
  installDom();
  const root = document.createElement('div'); document.body.append(root);
  let canvas: readonly AnnotationThread[] = [];
  const ui = createAnnotationUi({ root, localActor: 'hart', onVisibleThreadsChange: threads => { canvas = threads; } });
  ui.setState({ threads: [thread({ id: 'own', actor: 'hart', body: 'My note' }),
    thread({ id: 'new', actor: 'assistant', body: 'Question', replies: [{ id: 'reply', actor: 'assistant', body: 'Zebra detail', createdAt: '' }] }),
    thread({ id: 'resolved', resolved: true, body: 'Finished' }), thread({ id: 'deleted', deleted: true })] });
  ui.setRailOpen(true);
  const click = (selector: string) => root.querySelector<HTMLButtonElement>(selector)!.click();
  const ids = () => [...root.querySelectorAll<HTMLElement>('.wm-thread-card')].map(card => card.dataset.threadId).sort();
  expect(ids()).toEqual(['new', 'own']);
  click('.wm-thread-filter');
  expect(ids()).toEqual(['new', 'own']);
  expect([...root.querySelectorAll('.wm-thread-filter-states button')].map(button => button.textContent)).toEqual(['Open', 'Resolved', 'All']);
  expect(root.querySelector('[data-filter="open"]')!.getAttribute('aria-pressed')).toBe('true');
  click('[data-filter="all"]');
  expect(ids()).toEqual(['new', 'own', 'resolved']);
  const search = root.querySelector<HTMLInputElement>('.wm-thread-filters input')!;
  const query = (value: string) => { search.value = value; search.dispatchEvent(new Event('input')); };
  query('zEbRa'); expect(ids()).toEqual(['new']);
  expect(canvas.map(thread => thread.id)).toEqual(['own', 'new', 'resolved']);
  query('assistant'); expect(ids()).toEqual(['new']);
  click('[aria-label="Clear filter"]'); expect(search.value).toBe('');
  click('[data-filter="open"]'); expect(ids()).toEqual(['new', 'own']);
  click('[data-filter="resolved"]'); expect(ids()).toEqual(['resolved']);
  expect(canvas.some(thread => thread.resolved)).toBe(true);
  query('no matches'); expect(ids()).toEqual([]);
  expect(root.querySelector('.wm-empty-comments')!.textContent).toBe('No threads match.');
  click('.wm-thread-filter'); expect(ids()).toEqual(['new', 'own']);
  expect(canvas.some(thread => thread.resolved)).toBe(false);
  click('.wm-thread-filter'); expect(search.value).toBe(''); expect(ids()).toEqual(['new', 'own']);
  expect(root.querySelector('[data-filter="open"]')!.getAttribute('aria-pressed')).toBe('true');
  ui.openThread('new');
  const reply = root.querySelector<HTMLTextAreaElement>('[data-thread-id="new"] .wm-annotation-reply-form textarea')!;
  reply.value = 'Keep this unfinished reply';
  query('no matches');
  ui.openThread('new');
  expect(root.querySelector<HTMLTextAreaElement>('[data-thread-id="new"] .wm-annotation-reply-form textarea')!.value).toBe('Keep this unfinished reply');
  expect(search.value).toBe(''); expect(ids()).toEqual(['new', 'own']);
  expect(root.querySelector('[data-filter="open"]')!.getAttribute('aria-pressed')).toBe('true');
  expect(root.querySelector('.wm-thread-card.is-active')!.getAttribute('data-thread-id')).toBe('new');
  ui.openThread('resolved');
  expect(ids()).toHaveLength(3); expect(canvas.some(thread => thread.resolved)).toBe(true);
  ui.destroy();
});

test("annotation refresh does not reopen a thread after hiding the drawer", () => {
  installDom();
  const root = document.createElement('div');
  document.body.append(root);
  const ui = createAnnotationUi({ root });
  ui.setState({ threads: [thread()] });
  ui.setRailOpen(true);
  ui.openThread('c-1');
  ui.setRailOpen(false);
  ui.setState({ threads: [thread({ body: 'Updated remotely.' })] });
  expect(document.querySelector('.wm-thread-popover')).toBeNull();
  ui.openThread('c-1');
  ui.setState({ threads: [thread({ body: 'Updated again.' })] });
  expect(root.querySelector('.wm-thread-card.is-active')?.textContent).toContain('Updated again.');
  ui.destroy();
});

test("removing an active thread leaves its next visible neighbor collapsed", () => {
  installDom();
  const root = document.createElement('div');
  document.body.append(root);
  const ui = createAnnotationUi({ root });
  const first = thread();
  const next = thread({ id: 'c-2', createdAt: '2026-08-28T12:01:00.000Z' });
  ui.setState({ threads: [first, next] });
  ui.setRailOpen(true);
  ui.openThread('c-1');
  ui.setState({ threads: [{ ...first, resolved: true }, next] });
  expect(root.querySelector('[data-thread-id="c-1"]')).toBeNull();
  expect(root.querySelector('[data-thread-id="c-2"] .wm-thread-summary')?.getAttribute('aria-expanded')).toBe('false');
  ui.setState({ threads: [{ ...first, resolved: true }, { ...next, deleted: true }] });
  expect(root.querySelector('.wm-thread-card')).toBeNull();
  ui.destroy();
});

test("opening a thread expands the drawer without scrolling or selecting document text", () => {
  installDom();
  const root = document.createElement("div");
  const editorRoot = document.createElement("main");
  const highlight = document.createElement("span");
  highlight.dataset.wmAnnotationId = "c-1";
  editorRoot.append(highlight);
  document.body.append(editorRoot, root);
  let scrolled = 0;
  highlight.scrollIntoView = () => { scrolled += 1; };
  const { schema, doc } = documentWith("alpha beta");
  let editorState = EditorState.create({ schema, doc });
  const view = {
    get state() { return editorState; },
    dom: editorRoot,
    dispatch(transaction: Parameters<typeof editorState.apply>[0]) { editorState = editorState.apply(transaction); },
  } as unknown as import("@milkdown/kit/prose/view").EditorView;
  const initialSelection = editorState.selection;
  const ui = createAnnotationUi({ root, editorRoot, getEditorView: () => view });
  ui.setState({ threads: [thread()] });
  ui.openThread("c-1", highlight);
  expect(scrolled).toBe(0);
  expect(ui.isRailOpen()).toBe(true);
  expect(editorState.selection.eq(initialSelection)).toBe(true);
  ui.destroy();
});

test("comment composer validates and submits a supplied anchor", async () => {
  installDom();
  const root = document.createElement("div");
  document.body.append(root);
  let draft: { body: string; exact: string } | null = null;
  const ui = createAnnotationUi({
    root,
    onCreateComment: ({ body, anchor }) => { draft = { body, exact: anchor.exact }; },
  });
  ui.openCommentComposer(anchor("selected", { projectionStart: 1, projectionEnd: 9 }));
  const form = document.querySelector<HTMLFormElement>(".wm-annotation-form")!;
  form.querySelector<HTMLTextAreaElement>("textarea")!.value = "Please revise.";
  form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  await Promise.resolve();
  expect(draft as { body: string; exact: string } | null).toEqual({ body: "Please revise.", exact: "selected" });
  ui.destroy();
});

test("the plugin updates decorations from metadata without changing the document", () => {
  installDom();
  const { schema, doc } = documentWith("alpha beta");
  const ui = createAnnotationUi({ root: document.createElement("div") });
  const state = EditorState.create({ schema, doc, plugins: [ui.plugin] });
  const next = state.apply(state.tr.setMeta(annotationUiPluginKey, { threads: [thread()] }));
  expect(next.doc.eq(state.doc)).toBe(true);
  expect(annotationUiPluginKey.getState(next)?.decorations.find()).toHaveLength(2);
  ui.destroy();
});

test('composer highlights immediately, survives edits and failed saves, and hands off to the saved thread', async () => {
  const win = installDom();
  const root = document.createElement('div');
  const editorRoot = document.createElement('div');
  document.body.append(root, editorRoot);
  const { schema, doc } = documentWith('alpha beta');
  let failSave = true;
  let finishSave: (() => void) | undefined;
  const ui = createAnnotationUi({ root, editorRoot, onCreateComment: async ({ body, anchor }) => {
    if (failSave) throw new Error('Try again');
    await new Promise<void>(resolve => { finishSave = resolve; });
    ui.setState({ threads: [{ ...thread(), body, anchor }] });
  } });
  let state = EditorState.create({ schema, doc, plugins: [ui.plugin], selection: TextSelection.create(doc, 1, 6) });
  const view = {
    get state() { return state; }, dom: editorRoot,
    coordsAtPos: () => ({ left: 0, right: 10, top: 0, bottom: 20 }),
    dispatch(transaction: Parameters<typeof state.apply>[0]) { state = state.apply(transaction); },
  } as unknown as import('@milkdown/kit/prose/view').EditorView;
  ui.attachEditorView(view);
  const decorations = () => annotationUiPluginKey.getState(state)!.decorations.find();
  const drafts = () => decorations().filter(decoration => decoration.spec.draft);
  const form = () => document.querySelector<HTMLFormElement>('.wm-annotation-form')!;
  const cancel = () => form().querySelector<HTMLButtonElement>('button[type=button]')!.click();
  const submit = () => {
    form().querySelector('textarea')!.value = 'Please revise';
    form().dispatchEvent(new win.Event('submit', { bubbles: true, cancelable: true }));
  };
  const settle = () => new Promise(resolve => setTimeout(resolve, 0));

  ui.openCommentComposer();
  expect(drafts().map(({ from, to }) => [from, to])).toEqual([[1, 6]]);
  expect(decorations()).toHaveLength(1); // No count badge or persisted thread.
  expect(annotationUiPluginKey.getState(state)!.threads).toHaveLength(0);
  expect(state.doc.eq(doc)).toBe(true);
  view.dispatch(state.tr.setSelection(TextSelection.create(state.doc, 6)));
  ui.setState({ threads: [] });
  expect(drafts()).toHaveLength(1);
  view.dispatch(state.tr.insertText('prefix ', 1));
  expect(drafts().map(({ from, to }) => [from, to])).toEqual([[8, 13]]);
  cancel();
  expect(decorations()).toHaveLength(0);

  const selected = anchor('alpha', { projectionStart: 7, projectionEnd: 12 });
  ui.openCommentComposer(selected);
  submit();
  await settle();
  expect(form().textContent).toContain('Try again');
  expect(drafts()).toHaveLength(1);
  failSave = false;
  submit();
  expect(drafts()).toHaveLength(1); // Keep the highlight throughout the request.
  finishSave!();
  await settle();
  expect(document.querySelector('.wm-annotation-form')).toBeNull();
  expect(drafts()).toHaveLength(0);
  expect(decorations()).toHaveLength(2); // Saved highlight and count badge.

  // Starting another comment cannot replace a dirty field, including during save.
  ui.openCommentComposer(selected);
  submit();
  const saving = form();
  ui.openCommentComposer(anchor('beta', { projectionStart: 13, projectionEnd: 17 }));
  expect(form()).toBe(saving);
  finishSave!();
  await settle();
  expect(form()).toBeNull();
  ui.openCommentComposer(anchor('beta', { projectionStart: 13, projectionEnd: 17 }));
  expect(form()).not.toBeNull();
  expect(drafts().map(({ from, to }) => [from, to])).toEqual([[14, 18]]);
  cancel();
  expect(decorations()).toHaveLength(2);
  ui.openCommentComposer(selected);
  ui.destroy();
  expect(drafts()).toHaveLength(0);
  expect(decorations()).toHaveLength(2);
});

test("ordinary footnote references open a read-only popover", () => {
  const nextWindow = installDom();
  const mount = document.createElement("div");
  const editorRoot = document.createElement("div");
  editorRoot.innerHTML = '<sup data-type="footnote_reference" data-label="calibration">calibration</sup><dl data-type="footnote_definition" data-label="calibration"><dt>calibration</dt><dd><p>calibration belongs in this note.<button class="wm-annotation-count">6</button></p></dd></dl>';
  document.body.append(mount, editorRoot);
  const ui = createAnnotationUi({ root: mount, editorRoot });
  const reference = editorRoot.querySelector<HTMLElement>("sup")!;
  reference.getBoundingClientRect = () => ({ left: 40, right: 60, top: 50, bottom: 70, width: 20, height: 20 } as DOMRect);
  reference.dispatchEvent(new nextWindow.MouseEvent("click", { bubbles: true, cancelable: true }));
  expect(document.querySelector(".wm-footnote-label")?.textContent).toBe("Footnote calibration");
  expect(document.querySelector(".wm-footnote-body")?.textContent).toBe("calibration belongs in this note.");
  ui.closeFootnotePopover();
  expect(document.querySelector(".wm-footnote-popover")).toBeNull();
  ui.destroy();
});

test('footnote handles return to their first matching reference by click or Enter', () => {
  const win = installDom();
  const mount = document.createElement('div');
  const editorRoot = document.createElement('div');
  editorRoot.innerHTML = '<sup data-type="footnote_reference" data-label="other">1</sup><sup data-type="footnote_reference" data-label="NOTE">2</sup><sup data-type="footnote_reference" data-label="note">2</sup><dl data-type="footnote_definition" data-label="note"><dt>2</dt><dd>Body</dd></dl>';
  document.body.append(mount, editorRoot);
  const calls: ScrollIntoViewOptions[] = [];
  editorRoot.querySelectorAll<HTMLElement>('sup').forEach((node, i) => {
    node.scrollIntoView = options => { expect(i).toBe(1); calls.push(options as ScrollIntoViewOptions); };
  });
  const ui = createAnnotationUi({ root: mount, editorRoot });
  const handle = editorRoot.querySelector<HTMLElement>('dt')!;
  editorRoot.querySelector<HTMLElement>('dd')!.click();
  expect(calls).toHaveLength(0);
  handle.click();
  handle.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  expect(calls).toEqual([{ behavior: 'smooth', block: 'center' }, { behavior: 'smooth', block: 'center' }]);
  ui.destroy();
  handle.click();
  expect(calls).toHaveLength(2);
});

test('conversation authors carry timestamp titles and dots', () => {
  installDom();
  const root = document.createElement('div'); document.body.append(root);
  const ui = createAnnotationUi({root});
  ui.setState({threads:[thread({actor:'hart', replies:[{id:'r-1',actor:'assistant',createdAt:'2026-08-28T12:05:00.000Z',body:'First line\nSecond line'}]})]});
  root.querySelector<HTMLButtonElement>('.wm-thread-summary')!.click();
  const details = document.querySelector('.wm-thread-card.is-active .wm-thread-details')!;
  expect([...details.querySelectorAll('.wm-message-author')].map(n=>n.textContent)).toEqual(['hart','assistant']);
  expect(details.querySelectorAll('time')).toHaveLength(0);
  expect(details.querySelectorAll('.wm-message-author[title]')).toHaveLength(2);
  expect(details.querySelectorAll('.tether-author-dot')).toHaveLength(2);
  expect(details.querySelector('.wm-thread-reply .wm-thread-body')!.textContent).toBe('First line\nSecond line');
  const actions = details.querySelector('.wm-annotation-reply-form .wm-annotation-actions')!;
  expect([...actions.querySelectorAll('button')].map(n=>n.textContent)).toEqual(['Resolve','Cancel','Reply']);
  ui.destroy();
});

test('reply and edit submission preserve leading, trailing, and internal whitespace', async () => {
  installDom();
  const root = document.createElement('div'); document.body.append(root);
  let replied = '', edited = '';
  const ui = createAnnotationUi({root,onReply:({body})=>{replied=body;},onEdit:({body})=>{edited=body;}});
  ui.setState({threads:[thread({ actor: 'human', unreceived: true })]}); root.querySelector<HTMLButtonElement>('.wm-thread-summary')!.click();
  const details = document.querySelector('.wm-thread-card.is-active .wm-thread-details')!;
  const value = '  first\n\n\tsecond\n';
  const form = details.querySelector<HTMLFormElement>('.wm-annotation-reply-form')!;
  form.querySelector('textarea')!.value=value; form.dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}));
  expect(replied).toBe(value);
  details.querySelector<HTMLButtonElement>('.wm-inline-edit')!.click();
  const editable = details.querySelector('.wm-editable-annotation')!;
  editable.querySelector('textarea')!.value=value; editable.querySelector<HTMLButtonElement>('.wm-button-primary')!.click();
  expect(edited).toBe(value); ui.destroy();
});

test('duplicate draft stays on the selected occurrence through edits and submits its updated position', async () => {
  const win = installDom();
  const passage = 'x'.repeat(80) + 'target' + 'y'.repeat(80);
  const { doc } = documentWith(passage, passage);
  const root = document.createElement('div');
  const editorRoot = document.createElement('div');
  document.body.append(root, editorRoot);
  let submitted: AnnotationAnchor | undefined;
  let notice = '';
  const ui = createAnnotationUi({ root, editorRoot,
    onCreateComment: draft => { submitted = draft.anchor; }, onNotice: message => { notice = message; } });
  const from = passage.length + 83;
  let state = EditorState.create({ doc, selection: TextSelection.create(doc, from, from + 6), plugins: [ui.plugin] });
  const view = { get state() { return state; }, dom: editorRoot,
    dispatch(tr: Parameters<typeof state.apply>[0]) { state = state.apply(tr); },
    coordsAtPos: () => ({ left: 100, right: 100, top: 300, bottom: 320 }),
  } as unknown as import('@milkdown/kit/prose/view').EditorView;
  ui.attachEditorView(view);
  const original = captureAnchor(view)!;
  const stored = JSON.parse(JSON.stringify(original));
  expect(resolveAnchor(doc, stored)).toBeNull();
  registerDocumentRevision(doc, bodyRevision);
  expect(resolveAnchor(doc, stored)?.ranges).toEqual([{ from, to: from + 6 }]);
  ui.openCommentComposer(original);
  const drafts = () => annotationUiPluginKey.getState(state)!.decorations.find().filter(d => d.spec.draft);
  expect(drafts().map(d => d.from)).toEqual([from]);
  expect(document.querySelector<HTMLElement>('.wm-annotation-composer')!.style.top).toBe('328px');
  view.dispatch(state.tr.insertText('before ', 1));
  expect(resolveAnchor(state.doc, stored)).toBeNull(); // The old revision never applies to the edited snapshot.
  ui.setState({ threads: [] }); // A review refresh must preserve mapped positions.
  expect(drafts().map(d => d.from)).toEqual([from + 7]);
  const form = document.querySelector<HTMLFormElement>('.wm-annotation-form')!;
  form.querySelector('textarea')!.value = 'Comment';
  form.dispatchEvent(new win.Event('submit', { bubbles: true, cancelable: true }));
  expect(submitted?.projectionStart).toBe(original.projectionStart + 7);
  expect(submitted?.exact).toBe('target');
  await new Promise(resolve => setTimeout(resolve, 0));
  ui.openCommentComposer(stored);
  expect(notice).toContain('Couldn’t locate');
  expect(document.querySelector('.wm-annotation-composer')).toBeNull();
  view.dispatch(state.tr.setSelection(TextSelection.create(state.doc, from + 7, from + 13)));
  ui.openCommentComposer();
  view.dispatch(state.tr.delete(from + 7, from + 13));
  expect(drafts()).toHaveLength(0);
  const deletedForm = document.querySelector<HTMLFormElement>('.wm-annotation-form')!;
  deletedForm.querySelector('textarea')!.value = 'Cannot attach to the other copy';
  submitted = undefined;
  deletedForm.dispatchEvent(new win.Event('submit', { bubbles: true, cancelable: true }));
  await new Promise(resolve => setTimeout(resolve, 0)); // Shared operations report failures asynchronously.
  expect(submitted).toBeUndefined();
  expect(deletedForm.textContent).toContain('Couldn’t locate');
  ui.destroy();
});

test('a completed save verifies only its snapshot, and reopening restores a persisted duplicate anchor', () => {
  const passage = 'before '.repeat(12) + 'target' + ' after'.repeat(12);
  const { doc } = documentWith(passage, passage);
  const from = passage.length + 3 + 'before '.repeat(12).length;
  const state = EditorState.create({ doc, selection: TextSelection.create(doc, from, from + 6) });
  const captured = captureAnchor({ state } as import('@milkdown/kit/prose/view').EditorView, bodyRevision)!;
  const stored = JSON.parse(JSON.stringify(captured));
  const edited = state.apply(state.tr.insertText('new introduction ', 1));
  registerDocumentRevision(doc, bodyRevision); // Save response arrives after the newer edit.
  expect(resolveAnchor(doc, stored)?.ranges).toEqual([{ from, to: from + 6 }]);
  expect(resolveAnchor(edited.doc, stored)).toBeNull();
  const reopened = doc.type.schema.nodeFromJSON(doc.toJSON());
  expect(resolveAnchor(reopened, stored)).toBeNull();
  registerDocumentRevision(reopened, bodyRevision);
  expect(resolveAnchor(reopened, stored)?.ranges).toEqual([{ from, to: from + 6 }]);
  expect(createAnnotationDecorations(reopened, [thread({ anchor: stored })]).find().filter(d => d.spec.annotationId)).toHaveLength(1);
});

test('fresh selections spanning repeated blocks paint every selected block', () => {
  const passage = 'context '.repeat(12);
  const { doc } = documentWith(passage, 'first line', 'second line', passage, passage, 'first line', 'second line', passage);
  const starts: number[] = [];
  doc.descendants((node, pos) => { if (node.isTextblock) starts.push(pos + 1); });
  for (const index of [1, 5]) {
    const state = EditorState.create({ doc, selection: TextSelection.create(doc, starts[index], starts[index + 1] + 11) });
    const selected = captureAnchor({ state } as import('@milkdown/kit/prose/view').EditorView)!;
    expect(resolveAnchor(doc, JSON.parse(JSON.stringify(selected)))).toBeNull();
    expect(createAnnotationDecorations(doc, [], selected).find().map(d => [d.from, d.to])).toEqual([
      [starts[index], starts[index] + 10], [starts[index + 1], starts[index + 1] + 11],
    ]);
  }
});

test('collapsed earlier-wording comments preview the earlier quote', () => {
  installDom();
  const root = document.createElement('div'); document.body.append(root);
  const earlier = 'The earlier plan used the orchard entrance. '.repeat(6);
  const current = 'The current plan uses the greenhouse entrance. '.repeat(6);
  const ui = createAnnotationUi({ root });
  ui.setState({ threads: [thread({ anchor: anchor(current, { before: { exact: earlier, bodyRevision } }) })] });
  ui.openThread('c-1');
  const popover = document.querySelector('.wm-thread-card.is-active')!;
  expect(popover.querySelector('.wm-thread-context summary')?.textContent).toBe('Earlier wording');
  expect(popover.querySelector('.wm-thread-before')?.textContent).toBe(earlier);
  expect(popover.textContent).not.toContain('The current plan');
  expect(popover.querySelectorAll('.wm-annotation-reply-form')).toHaveLength(1);
  ui.destroy();
});

test('agent names and dots open one menu in document, historical and viewer messages', () => {
  const win = installDom();
  const root = document.createElement('div'), viewerRoot = document.createElement('div');
  document.body.append(root, viewerRoot);
  const opened: string[] = [];
  let name = 'Builder';
  const ui = createAnnotationUi({ root, localActor: 'human',
    identity: id => id === 'agent' ? { id, name, kind: 'agent', icon: 'flame', colorSlot: 1 } : undefined,
    onAgentMenu: id => { opened.push(id); },
  });
  const state = { threads: [thread({ actor: 'agent', replies: [
    { id: 'r-1', actor: 'human', body: 'Question', createdAt: '2026-08-28T13:00:00Z' },
    { id: 'r-2', actor: 'agent', body: 'Answer', createdAt: '2026-08-28T14:00:00Z' },
  ] })] };
  const viewer = ui.createVisualDrawer(viewerRoot, () => {});
  try {
    for (const [controller, mount] of [[ui, root], [viewer, viewerRoot]] as const) {
      controller.setState(state);
      controller.setRailOpen(true);
      controller.openThread('c-1');
      const names = mount.querySelectorAll<HTMLElement>('[data-author-id="agent"]');
      expect(names.length).toBeGreaterThanOrEqual(3);
      for (const name of names) {
        expect(name.tabIndex).toBe(0);
        name.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'ContextMenu', bubbles: true }));
        name.querySelector('.tether-author-dot')!.dispatchEvent(new win.MouseEvent('contextmenu', { bubbles: true }));
      }
      const dot = mount.querySelector('.tether-author-dot')!;
      dot.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'F10', shiftKey: true, bubbles: true }));
      expect(mount.querySelector('[data-author-id="human"]')?.hasAttribute('aria-haspopup')).toBe(false);
      expect(opened.splice(0)).toEqual(Array(names.length * 2 + 1).fill('agent'));
    }
    name = 'Renamed viewer agent';
    ui.refreshIdentities();
    for (const mount of [root, viewerRoot]) {
      for (const author of mount.querySelectorAll('[data-author-id="agent"]')) expect(author.textContent).toBe(name);
    }
  } finally { viewer.destroy(); ui.destroy(); }
});

test('unreceived canvas editing preserves drafts on failure and retires on receipt or reply', async () => {
  const win = installDom();
  const root = document.createElement('div');
  const trigger = document.createElement('span');
  document.body.append(root, trigger);
  let current = { ...thread(), actor: 'human', unreceived: true };
  const edits: string[] = [], deletes: string[] = [];
  let fail = true;
  let release: (() => void) | undefined;
  const ui = createAnnotationUi({ root,
    onEdit: async ({ body }) => {
      if (fail) throw new Error('Try again');
      await new Promise<void>(resolve => { release = resolve; });
      edits.push(body); current = { ...current, body }; ui.setState({ threads: [current] });
    },
    onDelete: ({ targetId }) => { deletes.push(targetId); ui.setState({ threads: [] }); },
  });
  const settle = () => new Promise(resolve => setTimeout(resolve, 0));
  const composer = () => document.querySelector<HTMLElement>('.wm-comment-popover');
  const click = (label: string) => [...composer()!.querySelectorAll('button')].find(button => button.textContent === label)!.click();
  const submit = () => composer()!.querySelector('form')!.dispatchEvent(new win.Event('submit', { cancelable: true }));
  ui.setState({ threads: [current] });
  ui.openThread(current.id, trigger);
  expect(ui.isRailOpen()).toBe(false);
  expect(composer()!.querySelector('textarea')!.value).toBe(current.body);
  composer()!.querySelector('textarea')!.value = '  Revised\n\nbody  ';
  submit(); await settle();
  expect(composer()!.textContent).toContain('Try again');
  expect(composer()!.querySelector('textarea')!.value).toBe('  Revised\n\nbody  ');
  fail = false;
  submit(); submit(); // A repeated keyboard/button submit cannot duplicate the mutation.
  release!(); await settle();
  expect(edits).toEqual(['  Revised\n\nbody  ']); expect(composer()).toBeNull();
  ui.openThread(current.id, trigger); click('Delete'); await settle();
  expect(deletes).toEqual([current.id]); expect(composer()).toBeNull();
  for (const received of [{ ...current, unreceived: false }, { ...current, replies: [{ id: 'reply', actor: 'human', body: 'More', createdAt: current.createdAt }] }]) {
    ui.setState({ threads: [current] }); ui.openThread(current.id, trigger);
    expect(composer()).not.toBeNull();
    ui.setState({ threads: [received] }); expect(composer()).toBeNull();
    ui.openThread(current.id, trigger); expect(document.querySelector('.wm-thread-popover')).toBeNull(); expect(ui.isRailOpen()).toBe(true);
  }
  // Drawer cards continue opening inline, even for an unreceived thread.
  ui.setState({ threads: [current] }); ui.setRailOpen(true); ui.openThread(current.id);
  expect(composer()).toBeNull(); expect(root.querySelector('.wm-thread-card.is-active')).not.toBeNull();
  ui.destroy();
});

test('dirty comments survive repeat passage clicks, Escape, click-away, receipt and reply', () => {
  const win = installDom();
  for (const drawer of [false, true]) for (const reply of [false, true]) {
    const root = document.createElement('div'), highlight = document.createElement('span'), badge = document.createElement('button');
    document.body.append(root, highlight, badge);
    const current = thread({ actor: 'human', unreceived: true });
    const edits: string[] = [], selected: string[] = [];
    const ui = createAnnotationUi({ root, onEdit: ({ body }) => { edits.push(body); }, onSelectThread: thread => { selected.push(thread.id); } });
    ui.setState({ threads: [current] });
    ui.setRailOpen(drawer);
    ui.openThread(current.id, highlight);
    const field = document.querySelector<HTMLTextAreaElement>('.wm-comment-popover textarea')!;
    field.value = 'Unsaved revised draft'; field.setSelectionRange(3, 7);
    for (const trigger of [highlight, badge]) {
      ui.openThread(current.id, trigger);
      expect(document.querySelector('.wm-comment-popover textarea')).toBe(field);
      expect(field.value).toBe('Unsaved revised draft');
    }
    field.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    document.body.dispatchEvent(new win.MouseEvent('pointerdown', { bubbles: true }));
    document.body.click();
    expect(field.isConnected).toBe(true);
    expect(field.value).toBe('Unsaved revised draft');
    // Own drawer card, other received/unreceived passages, and a new selection cannot replace the field.
    const other = thread({ id: 'c-2', actor: 'human', unreceived: true });
    const receivedOther = thread({ id: 'c-3', actor: 'agent', unreceived: false });
    ui.setState({ threads: [current, other, receivedOther] });
    ui.openThread(current.id);
    const beforeNavigation = [...selected];
    ui.openThread(other.id, badge);
    ui.openThread(receivedOther.id, highlight);
    ui.openCommentComposer(other.anchor);
    expect(selected).toEqual(beforeNavigation);
    expect(root.querySelector('.wm-thread-card.is-active')?.getAttribute('data-thread-id')).toBe(current.id);
    expect(field.isConnected).toBe(true); expect(field.value).toBe('Unsaved revised draft');
    const received = reply ? { ...current, replies: [{ id: 'r-1', actor: 'human', body: 'Follow-up', createdAt: current.createdAt }] }
      : { ...current, unreceived: false };
    ui.setState({ threads: [received] });
    expect(document.querySelector('.wm-comment-popover')).toBeNull();
    expect(ui.isRailOpen()).toBe(true);
    const surface = root;
    const editor = surface.querySelector<HTMLTextAreaElement>('[data-message-id="c-1"] textarea')!;
    expect(editor.value).toBe('Unsaved revised draft');
    expect([editor.selectionStart, editor.selectionEnd]).toEqual([3, 7]);
    expect(edits).toEqual([]); // Receipt must never silently save.
    ui.setState({ threads: [received] });
    ui.openThread(current.id, badge);
    expect(surface.contains(editor)).toBe(true);
    expect(document.querySelector('.wm-thread-popover')).toBeNull();
    expect(editor.isConnected).toBe(true);
    expect(editor.value).toBe('Unsaved revised draft');
    const save = [...editor.parentElement!.querySelectorAll('button')].find(button => button.textContent === 'Save')!;
    save.click(); expect(edits).toEqual(['Unsaved revised draft']);
    ui.destroy(); root.remove(); highlight.remove(); badge.remove();
  }
  const root = document.createElement('div'); document.body.append(root);
  const ui = createAnnotationUi({ root }); ui.openCommentComposer(thread().anchor);
  const field = document.querySelector<HTMLTextAreaElement>('.wm-comment-popover textarea')!;
  field.value = 'An unsaved new comment';
  field.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  document.body.dispatchEvent(new win.MouseEvent('pointerdown', { bubbles: true })); document.body.click();
  const unreceived = thread({ actor: 'human', unreceived: true });
  const received = thread({ id: 'c-2', actor: 'agent' });
  ui.setState({ threads: [unreceived, received] });
  for (const candidate of [unreceived, received]) for (const trigger of [undefined, root]) ui.openThread(candidate.id, trigger);
  ui.openCommentComposer(received.anchor);
  expect(field.isConnected).toBe(true); expect(field.value).toBe('An unsaved new comment');
  ui.destroy();
});

test('selection clears on completion, Escape and document clicks without discarding drafts or clearing a newer thread', async () => {
  const win = installDom();
  const root = document.createElement('div'), editorRoot = document.createElement('main');
  document.body.append(root, editorRoot);
  let finishReply: () => void = () => {};
  const ui = createAnnotationUi({ root, editorRoot, onReply: () => new Promise<void>(resolve => { finishReply = resolve; }) });
  ui.setState({ threads: [thread(), thread({ id: 'c-2' })] });
  ui.setRailOpen(true);
  const selected = () => root.querySelector('.wm-thread-card.is-active')?.getAttribute('data-thread-id') ?? null;
  const reply = () => {
    const form = root.querySelector<HTMLFormElement>('.wm-thread-card.is-active .wm-annotation-reply-form')!;
    form.querySelector('textarea')!.value = 'A reply';
    form.dispatchEvent(new win.Event('submit', { bubbles: true, cancelable: true }));
  };
  ui.openThread('c-1'); reply(); ui.openThread('c-2');
  finishReply(); await Promise.resolve();
  expect(selected()).toBe('c-2'); // An older completion cannot clear a newer selection.
  reply(); finishReply(); await Promise.resolve(); expect(selected()).toBeNull();
  ui.openThread('c-1');
  const draft = root.querySelector<HTMLTextAreaElement>('.wm-thread-card.is-active textarea')!;
  draft.value = 'Keep this unsent reply';
  draft.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  expect(selected()).toBeNull(); expect(draft.isConnected).toBe(true); expect(draft.value).toBe('Keep this unsent reply');
  ui.openThread('c-1'); editorRoot.click(); expect(selected()).toBeNull();
  ui.openThread('c-1'); ui.setRailOpen(false); expect(selected()).toBeNull();
  ui.destroy();
});

test('same-passage cards stay adjacent and keep independent reply targets after activity', async () => {
  installDom();
  const root = document.createElement('div'); document.body.append(root);
  let repliedTo = '';
  const ui = createAnnotationUi({ root, onReply: ({ thread }) => { repliedTo = thread.id; } });
  const first = thread({ id: 'first', seq: 1 });
  const second = thread({ id: 'second', createdAt: '2026-08-28T12:01:00.000Z', seq: 2 });
  const other = thread({ id: 'other', anchor: anchor('different', { projectionStart: 20, projectionEnd: 29 }) });
  ui.setState({ threads: [first, other, second] });
  ui.openThread('second', document.createElement('span'));
  expect(root.querySelector('.wm-thread-card.is-active')?.getAttribute('data-thread-id')).toBe('first');
  expect(root.querySelectorAll('.wm-thread-card.is-selected')).toHaveLength(2);
  expect(root.querySelector('[data-thread-id="first"]')?.nextElementSibling?.getAttribute('data-thread-id')).toBe('second');
  ui.setState({ threads: [{ ...first, seq: 99 }, other, second] });
  expect(root.querySelector('[data-thread-id="first"]')?.nextElementSibling?.getAttribute('data-thread-id')).toBe('second');
  root.querySelector<HTMLButtonElement>('[data-thread-id="second"] .wm-thread-summary')!.click();
  const form = root.querySelector<HTMLFormElement>('[data-thread-id="second"] .wm-annotation-reply-form')!;
  form.querySelector('textarea')!.value = 'A reply to this thread only.';
  form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  await Promise.resolve();
  expect(repliedTo).toBe('second');
  expect(root.querySelectorAll('.wm-thread-card.is-selected')).toHaveLength(0);
  ui.destroy();
});


test('only own unreceived root messages offer Edit, and receipt retires cached actions', async () => {
  installDom();
  const root = document.createElement('div'); document.body.append(root);
  const edits: string[] = [], deleted: string[] = [];
  const ui = createAnnotationUi({ root, onEdit: ({ targetId, body }) => { edits.push(`${targetId}:${body}`); }, onDelete: ({ targetId }) => { deleted.push(targetId); } });
  const own = thread({ actor: 'human', unreceived: true });
  for (const candidate of [
    { ...own, unreceived: false },
    { ...own, actor: 'agent' },
    { ...own, actor: 'another human' },
    { ...own, replies: [{ id: 'reply', actor: 'agent', body: 'Received', createdAt: own.createdAt }] },
    { ...own, replies: [{ id: 'reply', actor: 'human', body: 'Follow-up', createdAt: own.createdAt }] },
  ]) {
    ui.setState({ threads: [candidate] }); ui.openThread(own.id);
    expect(root.querySelectorAll('.wm-inline-edit')).toHaveLength(0);
  }
  ui.setState({ threads: [own] }); ui.openThread(own.id);
  expect(root.querySelectorAll('.wm-inline-edit')).toHaveLength(1);
  ui.setState({ threads: [{ ...own, unreceived: false }] });
  expect(root.querySelectorAll('.wm-inline-edit')).toHaveLength(0);
  ui.setState({ threads: [own] });
  root.querySelector<HTMLButtonElement>('.wm-inline-edit')!.click();
  const editor = root.querySelector<HTMLTextAreaElement>('[data-message-id] textarea')!;
  editor.value = 'A pending correction';
  ui.setState({ threads: [{ ...own, unreceived: false }] });
  expect(editor.isConnected).toBe(true);
  expect(editor.value).toBe('A pending correction');
  root.querySelector<HTMLButtonElement>('[data-message-id] .wm-button-secondary')!.click();
  expect(root.querySelector('.wm-inline-edit')).toBeNull();
  ui.setState({ threads: [own] });
  root.querySelector<HTMLButtonElement>('.wm-inline-edit')!.click();
  root.querySelector<HTMLTextAreaElement>('[data-message-id] textarea')!.value = 'Edited before receipt';
  root.querySelector<HTMLButtonElement>('[data-message-id] .wm-button-primary')!.click();
  await Promise.resolve();
  expect(edits).toEqual(['c-1:Edited before receipt']);
  root.querySelector<HTMLButtonElement>('[data-message-id] .wm-button-danger')!.click();
  await Promise.resolve();
  expect(deleted).toEqual(['c-1']);
  ui.destroy();
});


test('visual comment editors share redraw in both drawers and retain drafts across anchor updates', () => {
  installDom();
  for (const visualDrawer of [false, true]) for (const kind of ['image', 'mermaid', undefined] as const) {
    const root = document.createElement('div'); document.body.append(root);
    const redrawn: AnnotationThread[] = [];
    const ui = createAnnotationUi({ root, visualDrawer, onRedraw: thread => { redrawn.push(thread); } });
    const own = thread({ actor: 'human', unreceived: true, seq: 1 });
    if (kind) own.anchor = { ...own.anchor, visual: { version: 1, kind, source: 'visual', occurrences: 1, width: 100, height: 100,
      layoutRevision: bodyRevision, evidence: bodyRevision, region: { x: 0, y: 0, width: 1, height: 1 } } };
    ui.setState({ threads: [own] }); ui.openThread(own.id);
    root.querySelector<HTMLButtonElement>('.wm-inline-edit')!.click();
    const field = root.querySelector<HTMLTextAreaElement>('[data-message-id] textarea')!;
    field.value = 'Keep this unsaved edit';
    const redraw = root.querySelector<HTMLButtonElement>('[data-message-id] .wm-thread-redraw');
    if (kind) {
      expect(redraw?.querySelector('span')?.textContent).toBe('Reselect');
      expect(redraw?.querySelector('.lucide-square-dashed-mouse-pointer')).not.toBeNull();
      expect(redraw?.parentElement?.classList.contains('wm-annotation-actions')).toBe(true);
      expect([...redraw!.parentElement!.querySelectorAll('button')].map(button => button.textContent?.trim())).toEqual(['Reselect', 'Delete', 'Cancel', 'Save']);
      redraw!.click();
      expect(redrawn).toEqual([own]);
      const updated = { ...own, seq: 2 };
      ui.setState({ threads: [updated] });
      expect(field.isConnected).toBe(true);
      expect(field.value).toBe('Keep this unsaved edit');
      redraw!.click();
      expect(redrawn[1]).toBe(updated);
    } else expect(redraw).toBeNull();
    ui.destroy(); root.remove();
  }
});

test('visual drawers share filters and selection visibility independently of the document', () => {
  installDom();
  const root = document.createElement('div'), viewerRoot = document.createElement('div');
  document.body.append(root, viewerRoot);
  const primaryChanges: string[] = [];
  let visible: readonly AnnotationThread[] = [];
  const selection: { id: string | null } = { id: null };
  const ui = createAnnotationUi({ root, onVisibleThreadsChange: threads => primaryChanges.push(threads.map(t => t.id).join(',')) });
  const viewer = ui.createVisualDrawer(viewerRoot, () => {}, (threads, active) => { visible = threads; selection.id = active; });
  const state = { threads: [thread(), thread({ id: 'resolved', resolved: true })] };
  ui.setState(state); viewer.setState(state); viewer.setRailOpen(true);
  const initialPrimaryCalls = primaryChanges.length;
  expect(viewerRoot.querySelector('h2')?.textContent).toBe('Threads');
  expect(visible.map(t => t.id)).toEqual(['c-1']);
  viewerRoot.querySelector<HTMLButtonElement>('.wm-thread-filter')!.click();
  viewerRoot.querySelector<HTMLButtonElement>('[data-filter="resolved"]')!.click();
  expect(viewerRoot.querySelectorAll('.wm-thread-card')).toHaveLength(1);
  expect(visible.map(t => t.id)).toEqual(['c-1', 'resolved']);
  viewer.openThread('resolved');
  expect(selection.id).toBe('resolved');
  viewerRoot.querySelector<HTMLButtonElement>('.wm-thread-filter')!.click();
  expect(selection.id).toBeNull();
  expect(visible.map(t => t.id)).toEqual(['c-1']);
  expect(primaryChanges).toHaveLength(initialPrimaryCalls);
  ui.destroy();
});
