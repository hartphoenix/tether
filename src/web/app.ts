import { requestConfirmation } from "./confirmation-dialog";
import { tableLayoutsPlugin, tableBlockView, resizableTableView, columnResizingPlugin } from './table-layout';
import type { TableLayout } from '../shared/table-layout';
import { interfaceScaleFactor } from '../shared/interface-scale';
import { mountFolioDrawer } from "./folio-drawer";
import { openFolioBrowser } from "./folio-browser.js";
import { createMenu, registerMenu } from './menus';
import { renderReviewBar, FILE_CONFLICT_MESSAGE, RECOVERED_DRAFT_CONFLICT_MESSAGE, RECOVERED_DRAFT_NOTICE } from "./reader-notices";
import { createReviewEditingFeedback, installReviewEditingGuard } from './review-editing';
import { pasteTextInput } from "./text-paste";
import { changedThreadsSince, type ThreadActivity } from "./thread-attention";
import { createSeenReporter } from "./document-seen";
import { viewIsVisible } from "./view-activity";
import { readerEvents, type ReaderEvent } from "./reader-events";
import { formatMachinePath, type FileMachine } from "../shared/machine-path";
import { createSourceEditor } from './source-editor';
import { diagramViewer, configureVisualAnnotations, setVisualThreads, revealVisualThread } from "./diagram-viewer";
import { codeToolbar } from './code-toolbar';
import { codeBlockConfig } from '@milkdown/kit/component/code-block';
import { codeEditorSetup, createCodeReviewGuard } from './code-editor-setup';
import { configureEditorKeymaps } from './editor-keymaps';
import { configureMarkdownSerialization } from "./markdown-serialization";
import { createAppearanceSizing } from './thread-sizing';
import { createFileActions } from './file-actions';
import { scrollToDocumentAnchor } from './anchor-navigation';
import { linkFragment } from '../shared/link-fragment';
import { headingAnchors } from './heading-anchors';
import { configureFootnotes, footnoteIcon, footnoteOrdering } from "./footnotes";
import { createChangesInspector, updateReaderBody } from "./reader-changes";
import { loadImageDisplayUrl, clearImageDisplayCache, rememberUploadedImage, uploadedImageRevision } from "./image-url";
import { renderMermaidPreview, setMermaidPreviews, setDiagramRenderer } from "./mermaid-preview";
import { installDiagramTrace } from "./diagram-trace";
import { installReaderFind } from "./reader-find";
import { installMenuMotion } from "./motion";
import { createRailResize } from "./rail-resize";
import { mountUpdateNotice, type UpdateNotice } from "./update-notice";
import { createSetupNotice, type SetupNotice } from "./setup-notice";
import { blockStyleIconSvg, iconSvg, reviewToolbarSvg } from "./icons";
import { decreaseQuoteLevel } from "./editor-commands";
import { INPUT_LIMITS } from "../shared/control-input";
import { uploadConfig, uploadPlugin } from "@milkdown/kit/plugin/upload";
import { Crepe } from "@milkdown/crepe";
import { EditorStatus, editorStateOptionsCtx, editorViewCtx } from "@milkdown/kit/core";
import { Fragment, type Node as ProseMirrorNode } from '@milkdown/kit/prose/model';
import { Plugin } from "@milkdown/kit/prose/state";
import type { EditorView } from "@milkdown/kit/prose/view";
import { $prose, replaceAll, callCommand } from "@milkdown/kit/utils";
import { createCodeBlockCommand } from "@milkdown/kit/preset/commonmark";
import { createTurnControls, type TurnAgent, type TurnPress } from "./turn-button";
import { createIdentityCache, identityColor } from "./identities";
import { createAgentMenu } from "./agent-menu";
import type { Identity } from "../shared/agent-identity";
import { createAnnotationUi, captureAnchor, captureRange, registerDocumentRevision, type AnnotationThread, type AnnotationUiController } from "./annotations-ui";
import { answered, responseFailure, type ApiFailure } from "./api-error";
import { describeError, errorCategory, errorFacts, type ErrorAction } from "../shared/errors";
import type { NoticeAction } from "./reader-notices";
import { createChromeControls } from "./chrome-controls";
import { createCanvas } from './canvas';
import { scrollSelectionIntoView } from './scroll-geometry';
import './canvas.css';
import { createIncomingNavigator, reviewCursors, endIncomingDiff, revertAllHunks, incomingDiffPlugins, reviewKey, reviewState, startIncomingDiff, storedBaseline, setReviewColors, setReviewAuthors, authorsFromChain, hunkBeforeText, hunkNoteRange, selectRange, showsBefore, type RevisionChain } from "./incoming-diff";
import { createChangeReviewMenu } from "./change-review-menu";
import { documentLinkPath, localDocumentLink, opensAsDocument } from "./local-document-link";
import { prepareMarkdown, restoreMarkdown } from "../core/markdown-codec";
import { createSelectionUi, reviewNoteIconSvg, type SelectionUiController } from "./selection-ui";
import { createThemePicker } from "./themes";
import { documentTabTitle, filenameStem } from "./document-title";
import { DraftPersistence, recoverDraft } from "./draft-recovery";
import { createReconnectLoop } from "./reconnect";
import { setProgressStatus } from "./progress";
import { createOutage, noteCommand, noteQuit, serviceCommand } from "./service-cause";
import { renderCommand } from "./command-view";
import { installCmuxFindCompatibility } from "./hosts/cmux-find";
import { initialReaderSelection } from "./initial-selection";
import type { ReviewRecord, SessionBootstrap } from "../shared/contracts";
import "./annotations-ui.css";
import "./chrome.css";
import "./selection-ui.css";
import "./themes.css";
import "./style.css";
import "./review.css";
import "./fonts.css";
import "./theme-maker.css";
import "./thread-layout.css";

document.addEventListener("paste", pasteTextInput);

type ServerNote = { id: string; seq: number; actor: string; createdAt: string; body: string; anchor: AnnotationThread["anchor"] };
type ServerReply = { id: string; seq: number; actor: string; createdAt: string; body: string };
type ServerThread = { id: string; unreceived: boolean; anchor?: AnnotationThread["anchor"]; latestEvent?: { seq: number }; note: ServerNote; replies: ServerReply[]; status: "open" | "resolved"; orphan?: { status?: string }; deleted?: boolean };
type AnnotationState = {
  events?: ThreadActivity[];
  header?: { baseBodyRevision?: string };
  threads?: ServerThread[];
  acknowledgements?: Array<{ actor: string; bodyRevision: string }>;
  maxSequence?: number;
};
type DocumentResponse = {
  seenThreadSequence?: number;
  path: string; body: string; content: string; bodyRevision: string; ledgerRevision: string; revision: string; annotations: AnnotationState;
  locationVersion?: number; readOnly?: boolean; ledgerError?: string; bodyEditable?: boolean;
  diagramPalette?: import("../shared/diagram-theme").DiagramPalette;
  diagramPreviews?: Record<string, string | null>;
};
type AnnotationResponse = {
  path: string; bodyRevision: string; ledgerRevision: string; annotations: AnnotationState; pending?: unknown[]; events?: unknown[];
};

for (const slot of document.querySelectorAll<HTMLElement>("[data-icon]")) {
  slot.outerHTML = iconSvg(slot.dataset.icon as Parameters<typeof iconSvg>[0]);
}

const clientId = crypto.randomUUID();
installCmuxFindCompatibility(window);
installMenuMotion(document);
const localActor = "human";
const targetActor = "assistant";

const notice = document.querySelector<HTMLElement>("#notice")!;
const toolbarControls = document.querySelector<HTMLElement>("#toolbar-controls")!;
const sourceButton = document.querySelector<HTMLButtonElement>('#source')!;
const themeButton = document.querySelector<HTMLButtonElement>("#theme")!;
const themeMenu = document.querySelector<HTMLElement>("#theme-menu")!;
const zoomButton = document.querySelector<HTMLButtonElement>("#zoom")!;
const zoomMenu = document.querySelector<HTMLElement>("#zoom-menu")!;
const zoomSlider = document.querySelector<HTMLInputElement>("#zoom-slider")!;
const zoomLabel = document.querySelector<HTMLElement>("#zoom-label")!;
const noteButton = document.querySelector<HTMLButtonElement>("#note")!;
const pendingCount = document.querySelector<HTMLElement>("#pending-count")!;
const editorRoot = document.querySelector<HTMLElement>("#editor")!;
const annotationsRoot = document.querySelector<HTMLElement>("#annotations")!;
const conflictBar = document.querySelector<HTMLElement>("#conflict")!;
const reloadButton = document.querySelector<HTMLButtonElement>("#reload")!;
const saveReviewButton = document.querySelector<HTMLButtonElement>("#save-review")!;
const revertReviewButton = document.querySelector<HTMLButtonElement>("#revert-review")!;
const reviewEditing = createReviewEditingFeedback(conflictBar, () => {
  const view = getEditorView();
  if (!view || !reviewState(view)) return;
  const scroller = canvas?.scroller;
  const top = scroller?.scrollTop, left = scroller?.scrollLeft;
  finishReview();
  view.focus();
  if (scroller) { scroller.scrollTop = top!; scroller.scrollLeft = left!; }
});
reviewEditing.action.style.cursor = reviewCursors.seen!;
function blockReviewEdit(): boolean {
  const view = getEditorView();
  if (!view || !reviewState(view)) return false;
  reviewEditing.blocked();
  return true;
}
const removeReviewEditingGuard = installReviewEditingGuard(editorRoot, {
  reviewing: () => !!getEditorView() && !!reviewState(getEditorView()!),
  blocked: () => reviewEditing.blocked(),
  tabEditsBody: backwards => {
    const selection = getEditorView()?.state.selection;
    if (!selection) return false;
    for (let depth = selection.$from.depth; depth > 0; depth--) {
      if (selection.$from.node(depth).type.name === 'list_item') return true;
      if (!backwards && ['table_cell', 'table_header'].includes(selection.$from.node(depth).type.name)) {
        const row = depth - 1, table = depth - 2;
        return selection.$from.index(row) === selection.$from.node(row).childCount - 1
          && selection.$from.index(table) === selection.$from.node(table).childCount - 1;
      }
    }
    return false;
  },
});
for (const [id, action] of [['save-review', 'seen'], ['revert-review', 'revert'], ['previous-change', 'previous'], ['next-change', 'next']] as const) {
  const button = document.getElementById(id)!;
  button.insertAdjacentHTML('afterbegin', reviewToolbarSvg[action]);
  const svg = button.querySelector('svg')!;
  svg.classList.add('wm-review-icon');
  svg.setAttribute('aria-hidden', 'true');
  // The legacy review toolbar defaults to filled glyphs; these icons are outlines.
  svg.style.fill = 'none';
  svg.style.stroke = 'currentColor';
}
const reviewNavigation = createIncomingNavigator(getEditorView);
const nextChangeButton = document.querySelector<HTMLButtonElement>("#next-change")!;
const previousChangeButton = document.querySelector<HTMLButtonElement>("#previous-change")!;
nextChangeButton.addEventListener("click", () => reviewNavigation.move(1));
previousChangeButton.addEventListener("click", () => reviewNavigation.move(-1));

