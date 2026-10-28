import { Crepe } from '@milkdown/crepe';
import { editorViewCtx } from '@milkdown/kit/core';
import { $prose } from '@milkdown/kit/utils';
import { TextSelection } from '@milkdown/kit/prose/state';
import type { EditorView } from '@milkdown/kit/prose/view';
import { createAnnotationUi, captureAnchor, type AnnotationThread } from '../../src/web/annotations-ui';
import { createCanvas } from '../../src/web/canvas';
import { createRailResize } from '../../src/web/rail-resize';
import { createTurnControls } from '../../src/web/turn-button';
import { applyDesign } from '../../src/web/themes';
import { builtInDesign, tetherDesign, type ThemeId } from '../../src/shared/themes';
import '../../src/web/annotations-ui.css';
import '../../src/web/selection-ui.css';
import '../../src/web/chrome.css';
import '../../src/web/style.css';
import '../../src/web/canvas.css';
import '../../src/web/themes.css';
import '../../src/web/theme-maker.css';
import '../../src/web/fonts.css';
import '../../src/web/thread-layout.css';

const root = document.querySelector<HTMLElement>('#editor')!;
const params = new URL(location.href).searchParams;
const theme = params.get('theme') ?? 'tether';
const design = builtInDesign(theme as ThemeId) ?? tetherDesign(false);
if (theme === 'custom') {
  design.colors.primary = '#385c40'; design.colors.selected = '#d6e8d9';
  design.colors.background = '#f4f7ef'; design.colors.surface = '#e9eee4';
}
applyDesign(root, design.base, design);
let view: EditorView | null = null;
let threads: AnnotationThread[] = [];
const identities = (id: string) => id === 'human' ? undefined : { id, name: id === 'agent' ? 'Builder' : id === 'second' ? 'Editor' : 'Reviewer', kind: 'agent' as const, icon: id === 'agent' ? 'flame' : id === 'second' ? 'cake-slice' : 'chess-rook', colorSlot: id === 'agent' ? 1 : id === 'second' ? 2 : 3 };
const turns = createTurnControls({
  identity: identities, notice: message => { throw new Error(message); },
  request: async agentId => ({ agentId, cursor: '', sequence: 1, signalId: 'fixture', state: 'working' }),
  agentMenu: () => { (window as any).menuOpened = true; },
});
const update = () => annotations.setState({ threads });
const annotations = createAnnotationUi({
  root: document.querySelector<HTMLElement>('#annotations')!, editorRoot: root, getEditorView: () => view,
  identity: identities, turnControl: turns.root,
  onAgentMenu: () => { (window as any).menuOpened = true; },
  onResolve: thread => { threads = threads.map(t => t.id === thread.id ? { ...t, resolved: true } : t); update(); },
  onReopen: thread => { threads = threads.map(t => t.id === thread.id ? { ...t, resolved: false } : t); update(); },
  onReply: ({ thread, body }) => { threads = threads.map(t => t.id === thread.id ? { ...t, replies: [...t.replies ?? [], { id: `reply-${Date.now()}`, actor: 'human', body, createdAt: '2026-10-26T12:10:00Z' }] } : t); update(); },
  onEdit: ({ thread, targetId, body }) => { threads = threads.map(t => t.id !== thread.id ? t : targetId === t.id ? { ...t, body } : { ...t, replies: t.replies?.map(r => r.id === targetId ? { ...r, body } : r) }); update(); },
  onCreateComment: ({ anchor, body }) => { threads.push({ id: 'new-comment', actor: 'human', createdAt: '2026-10-26T12:10:00Z', body, anchor, unreceived: true }); update(); },
});
const crepe = new Crepe({ root, defaultValue: '# Threads drawer\n\n' + Array.from({ length: 30 }, (_, i) => `Passage ${i}: ` + 'This paragraph holds a conversation and enough surrounding words to keep the document readable. '.repeat(params.has('reflow') ? 4 : 1)).join('\n\n'), features: { [Crepe.Feature.BlockEdit]: false } });
crepe.editor.use($prose(() => annotations.plugin));
await crepe.create();
view = crepe.editor.action(ctx => ctx.get(editorViewCtx));
const canvas = createCanvas(view);
document.addEventListener('wm-before-rail-layout', event => canvas.setScale(canvas.scale, { anchorPosition: (event as CustomEvent).detail?.anchorPosition }));
annotations.attachEditorView(view);
function anchor(index: number) {
  const node = view!.dom.querySelectorAll('p')[index]!;
  const from = view!.posAtDOM(node, 0);
  view!.dispatch(view!.state.tr.setSelection(TextSelection.create(view!.state.doc, from, from + 9)));
  return captureAnchor(view!)!;
}
threads = Array.from({ length: 8 }, (_, i) => ({
  id: `thread-${i}`, actor: 'human', createdAt: `2026-10-26T12:0${i}:00Z`, anchor: anchor(i), body: `Question ${i}: Can we clarify this passage? [[notes.md|Notes]]` + (i === 1 ? '\n\n- **Weight of an input class.** Adjust its weight by hit rate.\n- **Position size.** Size conviction from the worldview.\n\nUse `score` for the comparison.' : ''),
  replies: [{ id: `agent-${i}`, actor: 'agent', body: `Answer ${i}: Here is the proposed clarification.\n\nIt keeps the original meaning and makes the next action clear. [PDF](report.pdf)`, createdAt: `2026-10-26T13:0${i}:00Z` }],
}));
threads.splice(3, 0, { ...threads[1]!, id: 'shared', createdAt: '2026-10-26T12:09:00Z', body: 'A second conversation on this passage.', replies: [] });
threads.push({ ...threads[0]!, id: 'orphan', orphaned: true, body: 'Where did this passage go?', replies: [] });
update();
view.dispatch(view.state.tr.setSelection(TextSelection.atStart(view.state.doc)));
const railResize = createRailResize(document.querySelector('#workspace')!, document.querySelector('.wm-annotation-rail')!, async width => { (window as any).savedRailWidth = width; }, error => { throw error; });
turns.update(['agent', 'second', 'third'].map(agentId => ({ agentId, state: 'ready' })));
(window as any).audit = { annotations, canvas, view, turns, railResize, comment: () => annotations.openCommentComposer(anchor(0)), update };
(window as any).ready = true;
