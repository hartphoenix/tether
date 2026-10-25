import { expect, test } from "bun:test";
import { Schema } from "@milkdown/kit/prose/model";
import { EditorState, TextSelection } from "@milkdown/kit/prose/state";
import { JSDOM } from "jsdom";
import { codeBlockSelectionBounds, isCodeBlockTextSelection } from "../src/web/selection-ui";

test("identifies only nonempty selections contained by one code block", () => {
  const schema = new Schema({
    nodes: {
      doc: { content: "block+" },
      paragraph: { content: "text*", group: "block" },
      code_block: { content: "text*", group: "block", code: true },
      text: {},
    },
  });
  const doc = schema.node("doc", null, [
    schema.node("code_block", null, schema.text("const value = 1;")),
    schema.node("paragraph", null, schema.text("outside")),
  ]);
  const state = EditorState.create({ schema, doc });

  expect(isCodeBlockTextSelection(TextSelection.create(doc, 1, 6))).toBe(true);
  expect(isCodeBlockTextSelection(TextSelection.create(doc, 3, 3))).toBe(false);
  expect(isCodeBlockTextSelection(TextSelection.create(doc, 19, 22))).toBe(false);
  expect(isCodeBlockTextSelection(state.selection)).toBe(false);
});

test("anchors a code-block tooltip to CodeMirror's rendered selection", () => {
  const dom = new JSDOM('<div class="milkdown-code-block"><i></i><i></i></div>');
  const block = dom.window.document.querySelector<HTMLElement>(".milkdown-code-block")!;
  const [first, second] = block.querySelectorAll<HTMLElement>("i");
  first!.className = "cm-selectionBackground";
  second!.className = "cm-selectionBackground";
  first!.getBoundingClientRect = () => ({ left: 120, top: 200, right: 180, bottom: 220, width: 60, height: 20, x: 120, y: 200, toJSON: () => ({}) });
  second!.getBoundingClientRect = () => ({ left: 80, top: 220, right: 150, bottom: 240, width: 70, height: 20, x: 80, y: 220, toJSON: () => ({}) });

  expect(codeBlockSelectionBounds(block)).toEqual({ left: 80, top: 200, right: 180, bottom: 240, width: 100, height: 40 });
});

test('shared review-note and footnote composers validate and submit with the keyboard', async () => {
  const { createSelectionUi } = await import('../src/web/selection-ui');
  const dom = new JSDOM('<main id="editor"></main>', { pretendToBeVisual: true });
  const win = dom.window;
  for (const key of ['window', 'document', 'Node', 'Element', 'HTMLElement', 'getComputedStyle', 'MutationObserver']) {
    Object.defineProperty(globalThis, key, { value: key === 'window' ? win : (win as any)[key], configurable: true, writable: true });
  }
  const schema = new Schema({ nodes: {
    doc: { content: 'block+' }, text: { group: 'inline' }, paragraph: { content: 'inline*', group: 'block' },
    footnote_reference: { inline: true, atom: true, group: 'inline', attrs: { label: {}, number: { default: null } } },
    footnote_definition: { content: 'block+', group: 'block', attrs: { label: {}, number: { default: null } } },
  } });
  for (const kind of ['review', 'footnote']) {
    const doc = schema.node('doc', null, schema.node('paragraph', null, schema.text('Selected words remain.')));
    let state = EditorState.create({ schema, doc, selection: TextSelection.create(doc, 1, 9) });
    const view = { get state() { return state; }, dom: win.document.querySelector('#editor')!, editable: true,
      focus() {}, coordsAtPos: () => ({ left: 10, right: 20, top: 20, bottom: 40 }),
      dispatch(tr: Parameters<typeof state.apply>[0]) { state = state.apply(tr); },
    } as unknown as import('@milkdown/kit/prose/view').EditorView;
    const notices: string[] = [];
    const ui = createSelectionUi({ onNotice: message => notices.push(message) });
    if (kind === 'review') ui.openReviewNote(view); else ui.openFootnote(view);
    const surface = win.document.querySelector('.tether-comment-surface')!;
    const field = surface.querySelector('textarea')!;
    const submit = () => field.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true, cancelable: true }));
    submit();
    expect(win.document.querySelector('.tether-comment-surface')).not.toBeNull();
    expect(state.doc.eq(doc)).toBe(true);
    field.value = 'A useful note.'; submit();
    expect(win.document.querySelector('.tether-comment-surface')).toBeNull();
    expect(state.doc.firstChild!.textContent).toBe('Selected words remain.');
    expect(state.doc.lastChild!.type.name).toBe('footnote_definition');
    expect(state.doc.lastChild!.textContent).toBe('A useful note.');
    expect(notices).toEqual([]); ui.destroy();
  }
  dom.window.close();
});