let crepe: Crepe | null = null;
let canvas: ReturnType<typeof createCanvas> | null = null;
document.addEventListener("wm-before-rail-layout", event => {
  canvas?.setScale(canvas.scale, { anchorPosition: (event as CustomEvent<{ anchorPosition?: number }>).detail?.anchorPosition });
});
let selectionUi: SelectionUiController | null = null;
let annotationUi: AnnotationUiController | null = null;
let toolbarLabelObserver: MutationObserver | null = null;
let overflowMenu: ReturnType<typeof createMenu> | null = null;
let headingMenuCleanup: (() => void) | null = null;
let currentPath = "";
let currentBodyRevision = "";
/**
 * The locator generation of the file this reader's text came from. A save names it, so after a relink an edit
 * never lands in the newly chosen file. Null while a recovered draft of unknown provenance awaits review: only
 * reloading the file, which adopts its generation, ends that.
 */
let currentLocationVersion: number | null = 0;
let currentLedgerRevision = "";
let currentFrontmatter = "";
let savedEditorMarkdown = "";
let diskBody = "";
let sourceEditor: ReturnType<typeof createSourceEditor> | null = null;
let annotationState: AnnotationState = {};
let attentionSequence = 0;
let saveTimer: number | undefined;
let saveInFlight = false;
let saveAgain = false;
let conflicted = false;
let switching = false;
let disconnected = false;
let documentGeneration = 0;
let readOnly = false;
let ledgerReadOnly = false;
let initialized = false;
let initializing = false;
let revealAvailable = false;

const chrome = createChromeControls({
  notice, zoomButton, zoomMenu, zoomSlider, zoomLabel,
  onZoomChange: (scale) => {
    const zoom = scale / 100;
    canvas?.setScale(zoom);
    persistPosition();
  },
});
let themePicker: ReturnType<typeof createThemePicker> | null = null;
const changesInspector = createChangesInspector();
let updates: UpdateNotice | undefined;
let setupNotice: ReturnType<typeof createSetupNotice> | undefined;
let stopFind: (() => void) | undefined;
let railResize: ReturnType<typeof createRailResize> | null = null;
const appearanceSizing = createAppearanceSizing(zoomMenu, async value => {
  applyAppearance(await api('api/preferences', { method: 'PUT', body: JSON.stringify(value) }));
}, message => chrome.setNotice(message));
const identities = createIdentityCache({
  fetch: ids => api<{ identities: Identity[]; identityRevision: number }>(`api/identities?ids=${ids.map(encodeURIComponent).join(',')}`),
  changed: () => {
    annotationUi?.refreshIdentities(); turnControls.refreshIdentities();
    // Repaint review colors; a rename relabels without changing who wrote what.
    const view = getEditorView(), state = view ? reviewState(view) : null;
    if (view && state?.authors) setReviewAuthors(view, [...state.authors]);
  },
});
setReviewColors(id => id ? identityColor(identities.get(id)) : undefined);
const reviewMenu = createChangeReviewMenu({
  identity: identities.get,
  getView: () => getEditorView(),
  closeMenus: () => selectionUi?.close(),
  onAgentMenu: (id, x, y) => agentMenu.open(id, x, y, undefined, 'author'),
  onNote: (view, hunk) => {
    const state = reviewState(view);
    const range = hunkNoteRange(view, hunk);
    selectRange(view, range);
    const anchor = captureRange(view.state.doc, range.from, range.to, currentBodyRevision);
    if (!anchor) { chrome.setNotice("Couldn’t select this change to add a note."); return; }
    // A note made on the earlier wording keeps that wording with it.
    const before = state && showsBefore(state, hunk) ? hunkBeforeText(view, hunk) : "";
    annotationUi?.openNoteComposer(before && state?.baseRevision ? { ...anchor, before: { exact: before, bodyRevision: state.baseRevision } } : anchor);
  },
});
let turnAgents: readonly TurnAgent[] = [];
const agentMenu = createAgentMenu({
  go: {
    send: id => turnControls.send(id),
    queuedSignal: id => turnAgents.find(agent => agent.agentId === id && agent.cancellable)?.signalId,
    status: id => turnAgents.find(agent => agent.agentId === id),
    cancel: async (id, signalId) => { await api('api/turn-cancel', { method: 'POST', body: JSON.stringify({ agentId: id, signalId }) }); },
  },
  remove: async agentId => { await api("api/agent-remove", { method: "POST", body: JSON.stringify({ agentId }) }); },
  identity: identities.get,
  reach: {
    list: () => api('api/agent-reach'),
    send: async input => { await api('api/agent-reach', { method: 'POST', body: JSON.stringify(input) }); },
  },
  hasGo: id => turnAgents.some(agent => agent.agentId === id),
  chat: {
    available: async roleId => (await api<{ available: boolean }>(`api/agent-chat?${new URLSearchParams({ roleId })}`)).available,
    open: async roleId => { await api('api/agent-chat', { method: 'POST', body: JSON.stringify({ roleId }) }); },
  },
  saveName: async (id, name) => {
    const result = await api<{ identity: Identity; identityRevision: number }>('api/identities/rename', { method: 'POST', body: JSON.stringify({ id, name }) });
    identities.set(result.identity, result.identityRevision);
  },
  prompt: async ({ agentId, additional, documentId }) => {
    const query = new URLSearchParams();
    if (agentId) query.set('agentId', agentId);
    if (additional) query.set('add', '1');
    if (documentId) query.set('documentId', documentId);
    return (await api<{ prompt: string }>(`api/turn-prompt?${query}`)).prompt;
  },
  notice: message => chrome.setNotice(message),
});
const turnControls = createTurnControls({
  documentLabel: () => document.title,
  requests: true,
  request: async (agentId, request) => {
    const sequence = annotationState.maxSequence ?? 0, generation = documentGeneration;
    const result = await api<TurnPress>('api/turn', { method: 'POST', body: JSON.stringify({ agentId, operationId: crypto.randomUUID(), ...(request ? { request } : {}) }) });
    if (generation === documentGeneration) {
      attentionSequence = Math.max(attentionSequence, sequence);
      applyAnnotationState(annotationState);
    }
    return result;
  },
  notice: message => chrome.setNotice(message),
  identity: identities.get,
  agentMenu: agentMenu.open,
  held: {
    cancel: async (agentId, signalId) => { await api('api/turn-cancel', { method: 'POST', body: JSON.stringify({ agentId, signalId }) }); },
    chat: {
      available: async roleId => (await api<{ available: boolean }>(`api/agent-chat?${new URLSearchParams({ roleId })}`)).available,
      open: async roleId => { await api('api/agent-chat', { method: 'POST', body: JSON.stringify({ roleId }) }); },
    },
  },
  copyAssignment: (agent, additional) => agentMenu.copyAssignment({ agentId: agent?.agentId, additional }),
});
const fileActions = createFileActions({
  path: () => currentPath,
  notice: message => chrome.setNotice(message),
  copy: async () => {
    const { machine } = await api<{ machine?: FileMachine }>("api/machine");
    if (!machine) throw new Error("The file machine’s copy preference is unavailable. Reconnect before copying its path.");
    await navigator.clipboard.writeText(formatMachinePath(currentPath, machine)); chrome.setNotice('File path copied.');
  },
  reveal: async () => { await api('api/file/reveal', { method: 'POST' }); },
  move: async target => {
    if (!(await save())) throw new Error('Save or resolve the current conflict before moving.');
    const result = await api<{ path: string; cancelled?: boolean }>('api/file/move', { method: 'POST', body: JSON.stringify(target === undefined ? { pickDirectory: true } : { target }) });
    if (result.cancelled) return;
    currentPath = result.path;
    document.title = filenameStem(currentPath);
    chrome.setNotice('File moved.');
  },
  export: exportReview,
});
let appearance: { uiScale?: number; railWidth?: number; folioWidth?: number; noteTextSize?: number } = {};
function applyAppearance(value: typeof appearance) {
  appearance = value;
  document.documentElement.style.setProperty('--wm-ui-scale', String(interfaceScaleFactor(value.uiScale)));
  document.documentElement.style.setProperty('--wm-note-text-size', `${value.noteTextSize ?? 16}px`);
  appearanceSizing.update(value);
  railResize?.update(value.railWidth);
  folioDrawer?.update(value.folioWidth);
}

function apiPath(pathname: string): string {
  return pathname.replace(/^\//, "").replace(/^api\//, "api/");
}

function compactTopBar(): void {
  const inner = editorRoot.querySelector<HTMLElement>(".top-bar-inner");
  if (!inner) return;
  let overflow = inner.querySelector<HTMLElement>(":scope > .wm-tool-overflow");
  if (!overflow) {
    overflowMenu?.destroy();
    overflow = document.createElement("span");
    overflow.className = "wm-tool-overflow";
    const trigger = document.createElement("button");
    trigger.type = "button";
    trigger.className = "wm-overflow-trigger tether-tool-button";
    trigger.innerHTML = iconSvg("type");
    trigger.title = "More formatting tools";
    trigger.setAttribute("aria-label", trigger.title);
    trigger.setAttribute("aria-expanded", "false");
    const menu = document.createElement("span");
    menu.className = "wm-tool-overflow-menu tether-menu";
    menu.hidden = true;
    overflow.append(trigger, menu);
    inner.append(overflow);
    const dropdown = overflowMenu = createMenu(trigger, menu);
    const toggle = (event: Event): void => {
      event.preventDefault();
      event.stopPropagation();
      const open = menu.hidden;
      if (open) {
        const bounds = overflow!.getBoundingClientRect();
        menu.style.maxWidth = `${Math.max(160, bounds.right - 12)}px`;
      }
      dropdown.toggle();
    };
    trigger.addEventListener("click", toggle);
  }
  const menu = overflow.querySelector<HTMLElement>(".wm-tool-overflow-menu")!;
  if (!menu.querySelector("[data-insert-code]")) {
    const code = document.createElement("button");
    code.type = "button";
    code.dataset.insertCode = "true";
    code.className = "tether-tool-button";
    code.innerHTML = iconSvg("square-code");
    code.title = "Insert code block";
    code.setAttribute("aria-label", code.title);
    code.addEventListener("pointerdown", event => event.preventDefault());
    code.addEventListener("click", () => {
      crepe?.editor.action(callCommand(createCodeBlockCommand.key));
      overflowMenu?.close();
      getEditorView()?.focus();
    });
    menu.append(code);
  }
  // Formatting tools lead the right group, followed by Crepe's Block style.
  if (inner.firstElementChild !== overflow) inner.prepend(overflow);
  const tools = [...inner.children].filter((element) => element.classList.contains("top-bar-item") || element.classList.contains("top-bar-divider"));
  if (tools.length) menu.append(...tools);
  const inlineCode = menu.querySelectorAll(".top-bar-item")[topBarLabels.indexOf("Inline code")];
  const codeBlock = menu.querySelector("[data-insert-code]")!;
  if (inlineCode && inlineCode.nextElementSibling !== codeBlock) inlineCode.after(codeBlock);
  const quote = menu.querySelectorAll(".top-bar-item")[topBarLabels.indexOf("Increase quote level")];
  if (quote && !menu.querySelector("[data-decrease-quote]")) {
    const decrease = document.createElement("button");
    decrease.type = "button";
    decrease.dataset.decreaseQuote = "true";
    decrease.className = "tether-tool-button";
    decrease.innerHTML = iconSvg("indent-decrease");
    labelIconButton(decrease, "Decrease quote level");
    decrease.addEventListener("pointerdown", event => event.preventDefault());
    decrease.addEventListener("click", () => {
      const view = getEditorView();
      if (view?.editable) decreaseQuoteLevel(view.state, view.dispatch, view);
      overflowMenu?.close();
      view?.focus();
    });
    quote.before(decrease);
  }
}

function integrateToolbarControls(): void {
  const topBar = editorRoot.querySelector<HTMLElement>(".milkdown-top-bar");
  if (!topBar) return;
  // Keep every control in one movable root, including on source-view remounts.
  toolbarControls.querySelector(".top-bar-inner")?.remove();
  const inner = topBar.querySelector(".top-bar-inner");
  if (inner) toolbarControls.querySelector(".wm-topbar-separator")!.before(inner);
  topBar.append(toolbarControls);
  toolbarControls.hidden = false;
  compactTopBar();
  headingMenuCleanup?.();
  const trigger = inner?.querySelector<HTMLButtonElement>('.top-bar-heading-button');
  if (trigger) {
    // Milkdown owns this menu's Vue state and toggles it on pointerdown.
    const selector = trigger.parentElement!;
    const menu = () => selector.querySelector<HTMLElement>('.top-bar-heading-dropdown');
    const toggle = () => trigger.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true }));
    const close = () => { if (menu()) toggle(); registration.closed(); };
    const registration = registerMenu(trigger, close);
    const observer = new MutationObserver(() => {
      const opened = menu();
      if (opened) registration.opened(opened); else registration.closed();
    });
    observer.observe(selector, { childList: true });
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') close(); };
    const keyboardClick = (event: MouseEvent) => { if (event.detail === 0) toggle(); };
    document.addEventListener('keydown', escape);
    trigger.addEventListener('click', keyboardClick);
    headingMenuCleanup = () => {
      observer.disconnect(); registration.closed();
      document.removeEventListener('keydown', escape);
      trigger.removeEventListener('click', keyboardClick);
      headingMenuCleanup = null;
    };
  }
}

const topBarLabels = ["Bold", "Italic", "Strikethrough", "Footnote", "Inline code", "Bulleted list", "Numbered list", "Task list", "Link", "Image", "Table", "Increase quote level", "Horizontal rule"];
function labelIconButton(button: HTMLButtonElement, label: string): void {
  button.setAttribute("aria-label", label);
  button.title = label;
  const icon = button.querySelector("svg");
  if (!icon) return;
  icon.removeAttribute("aria-hidden");
  icon.setAttribute("role", "img");
  icon.setAttribute("aria-label", label);
}
function labelCrepeTools(): void {
  compactTopBar();
  const styleButton = editorRoot.querySelector<HTMLButtonElement>(".top-bar-heading-button");
  if (styleButton) {
    if (!styleButton.querySelector('[data-tether-icon="block-style"]')) styleButton.insertAdjacentHTML("afterbegin", blockStyleIconSvg);
    labelIconButton(styleButton, "Block style");
    styleButton.title = `Block style · ${styleButton.querySelector(".top-bar-heading-label")?.textContent ?? "P"}`;
  }
  editorRoot.querySelectorAll<HTMLButtonElement>(".top-bar-item").forEach((button, index) => {
    const label = topBarLabels[index];
    if (label) labelIconButton(button, label);
  });
  document.querySelectorAll<HTMLButtonElement>(".milkdown-toolbar .toolbar-item").forEach((button) => {
    const label = button.getAttribute("aria-label") || button.title;
    if (label) labelIconButton(button, label);
  });
}

function request(pathname: string, init: RequestInit = {}): Promise<Response> {
  return answered(apiPath(pathname), {
    ...init,
    signal: init.signal ? AbortSignal.any([init.signal, AbortSignal.timeout(10_000)]) : AbortSignal.timeout(10_000),
    credentials: "same-origin",
    headers: { ...(init.body === undefined ? {} : { "content-type": "application/json" }), ...init.headers },
  });
}
async function fetchResponse(pathname: string, init: RequestInit = {}): Promise<Response> {
  const response = await request(pathname, init);
  if (!response.ok) throw await responseFailure(response);
  return response;
}

async function loadDocument(): Promise<DocumentResponse> {
  const response = await request("api/file");
  if (response.ok || response.status === 422) return await response.json() as DocumentResponse;
  throw await responseFailure(response);
}
async function api<T>(pathname: string, init: RequestInit = {}): Promise<T> {
  return await (await fetchResponse(pathname, init)).json() as T;
}

function getEditorView(): EditorView | null {
  if (!crepe || crepe.editor.status !== EditorStatus.Created) return null;
  let view: EditorView | null = null;
  try { crepe.editor.action((ctx) => { view = ctx.get(editorViewCtx); }); }
  catch { return null; }
  return view;
}
let serializedDoc: EditorView["state"]["doc"] | undefined;
let serializedMarkdown = "";
function currentMarkdown(): string {
  if (sourceEditor) return sourceEditor.value;
  if (!crepe || crepe.editor.status !== EditorStatus.Created) return savedEditorMarkdown;
  try {
    const doc = getEditorView()?.state.doc;
    if (doc && doc === serializedDoc) return serializedMarkdown;
    const markdown = crepe.getMarkdown();
    serializedDoc = doc;
    serializedMarkdown = markdown;
    return markdown;
  }
  catch { return savedEditorMarkdown; }
}
function currentContent(markdown: string): string {
  return sourceEditor ? markdown : restoreMarkdown(markdown, currentFrontmatter);
}
/** The bar shows a conflict when there is one, otherwise the count of changes still to review. */
function syncReviewBar(message?: string): void {
  const view = getEditorView();
  const hunks = !conflicted && view ? reviewState(view)?.hunks.length ?? 0 : 0;
  renderReviewBar(conflictBar, { conflicted, hunks, readOnly, message });
  reviewEditing.sync(hunks > 0);
  if (!hunks) reviewNavigation.reset();
}
function showConflict(message = FILE_CONFLICT_MESSAGE): void {
  conflicted = true;
  syncReviewBar(message);
  if (saveTimer != null) clearTimeout(saveTimer);
}
function clearConflict(): void {
  conflicted = false;
  syncReviewBar();
}
function normalizeThreads(state: AnnotationState): AnnotationThread[] {
  const changed = changedThreadsSince(state.events ?? [], attentionSequence);
  return (state.threads ?? []).map((thread) => ({
    id: thread.id,
    actor: thread.note.actor,
    createdAt: thread.note.createdAt,
    body: thread.note.body,
    anchor: thread.anchor ?? thread.note.anchor,
    before: thread.note.anchor?.before,
    replies: thread.replies,
    resolved: thread.status === "resolved",
    orphaned: thread.orphan?.status === "orphan" || thread.orphan?.status === "ambiguous",
    seq: thread.latestEvent?.seq ?? thread.note.seq,
    deleted: thread.deleted,
    unreceived: thread.unreceived,
    hasNewActivity: changed.has(thread.id),
  }));
}
function applyAnnotationState(state: AnnotationState): void {
  annotationState = state;
  identities.want((state.threads ?? []).flatMap(thread => [thread.note.actor, ...(thread.replies ?? []).map(reply => reply.actor)]));
  annotationUi?.setState({ threads: normalizeThreads(state) });
}
async function refreshAnnotations(generation = documentGeneration, path = currentPath): Promise<void> {
  if (!path) return;
  const result = await api<AnnotationResponse>(`api/annotations?actor=${encodeURIComponent(targetActor)}`);
  if (generation !== documentGeneration || path !== currentPath) return;
  currentLedgerRevision = result.ledgerRevision;
  applyAnnotationState(result.annotations);
}

const draftPersistence = new DraftPersistence(async (mutation) => {
  await api("api/draft", mutation.method === "DELETE"
    ? { method: "DELETE" }
    : { method: "POST", body: JSON.stringify(mutation.draft) });
});
function scheduleSave(): void {
  if (readOnly || switching || initializing) return;
  void persistDraft();
  if (currentMarkdown() === savedEditorMarkdown || conflicted) return;
  if (saveTimer != null) clearTimeout(saveTimer);
  saveTimer = window.setTimeout(() => void save(), 600);
}
async function persistDraft(strict = false): Promise<void> {
  if (!crepe || !currentPath || switching || initializing || readOnly) return;
  const markdown = currentMarkdown();
  await draftPersistence.update({
    scope: currentPath,
    editorMarkdown: markdown,
    savedEditorMarkdown,
    body: currentContent(markdown),
    baseRevision: currentBodyRevision,
    locationVersion: currentLocationVersion,
    scroll: canvas?.scroller.scrollTop ?? 0,
  }, strict);
}
/** A save that may have landed is verified against the file, never shown as failed or as a lost connection. */
function isUnconfirmedSaveFailure(failure: ApiFailure): boolean {
  return errorFacts(failure.status ?? 0, failure.details).outcome === "outcome_unknown";
}
/** How long a save whose answer was lost has to reach the service before the second look. */
const SECOND_LOOK_MS = 1500;
/** A save whose answer was lost, held until the file shows whether it landed. Saving waits meanwhile. */
let unconfirmedSave: { markdown: string; body: string; baseRevision: string; locationVersion: number | null; failure: string; sawBase?: boolean } | null = null;
async function confirmSave(): Promise<void> {
  const attempted = unconfirmedSave;
  if (!attempted) return;
  const disk = await loadDocument();
  if (unconfirmedSave !== attempted) return;
  // A save still on its way to the service may land after the first look. Look once more: when the file
  // changes, or after a pause if it doesn't. Only then can the edit be called lost.
  if (disk.bodyRevision === attempted.baseRevision && !attempted.sawBase) {
    attempted.sawBase = true;
    setTimeout(() => void confirmSave().catch(() => {}), SECOND_LOOK_MS);
    return;
  }
  unconfirmedSave = null;
  // The document now points at a different file: matching bytes there say nothing about this save.
  if ((disk.locationVersion ?? 0) !== attempted.locationVersion) { showConflict(); return; }
  if (disk.body === attempted.body) {
    currentBodyRevision = disk.bodyRevision; diskBody = disk.body; currentLocationVersion = disk.locationVersion ?? currentLocationVersion;
    currentLedgerRevision = disk.ledgerRevision; savedEditorMarkdown = attempted.markdown;
    chrome.setNotice("The current file matches your edit.");
    if (currentMarkdown() === attempted.markdown) await draftPersistence.clear();
    scheduleSave();
  } else if (disk.bodyRevision === attempted.baseRevision) chrome.setNotice(`Save failed: ${attempted.failure}`, 0);
  else showConflict();
}
async function save(): Promise<boolean> {
  if (!crepe || !currentPath) return true;
  if (readOnly) return false;
  if (conflicted || unconfirmedSave) return false;
  if (saveInFlight) { saveAgain = true; return false; }
  const markdown = currentMarkdown();
  const savedDoc = sourceEditor ? undefined : getEditorView()?.state.doc;
  if (markdown === savedEditorMarkdown) {
    if (savedDoc) registerDocumentRevision(savedDoc, currentBodyRevision);
    return true;
  }
  saveInFlight = true;
  let succeeded = true;
  const attempted = { markdown, body: currentContent(markdown), baseRevision: currentBodyRevision, locationVersion: currentLocationVersion };
  // What this reader would save with no edit: the agent's diff leaves out lines that differ only by it.
  // The service keeps no history for bodies over 2 MiB, so a larger one sends none.
  const baseline = attempted.body.length < 2 * 1024 * 1024 ? currentContent(savedEditorMarkdown) : undefined;
  try {
    const result = await api<DocumentResponse>("api/file", {
      method: "PUT",
      body: JSON.stringify({ content: attempted.body, baseline, expectedBodyRevision: attempted.baseRevision, expectedLocationVersion: attempted.locationVersion }),
    });
    currentBodyRevision = result.bodyRevision;
    currentLocationVersion = result.locationVersion ?? currentLocationVersion;
    diskBody = result.body;
    currentLedgerRevision = result.ledgerRevision;
    savedEditorMarkdown = markdown;
    if (savedDoc) registerDocumentRevision(savedDoc, result.bodyRevision);
    applyAnnotationState(result.annotations);
    // Do not clear a newer in-flight edit's recovery draft.
    if (currentMarkdown() === markdown) await draftPersistence.clear();
  } catch (error) {
    succeeded = false;
    const failure = error as ApiFailure;
    if (isUnconfirmedSaveFailure(failure)) {
      unconfirmedSave = { ...attempted, failure: failure.message };
      chrome.setNotice("Save not yet confirmed. Your edit is retained here.", 0);
      // If Tether can't answer now, the state it sends on reconnecting checks the file.
      await confirmSave().catch(() => {});
    } else if (failure.status === 409) showConflict();
    else chrome.setNotice(`Save failed: ${(error as Error).message}`, 0);
  } finally {
    saveInFlight = false;
    if (saveAgain) { saveAgain = false; if (succeeded) return await save(); }
    // A change announced during the save was set aside until now; a failure here waits for the next change.
    void catchUp().catch(() => {});
  }
  return succeeded;
}

async function postAnnotation(pathname: string, body: Record<string, unknown>, generation: number, path: string): Promise<void> {
  if (generation !== documentGeneration || path !== currentPath) throw new Error("The document changed before the annotation was sent.");
  const result = await api<DocumentResponse>(pathname, { method: "POST", body: JSON.stringify({ actor: localActor, ...body }) });
  if (generation !== documentGeneration || path !== currentPath) return;
  currentLedgerRevision = result.ledgerRevision;
  await refreshAnnotations(generation, path);
}
async function openDocument(discardCurrent = false, prefetched?: DocumentResponse, signal?: AbortSignal): Promise<void> {
  const generation = ++documentGeneration;
  if (saveTimer != null) clearTimeout(saveTimer);
  if (crepe && !discardCurrent && !(await save())) throw new Error("Resolve the current file conflict before switching files.");
  switching = true;
  clearConflict();
  try {
    const documentResponse = prefetched ?? await loadDocument();
    if (generation !== documentGeneration) return;
    sourceEditor?.destroy();
    sourceEditor = null;
    sourceButton.setAttribute('aria-pressed', 'false');
    noteButton.disabled = false;
    toolbarLabelObserver?.disconnect();
    headingMenuCleanup?.();
    overflowMenu?.destroy();
    const previousCrepe = crepe;
    crepe = null;
    selectionUi?.destroy();
    annotationUi?.destroy();
    selectionUi = null;
    annotationUi = null;
    noteButton.classList.remove("is-active");
    noteButton.setAttribute("aria-pressed", "false");
    await previousCrepe?.destroy();
    clearImageDisplayCache();
    canvas?.destroy();
    canvas = null;
    editorRoot.replaceChildren();
    annotationsRoot.replaceChildren();
    currentPath = documentResponse.path;
    diskBody = documentResponse.body;
    currentBodyRevision = documentResponse.bodyRevision;
    currentLocationVersion = documentResponse.locationVersion ?? 0;
    currentLedgerRevision = documentResponse.ledgerRevision;
    annotationState = documentResponse.annotations;
    attentionSequence = documentResponse.seenThreadSequence ?? 0;
    setMermaidPreviews(documentResponse.diagramPreviews, documentResponse.diagramPalette);
    ledgerReadOnly = Boolean(documentResponse.readOnly);
    readOnly = ledgerReadOnly || documentResponse.bodyEditable === false;
    editorRoot.toggleAttribute("data-readonly", readOnly);
    fileActions.update(revealAvailable, readOnly);
    document.title = filenameStem(currentPath);
    const prepared = prepareMarkdown(documentResponse.body);
    currentFrontmatter = prepared.frontmatter;
    setDiagramRenderer(currentFrontmatter);
    let insertItems: import("./selection-ui").InsertMenuItem[] = [];
    const nextSelectionUi = createSelectionUi({
      insertItems: () => insertItems,
      onNotice: (message) => chrome.setNotice(message),
      contextItems: (view, event) => reviewMenu.items(view, event),
      onCodeNote: (view) => {
        const anchor = captureAnchor(view, currentBodyRevision);
        if (anchor) nextAnnotationUi.openNoteComposer(anchor);
      },
    });
    let nextAnnotationUi!: AnnotationUiController;
    const nextCrepe = new Crepe({
      root: editorRoot,
      defaultValue: prepared.editorMarkdown,
      features: { [Crepe.Feature.TopBar]: true, [Crepe.Feature.BlockEdit]: false },
      featureConfigs: {
        // Crepe falls back on an empty string; whitespace keeps language filters icon-free.
        [Crepe.Feature.CodeMirror]: { searchIcon: " ", renderPreview: renderMermaidPreview, previewOnlyByDefault: true, previewLoading: "Rendering diagram…" },
        [Crepe.Feature.ImageBlock]: {
          proxyDomURL: loadImageDisplayUrl,
          onUpload: async file => {
            try {
              if (readOnly) throw new Error("This document is read-only.");
              if (file.size > INPUT_LIMITS.imageUpload) throw new Error("Image exceeds 10 MiB.");
              const { source } = await api<{ source: string }>(`api/image?name=${encodeURIComponent(file.name)}`, {
                method: "POST", body: file,
                headers: { "content-type": file.type, "x-tether-location-version": String(currentLocationVersion) },
              });
              await rememberUploadedImage(source, file);
              return source;
            } catch (error) { chrome.setNotice((error as Error).message); throw error; }
          },
        },
        [Crepe.Feature.Placeholder]: { text: "..." },
        [Crepe.Feature.TopBar]: {
          headingOptions: [
            { label: "P", level: null },
            { label: "H1", level: 1 },
            { label: "H2", level: 2 },
            { label: "H3", level: 3 },
            { label: "H4", level: 4 },
            { label: "H5", level: 5 },
            { label: "H6", level: 6 },
          ],
          buildTopBar: (builder) => {
            const names: Record<string, string> = {
              "bullet-list": "Bulleted list", "ordered-list": "Numbered list", "task-list": "Task list",
              image: "Image", table: "Table", "code-block": "Code block", math: "Math block", quote: "Blockquote", hr: "Horizontal rule",
            };
            insertItems = builder.build().flatMap(group => group.items).flatMap(item => {
              const label = names[item.key];
              if (!label || !item.onRun || !item.icon) return [];
              return [{ label, icon: item.icon, canRun: () => !blockReviewEdit(), run: () => nextCrepe.editor.action(ctx => item.onRun!(ctx)) }];
            });
            insertItems.push({ label: "Footnote", icon: footnoteIcon, canRun: () => !blockReviewEdit(), run: () => nextSelectionUi.openFootnote(nextCrepe.editor.ctx.get(editorViewCtx)) });
            builder.getGroup("block").clear();
            const group = builder.getGroup("formatting");
            group.addItem("footnote", { icon: footnoteIcon, active: () => false, onRun: ctx => nextSelectionUi.openFootnote(ctx.get(editorViewCtx)) });
            const item = group.group.items.pop()!;
            group.group.items.splice(group.group.items.findIndex(item => item.key === "strikethrough") + 1, 0, item);
          },
        },
        [Crepe.Feature.Toolbar]: {
          buildToolbar: (builder) => {
            const functions = builder.getGroup("function");
            functions.group.items = functions.group.items.filter(item => item.key !== "code" && item.key !== "latex");
            functions.addItem("note", {
              icon: reviewNoteIconSvg,
              label: "Add note",
              active: () => false,
              onRun: (ctx) => {
                const view = ctx.get(editorViewCtx);
                const anchor = captureAnchor(view, currentBodyRevision);
                if (anchor) nextAnnotationUi.openNoteComposer(anchor);
              },
            });
          },
        },
      },
    });
    configureVisualAnnotations({
      createDrawer: (...args) => nextAnnotationUi.createVisualDrawer(...args),
      threads: () => normalizeThreads(annotationState),
      setVisualThreadCurrent: (id, current) => nextAnnotationUi.setVisualThreadCurrent(id, current),
      selectThread: thread => annotationUi?.openThread(thread.id),
      prepare: async (anchor, doc) => {
        if (ledgerReadOnly || (!readOnly && !(await save()))) throw new Error("Save the document before selecting a region.");
        if (generation !== documentGeneration || doc !== getEditorView()?.state.doc) throw new Error("The document changed. Reopen the visual and select again.");
        const visual = anchor.visual!;
        const uploaded = visual.kind === "image" ? uploadedImageRevision(visual.source) : undefined;
        const loaded = uploaded ? { revision: uploaded } : visual.kind === "image" ? await api<{revision:string|null}>(`api/visual-source?src=${encodeURIComponent(visual.source)}`) : null;
        return { ...anchor, visual: { ...visual, ...(loaded?.revision ? { sourceRevision: loaded.revision } : {}) }, bodyRevision: currentBodyRevision };
      },
      save: async (anchor, evidenceData, body, operationId, thread) => {
        if (anchor.bodyRevision !== currentBodyRevision || currentMarkdown() !== savedEditorMarkdown || generation !== documentGeneration) throw new Error("The document changed. Select a new region.");
        await postAnnotation(thread ? "/api/annotations/reanchor" : "/api/annotations", { type: thread ? "reanchor" : "note", body, anchor, evidenceData, currentVisualRevision: anchor.visual!.layoutRevision, operationId, expectedBodyRevision: anchor.bodyRevision, ...(thread ? { threadId: thread.id, expectedThreadSequence: thread.seq } : {}) }, generation, currentPath);
        if (thread) { const updated=normalizeThreads(annotationState).find(t=>t.id===thread.id);if(updated)Object.assign(thread,updated); }
      },
    });
    nextAnnotationUi = createAnnotationUi({
      root: annotationsRoot,
      fileControl: fileActions.root,
      turnControl: turnControls.root,
      editorRoot,
      getEditorView,
      onNotice: (message) => chrome.setNotice(message),
      onVisibleThreadsChange: setVisualThreads,
      onSelectThread: (thread) => { if (thread.anchor.visual) void revealVisualThread(thread).catch(error => chrome.setNotice(error.message)); },
      onRedraw: (thread) => { void revealVisualThread(thread, true).catch(error => chrome.setNotice(error.message)); },
      onReanchor: async (thread, anchor) => {
        const doc=getEditorView()?.state.doc;
        if (!(await save()) || doc!==getEditorView()?.state.doc) throw new Error("The document changed while saving. Select again.");
        await postAnnotation("/api/annotations", { type: "reanchor", threadId: thread.id, anchor: { ...anchor, bodyRevision: currentBodyRevision }, expectedBodyRevision: currentBodyRevision, expectedThreadSequence: thread.seq, operationId: crypto.randomUUID() }, generation, currentPath);
      },
      localActor,
      identity: identities.get,
      onAgentMenu: (id, x, y) => agentMenu.open(id, x, y, undefined, 'author'),
      onPendingCountChange: (count) => {
        pendingCount.textContent = String(count);
        pendingCount.hidden = count === 0;
        noteButton.title = count ? `Threads · ${count} ${count === 1 ? "needs" : "need"} your attention` : "Threads";
        noteButton.setAttribute("aria-label", noteButton.title);
      },
      onRailOpenChange: (open) => {
        noteButton.classList.toggle("is-active", open);
        noteButton.setAttribute("aria-pressed", String(open));
      },
      onDrawerChange: schedulePosition,
      onCreateNote: async ({ body, anchor }) => {
        const selectedDoc = getEditorView()?.state.doc;
        const annotationPath = currentPath;
        if (documentResponse.readOnly || (!readOnly && !(await save()))) throw new Error("Save the document before adding a note.");
        if (generation !== documentGeneration || annotationPath !== currentPath) throw new Error("The document changed before the note was sent.");
        if (selectedDoc !== getEditorView()?.state.doc) throw new Error("The document changed while saving. Submit the note again.");
        const revision = currentBodyRevision;
        await postAnnotation("/api/annotations", { type: "note", body, anchor: { ...anchor, bodyRevision: revision }, expectedBodyRevision: revision }, generation, annotationPath);
      },
      onReply: async ({ thread, body }) => postAnnotation("/api/annotations/reply", { threadId: thread.id, body }, generation, currentPath),
      onResolve: async (thread) => postAnnotation("/api/annotations/resolve", { threadId: thread.id }, generation, currentPath),
      onReopen: async (thread) => postAnnotation("/api/annotations/reopen", { threadId: thread.id }, generation, currentPath),
      onEdit: async ({ thread, targetId, body }) => postAnnotation("/api/annotations/edit", { threadId: thread.id, targetId, body }, generation, currentPath),
      onDelete: async ({ thread, targetId }) => postAnnotation("/api/annotations/delete", { threadId: thread.id, targetId }, generation, currentPath),
    });
    railResize?.destroy();
    railResize = createRailResize(document.querySelector('#workspace')!, annotationsRoot.querySelector('.wm-annotation-rail')!,
      width => api('api/preferences', { method: 'PUT', body: JSON.stringify({ railWidth: width }) }),
      error => chrome.setNotice(`Could not save threads width: ${String(error)}`));
    railResize.update(appearance.railWidth);
    const annotationPlugin = $prose(() => nextAnnotationUi.plugin);
    nextCrepe.editor.config(ctx => ctx.update(uploadConfig.key, previous => ({
      ...previous,
      enableHtmlFileUploader: true,
      // Settle each file separately so a rejected image cannot discard successful
      // uploads. onUpload reports errors; returning a fragment clears the placeholder.
      uploader: async (files, ...args) => {
        const results = await Promise.allSettled(Array.from(files, async file => {
          const single = new DataTransfer();
          single.items.add(file);
          return previous.uploader(single.files, ...args);
        }));
        return results.reduce((fragment, result) => result.status === "fulfilled"
          ? fragment.append(Fragment.from(result.value)) : fragment, Fragment.empty);
      },
    })));
    nextCrepe.editor.config(configureFootnotes);
    nextCrepe.editor.config(configureEditorKeymaps);
    nextCrepe.editor.config(ctx => ctx.update(codeBlockConfig.key, config => ({ ...config, extensions: [
      ...codeEditorSetup,
      createCodeReviewGuard(() => !!getEditorView() && !!reviewState(getEditorView()!), () => reviewEditing.blocked()),
    ] })));
    nextCrepe.editor.config(configureMarkdownSerialization);
    nextCrepe.editor.config(ctx => ctx.update(editorStateOptionsCtx, previous => options => initialReaderSelection(previous(options))));
    const reviewBarPlugin = $prose(() => new Plugin({ view: () => ({ update(view, previous) {
      const review = reviewKey.getState(view.state), before = reviewKey.getState(previous);
      if (review === before || crepe !== nextCrepe) return;
      queueMicrotask(syncReviewBar);
      // A change marked seen is stored, so a reader that loads mid-review shows it as seen.
      if (review && before && review.marks !== before.marks) {
        void api('api/review', { method: 'PUT', body: JSON.stringify({ bodyRevision: review.baseRevision, marks: review.marks }) }).catch(() => {});
      }
      // A revert can return the document to the version Milkdown's listener last saw, so save directly.
      if (view.state.doc !== previous.doc && reviewKey.getState(previous)) queueMicrotask(scheduleSave);
      if (reviewKey.getState(previous) && !reviewKey.getState(view.state)) {
        const generation = documentGeneration, path = currentPath;
        queueMicrotask(async () => {
          if (generation !== documentGeneration || path !== currentPath || !(await save())) return;
          if (generation !== documentGeneration || path !== currentPath || reviewState(view)) return;
          // Retention advances only after review finishes and any reverts are saved.
          // An unavailable server leaves history retained for the next review.
          await api('api/reviewed', { method: 'POST', body: JSON.stringify({ bodyRevision: currentBodyRevision }) }).catch(() => {});
        });
      }
    } }) }));
    nextCrepe.editor.remove(tableBlockView);
    nextCrepe.editor.use(resizableTableView).use(columnResizingPlugin).use(tableLayoutsPlugin(() => tableLayouts, layouts => { tableLayouts = layouts; persistPosition(); })).use(headingAnchors).use(diagramViewer).use(codeToolbar).use(footnoteOrdering).use(reviewBarPlugin).use(nextSelectionUi.plugin).use(annotationPlugin).use(incomingDiffPlugins);
    try { await nextCrepe.create(); }
    catch (error) { nextSelectionUi.destroy(); nextAnnotationUi.destroy(); throw error; }
    if (signal?.aborted || generation !== documentGeneration) { nextSelectionUi.destroy(); nextAnnotationUi.destroy(); await nextCrepe.destroy(); signal?.throwIfAborted(); return; }
    crepe = nextCrepe;
    selectionUi = nextSelectionUi;
    annotationUi = nextAnnotationUi;
    const view = getEditorView();
    if (view) {
      canvas = createCanvas(view, updateNotice, updateButton);
      view.setProps({
        handleScrollToSelection: scrollSelectionIntoView,
        handleDOMEvents: {
          // Bypass ProseMirror's built-in Mod-b suppression without cancelling host delivery.
          keydown: (_view, event) => event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'b',
        },
        // File payloads take precedence over clipboard HTML (which may contain
        // a temporary file URL); otherwise Milkdown's clipboard plugin wins.
        handlePaste: (view, event, slice) => {
          if (!view.editable || !Array.from(event.clipboardData?.files ?? []).some(file => file.type.startsWith("image/"))) return false;
          const upload = uploadPlugin.plugin();
          return upload.props.handlePaste?.call(upload, view, event, slice) ?? false;
        },
      });
      // A fresh reader starts at the top; reading-anchor preservation is for later zooms.
      canvas.setScale(chrome.getZoom() / 100, { preserveScroll: false });
      registerDocumentRevision(view.state.doc, currentBodyRevision);
      nextAnnotationUi.attachEditorView(view);
      document.title = documentTabTitle(currentPath, view.state.doc);
    }
    integrateToolbarControls();
    labelCrepeTools();
    toolbarLabelObserver = new MutationObserver(labelCrepeTools);
    toolbarLabelObserver.observe(editorRoot, { childList: true, subtree: true });
    const editorElement = editorRoot.querySelector<HTMLElement>(".ProseMirror");
    editorElement?.setAttribute("spellcheck", "false");
    if (readOnly) { crepe.setReadonly(true); editorElement?.setAttribute("contenteditable", "false"); }
    savedEditorMarkdown = crepe.getMarkdown();
    crepe.on((listener) => listener.markdownUpdated(() => {
      const currentView = getEditorView();
      if (currentView) document.title = documentTabTitle(currentPath, currentView.state.doc);
      scheduleSave();
    }));
    applyAnnotationState(documentResponse.annotations);
    if (readOnly) {
      chrome.setNotice(documentResponse.bodyEditable === false && !documentResponse.readOnly
        ? "Reading and adding notes. Document editing is unavailable in this session."
        : `Read-only: ${documentResponse.ledgerError ?? "Malformed annotation ledger."}`, 0);
    } else {
      chrome.setNotice("");
    }
  } finally { if (generation === documentGeneration) switching = false; }
  if (generation !== documentGeneration) return;
  // Bootstrap already carries annotations. Network refresh belongs to the
  // reconnect loop, after the draft has been recovered and editing is enabled.
}

async function beginIncomingReview(generation = documentGeneration, path = currentPath): Promise<void> {
  if (!crepe || !currentPath || saveInFlight) return;
  const disk = await api<DocumentResponse>("api/file");
  if (generation !== documentGeneration || path !== currentPath) return;
  if (disk.bodyRevision === currentBodyRevision) {
    if (disk.ledgerRevision !== currentLedgerRevision) await refreshAnnotations();
    return;
  }
  if (sourceEditor) { showConflict(); return; }
  if (saveInFlight || currentMarkdown() !== savedEditorMarkdown) { showConflict(); return; }
  const record = await api<ReviewRecord>("api/review").catch(() => null);
  if (generation !== documentGeneration || path !== currentPath || !crepe) return;
  if (saveInFlight || currentMarkdown() !== savedEditorMarkdown) { showConflict(); return; }
  // The editor adopts the disk version; review draws what changed over it.
  const prepared = prepareMarkdown(disk.body);
  const adopted = reviewFile(record, prepared.editorMarkdown);
  if (!adopted) { showConflict(); return; }
  currentFrontmatter = prepared.frontmatter;
  currentBodyRevision = disk.bodyRevision;
  currentLocationVersion = disk.locationVersion ?? currentLocationVersion;
  diskBody = disk.body;
  currentLedgerRevision = disk.ledgerRevision;
  savedEditorMarkdown = currentMarkdown();
  registerDocumentRevision(adopted, disk.bodyRevision);
  applyAnnotationState(disk.annotations);
  await draftPersistence.clear();
  syncReviewBar();
  if (await recordReadIfNothingToReview()) return;
  void loadReviewAuthors(generation, path);
}
/**
 * Adopt the file's text and review it against the version the human last read in any reader, with
 * the changes he marked seen applied. With no last read on record, against what this reader shows.
 */
function reviewFile(record: ReviewRecord | null, editorMarkdown: string): ProseMirrorNode | null {
  if (!crepe) return null;
  const read = record?.lastRead;
  const stored = read ? storedBaseline(crepe.editor, prepareMarkdown(read.body).editorMarkdown, record!.marks) : null;
  return startIncomingDiff(crepe.editor, editorMarkdown, stored ? read!.bodyRevision : currentBodyRevision, stored ?? undefined);
}
/**
 * A reader that shows a version with no review drawn over it, including after a change the review
 * doesn't draw, has read that version. True when it recorded so.
 */
async function recordReadIfNothingToReview(): Promise<boolean> {
  const view = getEditorView();
  if (view && reviewState(view)) return false;
  await api('api/reviewed', { method: 'POST', body: JSON.stringify({ bodyRevision: currentBodyRevision }) }).catch(() => {});
  return true;
}
/**
 * A reader that opens a document resumes the review of what changed since the human last read it.
 * With nothing pending, it records the version it shows as read.
 */
async function resumeReview(record: ReviewRecord, generation = documentGeneration, path = currentPath): Promise<void> {
  if (!crepe || readOnly || sourceEditor) return;
  if (record.lastRead?.bodyRevision === currentBodyRevision) return;
  const adopted = record.lastRead ? reviewFile(record, prepareMarkdown(diskBody).editorMarkdown) : null;
  if (record.lastRead && !adopted) return;
  if (await recordReadIfNothingToReview() || !adopted) return;
  savedEditorMarkdown = currentMarkdown();
  registerDocumentRevision(adopted, currentBodyRevision);
  syncReviewBar();
  void loadReviewAuthors(generation, path);
}
/** Color changes by author once the daemon can say who wrote each revision. */
async function loadReviewAuthors(generation: number, path: string): Promise<void> {
  const view = getEditorView(), state = view ? reviewState(view) : null;
  if (!crepe || !view || !state?.baseRevision) return;
  const target = view.state.doc;
  let chain: RevisionChain;
  try { chain = await api<RevisionChain>(`api/revisions?from=${encodeURIComponent(state.baseRevision)}`); }
  catch { return; }
  if (generation !== documentGeneration || path !== currentPath || getEditorView()?.state.doc !== target) return;
  const spans = authorsFromChain(crepe.editor, chain, body => prepareMarkdown(body).editorMarkdown);
  if (!spans) return;
  identities.want(spans.map(span => span.authorId).filter((id): id is string => Boolean(id)));
  setReviewAuthors(view, spans);
}
let acknowledgementRevision = "";
type DocumentState = Extract<ReaderEvent, { type: "document" }>;
/** The latest document state the service sent. */
let documentState: DocumentState | undefined;
let documentWork: Promise<void> = Promise.resolve();
/** Bring the reader up to the latest state the service sent. One at a time, and safe to repeat. */
function catchUp(): Promise<void> {
  const work = documentWork.then(() => documentState && applyDocumentState(documentState));
  documentWork = work.catch(() => {});
  return work;
}
async function applyDocumentState(state: DocumentState, generation = documentGeneration, path = currentPath): Promise<void> {
  try {
    identities.observe(state.identityRevision);
    if (generation !== documentGeneration || path !== currentPath) return;
    if (state.path && state.path !== currentPath) {
      currentPath = state.path;
      path = state.path;
      const view = getEditorView();
      document.title = view ? documentTabTitle(currentPath, view.state.doc) : filenameStem(currentPath);
    }
    if (disconnected) { disconnected = false; chrome.setNotice(""); }
    // A failure the service reported earlier no longer applies.
    chrome.clearNotice(errorNotice);
    if (!currentPath || saveInFlight) return;
    if (unconfirmedSave) { await confirmSave(); return; }
    if (readOnly && state.bodyRevision !== currentBodyRevision) {
      const disk = await loadDocument();
      if (generation !== documentGeneration || path !== currentPath || !crepe) return;
      const previous = diskBody, prepared = prepareMarkdown(disk.body);
      setMermaidPreviews(disk.diagramPreviews, disk.diagramPalette);
      switching = true;
      try {
        const changes = updateReaderBody(crepe.editor, prepared.editorMarkdown);
        currentBodyRevision = disk.bodyRevision; currentFrontmatter = prepared.frontmatter;
        currentLocationVersion = disk.locationVersion ?? currentLocationVersion;
        diskBody = disk.body; savedEditorMarkdown = crepe.getMarkdown();
        currentLedgerRevision = disk.ledgerRevision;
        sourceEditor?.replaceBody(disk.body);
        applyAnnotationState(disk.annotations);
        changesInspector.record(previous, disk.body, changes);
      } finally { switching = false; }
      return;
    }
    if (state.ledgerRevision !== currentLedgerRevision || state.acknowledgementRevision !== acknowledgementRevision) {
      await refreshAnnotations(generation, path);
      acknowledgementRevision = state.acknowledgementRevision;
    }
    if (state.bodyRevision !== currentBodyRevision) await beginIncomingReview(generation, path);
  } catch (error) {
    const failure = error as ApiFailure;
    if (enterReadOnly(failure)) return;
    // The file couldn't be read, as when a writer was midway through it: the socket stays open, as for a failure the
    // service sends, and the service says when it can read the file again.
    if (errorCategory(failure) !== "file") throw error;
    showFailure(failure);
  }
}
/** A document whose review data can't be read opens read-only. True when the failure was that. */
function enterReadOnly(error: ApiFailure): boolean {
  if (error.status === 422) {
    readOnly = true;
    editorRoot.toggleAttribute("data-readonly", true);
    crepe?.setReadonly(true);
    ledgerReadOnly = true;
    if (sourceEditor) sourceEditor.setReadOnly(true);
    fileActions.update(revealAvailable, true);
    editorRoot.querySelector<HTMLElement>(".ProseMirror")?.setAttribute("contenteditable", "false");
    chrome.setNotice(`Read-only: ${error.message}`, 0);
    return true;
  }
  return false;
}
let folioDrawer: ReturnType<typeof mountFolioDrawer> | undefined;
async function start(signal: AbortSignal): Promise<void> {
  const bootstrap = await api<SessionBootstrap>("api/bootstrap", { signal });
  signal.throwIfAborted();
  const folioButton = document.getElementById("toggle-folio") as HTMLButtonElement | null;
  if (folioButton && !folioDrawer) folioDrawer = mountFolioDrawer(folioButton, openFolioBrowser, bootstrap.document.documentId,
    width => api('api/preferences', { method: 'PUT', body: JSON.stringify({ folioWidth: width }) }),
    error => chrome.setNotice(`Could not save Folio width: ${String(error)}`));
  tableLayouts = bootstrap.tableLayouts ?? [];
  if (bootstrap.updateControls && !updates) { updates = mountUpdates(); setupNotice = createSetupNotice(new URL("api", location.href).pathname); }
  pageOpensLinks = bootstrap.capabilities?.pageOpensLinks === true;
  hostOpensWebLinks = bootstrap.capabilities?.hostOpensWebLinks === true;
  revealAvailable = bootstrap.capabilities?.revealFile === true;
  fileActions.update(revealAvailable, readOnly, bootstrap.directoryPicker === true);
  stopFind?.();
  stopFind = bootstrap.capabilities?.pageFind ? installReaderFind(getEditorView) : undefined;
  installDiagramTrace();
  initializing = true;
  editorRoot.inert = true;
  annotationsRoot.inert = true;
  themePicker?.destroy();
  try {
    themePicker = createThemePicker(themeButton, themeMenu, editorRoot, {
      initialTheme: bootstrap.preferences.theme,
      paseoTheme: bootstrap.preferences.paseoTheme,
      customThemes: bootstrap.preferences.customThemes,
      makerButton: document.querySelector<HTMLButtonElement>("#theme-maker")!,
      persist: (mutation) => api("api/preferences", { method: "PUT", body: JSON.stringify(mutation) }),
      onError: (message) => chrome.setNotice(message),
    });
    applyAppearance(bootstrap.preferences);
    chrome.setZoom(bootstrap.zoom ?? 100);

    await openDocument(false, bootstrap.document as DocumentResponse, signal);
    signal.throwIfAborted();
    const draft = bootstrap.draft;
    const recovery = recoverDraft(bootstrap.document, draft);
    if (recovery && crepe) {
      const prepared = prepareMarkdown(recovery.body);
      currentFrontmatter = prepared.frontmatter;
      currentBodyRevision = recovery.baseRevision;
      // The recovered text keeps the generation it was written against, unknown included, in every save and draft.
      currentLocationVersion = recovery.locationVersion;
      if (recovery.conflicted) showConflict(RECOVERED_DRAFT_CONFLICT_MESSAGE);
      crepe.editor.action(replaceAll(prepared.editorMarkdown));
      if (!recovery.conflicted) chrome.setNotice(RECOVERED_DRAFT_NOTICE);
    } else if (bootstrap.review) await resumeReview(bootstrap.review);
    signal.throwIfAborted();
    // Font and canvas layout can otherwise clamp a restored position to zero.
    await Promise.race([document.fonts.ready, new Promise(resolve => setTimeout(resolve, 1000))]);
    await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    // The drawer can narrow the page, and the review's markings are drawn by now: the scroll comes last.
    if (bootstrap.drawer && location.hash !== "#tether-threads") annotationUi?.restoreDrawer(bootstrap.drawer);
    if (canvas) canvas.scroller.scrollTop = bootstrap.scroll ?? draft?.scroll ?? 0;
    if (location.hash === "#tether-threads") annotationUi?.setRailOpen(true);
    else if (location.hash) scrollToDocumentAnchor(editorRoot, location.hash, false);
    signal.throwIfAborted();
    initialized = true;
  } finally {
    initializing = false;
    editorRoot.inert = !initialized;
    annotationsRoot.inert = !initialized;
  }
}

let tableLayouts: TableLayout[] = [];
let positionTimer: number | undefined;
function persistPosition(keepalive = false): void {
  clearTimeout(positionTimer);
  if (!initialized || initializing) return;
  void api("api/position", { method: "POST", body: JSON.stringify({ scroll: canvas?.scroller.scrollTop ?? 0, zoom: chrome.getZoom(), tableLayouts, drawer: annotationUi?.drawer() ?? undefined }), keepalive }).catch(() => {});
}
function schedulePosition(): void {
  if (!initialized || initializing) return;
  clearTimeout(positionTimer);
  positionTimer = window.setTimeout(() => persistPosition(), 150);
}
addEventListener("scroll", (event) => {
  if (event.target === canvas?.scroller) schedulePosition();
}, { passive: true, capture: true });

noteButton.addEventListener("click", () => {
  if (!annotationUi) return;
  const open = !annotationUi.isRailOpen();
  annotationUi.setRailOpen(open);
});
sourceButton.addEventListener('click', async () => {
  sourceButton.disabled = true;
  try {
    if (!crepe || conflicted) { chrome.setNotice('Resolve the file conflict before switching views.'); return; }
    const reviewView = getEditorView();
    if (reviewView && reviewState(reviewView)) { chrome.setNotice('Finish reviewing changes before switching views.'); return; }
    if (!readOnly && !(await save())) return;
    if (sourceEditor) {
      const fraction = sourceEditor.scroller.scrollTop / Math.max(1, sourceEditor.scroller.scrollHeight - sourceEditor.scroller.clientHeight);
      await openDocument(true);
      if (canvas) canvas.scroller.scrollTop = fraction * (canvas.scroller.scrollHeight - canvas.scroller.clientHeight);
      return;
    }
    const fraction = canvas ? canvas.scroller.scrollTop / Math.max(1, canvas.scroller.scrollHeight - canvas.scroller.clientHeight) : 0;
    sourceEditor = createSourceEditor(diskBody, readOnly, scheduleSave);
    savedEditorMarkdown = diskBody;
    selectionUi?.close();
    annotationUi?.setRailOpen(false);
    annotationUi?.closeFootnotePopover();
    noteButton.disabled = true;
    canvas?.shell.classList.add('wm-source-mode');
    canvas?.scroller.before(sourceEditor.dom);
    sourceEditor.scroller.scrollTop = fraction * (sourceEditor.scroller.scrollHeight - sourceEditor.scroller.clientHeight);
    sourceButton.setAttribute('aria-pressed', 'true');
    sourceEditor.focus();
  } catch (error) { chrome.setNotice(`Could not switch source view: ${(error as Error).message}`); }
  finally { sourceButton.disabled = false; }
});
reloadButton.addEventListener("click", async () => {
  await draftPersistence.clear();
  await openDocument(true);
  const record = await api<ReviewRecord>("api/review").catch(() => null);
  if (record) await resumeReview(record);
});
async function exportReview(): Promise<void> {
  if (!(await save())) return;
  try {
    const review = await api("api/export", { method: "POST" });
    const url = URL.createObjectURL(new Blob([JSON.stringify(review, null, 2)], { type: "application/json" }));
    const link = document.createElement("a"); link.href = url; link.download = `${filenameStem(currentPath)}.tether`;
    link.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
  } catch (error) { chrome.setNotice(`Export failed: ${(error as Error).message}`, 0); }
}
function finishReview(): void {
  const view = getEditorView();
  if (view) endIncomingDiff(view);
  syncReviewBar();
}
saveReviewButton.addEventListener("click", finishReview);
revertReviewButton.addEventListener("click", () => { const view = getEditorView(); if (view && !readOnly) revertAllHunks(view); syncReviewBar(); });
// Hosts that turn a page's new tab into their own tab let the reader open
// documents directly, still inside the click, so no host round trip moves focus.
let pageOpensLinks = false;
document.addEventListener("click", (event) => {
  const link = event.target instanceof Element ? event.target.closest<HTMLAnchorElement>("a[href]") : null;
  if (!link || (!editorRoot.contains(link) && !link.closest("[data-note-body]"))) return;
  const href = link.getAttribute("href") ?? "";
  const target = localDocumentLink(href);
  const fragment = href.startsWith('#') ? href : target?.format === 'wikilink' && target.target.startsWith('#') ? linkFragment(target.target, target.format) : '';
  if (fragment) {
    event.preventDefault(); event.stopPropagation();
    // Scrolling within the current reader needn't navigate the host's web tab.
    if (!scrollToDocumentAnchor(editorRoot, fragment)) chrome.setNotice('That anchor was not found in this document.');
    return;
  }
  if (!target) return;
  event.preventDefault();
  event.stopPropagation();
  if (pageOpensLinks && opensAsDocument(target)) {
    const opener = document.createElement("a");
    opener.href = documentLinkPath(target);
    opener.target = "_blank";
    opener.rel = "noopener";
    opener.click();
    return;
  }
  void (async () => {
    try { await api("api/open", { method: "POST", body: JSON.stringify(target) }); }
    catch (error) {
      if ((error as Error & { code?: string }).code !== "restore_required") throw error;
      const generation = documentGeneration;
      if (await requestConfirmation({ message: "This document has been archived. Restore it?", title: "Restore document", confirmLabel: "Restore", trigger: link }) && generation === documentGeneration) {
        await api("api/open", { method: "POST", body: JSON.stringify({ ...target, restoreArchived: true }) });
      }
    }
  })().catch((error) => chrome.setNotice(`Could not open link: ${(error as Error).message}`, 0));
}, true);
addEventListener('hashchange', () => {
  if (location.hash === '#tether-threads') annotationUi?.setRailOpen(true);
  else scrollToDocumentAnchor(editorRoot, location.hash);
});
// Where the page's new windows go nowhere (a Paseo plugin panel), web links open in the default browser.
let hostOpensWebLinks = false;
document.addEventListener("click", (event) => {
  const link = event.target instanceof Element ? event.target.closest<HTMLAnchorElement>("a[href]") : null;
  if (!hostOpensWebLinks || event.defaultPrevented || !link || link.target !== "_blank" || !/^https?:$/.test(link.protocol)) return;
  event.preventDefault();
  void api("api/web-link", { method: "POST", body: JSON.stringify({ url: link.href }) })
    .catch((error) => chrome.setNotice(`Could not open link: ${(error as Error).message}`, 0));
});
document.addEventListener("keydown", (event) => {
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") { event.preventDefault(); void save(); }
});
const reportSeen = createSeenReporter(
  () => !initialized || switching || disconnected || !crepe || !currentBodyRevision ? null
    : { bodyRevision: currentBodyRevision, threadSequence: annotationState.maxSequence ?? 0 },
  marker => api("api/seen", { method: "POST", body: JSON.stringify(marker) }),
);
addEventListener("focus", () => { void reportSeen(); });
document.addEventListener("visibilitychange", () => { void reportSeen(); });
addEventListener("tether-host-state", () => { void reportSeen(); });
let errorNotice = 0;
// Reconnecting makes the service compare the file again.
const reconnect = () => { if (viewIsVisible()) { connection.pause(); connection.wake(); } };
const errorActions: Record<ErrorAction, NoticeAction> = {
  retry: { label: "Retry", run: reconnect },
  "show-in-folder": { label: "Show in Folder", run: () => { void api("api/file/reveal", { method: "POST" }).catch(error => chrome.setNotice(error.message, 0)); } },
  reload: { label: "Reload", run: () => location.reload() },
};
function showFailure(failure: ApiFailure): ReturnType<typeof describeError> {
  const shown = describeError(failure);
  // Before the first load the host's abilities are unknown; only macOS can reveal, and the reader runs on the service's machine.
  const actions = shown.actions.filter(action => action !== "show-in-folder" || revealAvailable || !initialized && navigator.platform.startsWith("Mac")).map(action => errorActions[action]);
  errorNotice = chrome.setNotice([shown.message, shown.detail, shown.fix].filter(Boolean).join(" "), 0, actions);
  return shown;
}
/** Why the service isn't watching this file's folder, while the reader shows it. */
let watchReason: string | undefined, watchNotice = 0;
function showUnwatched(reason?: string): void {
  if (reason === watchReason) return;
  if (watchReason) chrome.clearNotice(watchNotice);
  watchReason = reason;
  if (reason) watchNotice = chrome.setNotice(`Tether isn't watching this file: ${reason}. Changes made outside Tether will appear when you return to this document.`, 0, [errorActions.retry]);
}
async function receive(event: ReaderEvent): Promise<void> {
  if (event.type === "document") {
    documentState = event;
    await catchUp();
    showUnwatched(event.unwatched);
    // Retry the latest editor state, not an obsolete failed draft request.
    await persistDraft();
    await reportSeen();
  } else if (event.type === "turns") {
    const agents = event.agents as TurnAgent[];
    identities.want(agents.map(agent => agent.agentId));
    identities.observe(event.identityRevision);
    turnAgents = agents;
    turnControls.update(agents);
  } else if (event.type === "preferences") {
    const preferences = event.preferences as SessionBootstrap["preferences"];
    themePicker?.update(preferences);
    applyAppearance(preferences);
  } else if (event.type === "service") {
    noteCommand(event.command);
  } else if (event.type === "quit") {
    noteQuit();
  } else if (event.type === "updates") {
    updates?.receive(event.status);
    setupNotice?.render((event.status as { setupNotice?: SetupNotice | null } | undefined)?.setupNotice);
  } else if (event.type === "error") {
    const failure: ApiFailure = Object.assign(new Error(event.error.message), { status: event.status, code: event.error.code, details: event.error.details });
    // A view without access closes its socket and waits for the reader to look again.
    if (errorCategory(failure) === "access") throw failure;
    // Otherwise the service could not read the file. The socket stays open: the service says when it can again.
    if (!enterReadOnly(failure)) showFailure(failure);
  }
}
/**
 * Loads the document once, then holds its event socket open. A load that may pass by itself retries on the
 * request terms; a closed socket reconnects on the live-connection terms. Meanwhile only the loading animation
 * shows. When the retries keep failing, or the service refuses, the reader stops and says what to do.
 */
const progress = document.querySelector<HTMLElement>("#progress")!;
/** While Tether can't be reached: why, when the page or Paseo knows, else the ring alone. */
let outageShown = false;
const outage = createOutage(({ notice, ring }) => {
  outageShown = Boolean(notice);
  chrome.clearNotice(errorNotice);
  if (notice) errorNotice = chrome.setNotice([notice.message, notice.fix].filter(Boolean).join(" "), 0,
    notice.action ? [notice.action] : [], notice.command ? renderCommand(notice.command) : undefined);
  if (ring) setProgressStatus(progress, ring);
  progress.hidden = !ring;
}, () => connection.wake());
const connection = createReconnectLoop({
  kind: () => initialized ? "connection" : "request",
  run: async signal => {
    if (!viewIsVisible()) return;
    setProgressStatus(progress, initialized ? "Connecting to Tether…" : "Loading document…");
    progress.hidden = false;
    if (!initialized) await start(signal);
    await readerEvents(apiPath("api/events"), signal, {
      // A new subscription starts the watch again; the service says if it still can't.
      opened: () => { connection.connected(); outage.connected(); outageShown = false; chrome.clearNotice(errorNotice); progress.hidden = true; showUnwatched(undefined); },
      receive,
    });
  },
  onRetrying: () => {
    if (initialized) disconnected = true;
    // A known cause stays on screen while retrying continues, without the ring beside it.
    if (!outageShown) { setProgressStatus(progress, "Reconnecting to Tether…"); progress.hidden = false; }
    outage.retrying();
  },
  onError: error => {
    if (initialized) disconnected = true;
    if (errorCategory(error as ApiFailure) === "connection") { outage.stopped(); return; }
    progress.hidden = true;
    showFailure(error as ApiFailure);
  },
});
// Looking again is the user's action: a reader that isn't connected tries again at once.
addEventListener("focus", () => { if (viewIsVisible()) connection.wake(); });
addEventListener("pageshow", () => { if (viewIsVisible()) connection.wake(); });
addEventListener("online", () => { if (viewIsVisible()) connection.wake(); });
let lastViewVisibility = viewIsVisible();
const updateViewVisibility = () => {
  const visible = viewIsVisible();
  if (visible === lastViewVisibility) return;
  lastViewVisibility = visible;
  if (!viewIsVisible()) { persistPosition(true); void persistDraft(); connection.pause(); progress.hidden = true; }
  else connection.wake();
};
document.addEventListener("visibilitychange", updateViewVisibility);
addEventListener("tether-host-state", updateViewVisibility);
addEventListener("pagehide", event => {
  persistPosition(true);
  connection.pause();
  const body = new Blob([JSON.stringify({ clientId })], { type: "application/json" });
  navigator.sendBeacon(apiPath("api/release"), body);
  if ((event as PageTransitionEvent).persisted) return;
  connection.dispose();
  removeReviewEditingGuard();
  sourceEditor?.destroy();
  selectionUi?.destroy();
  annotationUi?.destroy();
  railResize?.destroy();
  folioDrawer?.destroy();
  toolbarLabelObserver?.disconnect();
  headingMenuCleanup?.();
  overflowMenu?.destroy();
  themePicker?.destroy();
  chrome.destroy();
  appearanceSizing.destroy();
  fileActions.destroy();
});
if (viewIsVisible()) connection.wake();


const updateButton = document.createElement("button");
updateButton.id = "update-package";
updateButton.type = "button";
updateButton.hidden = true;
updateButton.title = "Update Available";
updateButton.setAttribute("aria-label", "Update Available");
updateButton.setAttribute("aria-expanded", "false");
updateButton.setAttribute("aria-controls", "update-notice");
updateButton.innerHTML = iconSvg("package") + '<span class="update-dot" aria-hidden="true"></span>';
const updateNotice = document.createElement("aside");
updateNotice.id = "update-notice";
updateNotice.className = "tether-notice";
updateNotice.hidden = true;
updateNotice.setAttribute("aria-live", "polite");
function mountUpdates(): UpdateNotice { return mountUpdateNotice(updateNotice, new URL("api", location.href).pathname, message => chrome.setNotice(message), async () => {
  if (!initialized || initializing || switching) throw new Error("Wait for the document to finish loading.");
  await persistDraft(true);
}, false, undefined, updateButton, args => { const command = serviceCommand(args); return command ? renderCommand(command) : undefined; }); }
