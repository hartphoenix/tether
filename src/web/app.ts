import { requestConfirmation } from "./confirmation-dialog";
import { tableLayoutsPlugin, tableBlockView, resizableTableView, columnResizingPlugin } from './table-layout';
import { validTableLayouts, type TableLayout } from '../shared/table-layout';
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
import { subscribeTurns } from "./turn-events";
import { pollPreferences } from "./preferences-poll";
import { mountReaderLayout } from "./reader-layout";
import { formatMachinePath, type FileMachine } from "../shared/machine-path";
import { mountMobileFolio } from "./mobile-folio";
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
import { mountUpdateNotice } from "./update-notice";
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
import { apiErrorMessage } from "./api-error";
import { describeError, errorFacts, UNREACHABLE_CODE, type ErrorAction } from "../shared/errors";
import type { NoticeAction } from "./reader-notices";
import { createChromeControls } from "./chrome-controls";
import { createCanvas } from './canvas';
import { scrollSelectionIntoView } from './scroll-geometry';
import './canvas.css';
import { createIncomingNavigator, reviewCursors, endIncomingDiff, revertAllHunks, incomingDiffPlugins, reviewKey, reviewState, startIncomingDiff, setReviewColors, setReviewAuthors, authorsFromChain, hunkBeforeText, hunkCommentRange, selectRange, showsBefore, type RevisionChain } from "./incoming-diff";
import { createChangeReviewMenu } from "./change-review-menu";
import { documentLinkPath, localDocumentLink, opensAsDocument } from "./local-document-link";
import { prepareMarkdown, restoreMarkdown } from "../core/markdown-codec";
import { createSelectionUi, reviewNoteIconSvg, type SelectionUiController } from "./selection-ui";
import { createThemePicker } from "./themes";
import { documentTabTitle, filenameStem } from "./document-title";
import { DraftPersistence, recoverDraft } from "./draft-recovery";
import { showHistoricalReviews } from "./historical-reviews";
import { createReconnectLoop } from "./reconnect";
import { installCmuxFindCompatibility } from "./hosts/cmux-find";
import { initialReaderSelection } from "./initial-selection";
import type { SessionBootstrap } from "../shared/contracts";
import "./annotations-ui.css";
import "./chrome.css";
import "./selection-ui.css";
import "./themes.css";
import "./style.css";
import "./review.css";
import "./fonts.css";
import "./theme-maker.css";
import "./thread-layout.css";
import "./phone-reader.css";

document.addEventListener("paste", pasteTextInput);

type ServerComment = { id: string; seq: number; actor: string; createdAt: string; body: string; anchor: AnnotationThread["anchor"] };
type ServerReply = { id: string; seq: number; actor: string; createdAt: string; body: string };
type ServerThread = { id: string; unreceived: boolean; anchor?: AnnotationThread["anchor"]; latestEvent?: { seq: number }; comment: ServerComment; replies: ServerReply[]; status: "open" | "resolved"; orphan?: { status?: string }; deleted?: boolean };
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
const commentButton = document.querySelector<HTMLButtonElement>("#comment")!;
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
let sharedReader = false;
let currentLocationVersion: number | undefined;
let unconfirmedSave: { body: string; markdown: string; baseRevision: string; frontmatter?: string } | null = null;
let verifyingSave = false;
const saveConfirmation = document.createElement("span");
saveConfirmation.id = "save-confirmation";
notice.after(saveConfirmation);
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
let readerLayout: ReturnType<typeof mountReaderLayout> | undefined;
const changesInspector = createChangesInspector();
let appearanceRevision = "";
let updateMounted = false;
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
  onComment: (view, hunk) => {
    const state = reviewState(view);
    const range = hunkCommentRange(view, hunk);
    selectRange(view, range);
    const anchor = captureRange(view.state.doc, range.from, range.to, currentBodyRevision);
    if (!anchor) { chrome.setNotice("Couldn’t select this change to comment on."); return; }
    // A comment made on the earlier wording keeps that wording with it.
    const before = state && showsBefore(state, hunk) ? hunkBeforeText(view, hunk) : "";
    annotationUi?.openCommentComposer(before && state?.baseRevision ? { ...anchor, before: { exact: before, bodyRevision: state.baseRevision } } : anchor);
  },
});
let turnAgents: readonly TurnAgent[] = [];
const agentMenu = createAgentMenu({
  go: {
    send: id => turnControls.send(id),
    ready: id => turnAgents.some(agent => agent.agentId === id && agent.state === 'ready'),
    queuedSignal: id => turnAgents.find(agent => agent.agentId === id && agent.state === 'queued' && agent.delivery)?.signalId,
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
  hasRole: id => turnAgents.some(agent => agent.agentId === id && agent.delivery !== undefined),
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
  request: async agentId => {
    const sequence = annotationState.maxSequence ?? 0, generation = documentGeneration;
    const result = await api<TurnPress>('api/turn', { method: 'POST', body: JSON.stringify({ agentId, operationId: crypto.randomUUID() }) });
    if (generation === documentGeneration && result.state !== 'unavailable') {
      attentionSequence = Math.max(attentionSequence, sequence);
      applyAnnotationState(annotationState);
    }
    return result;
  },
  notice: message => chrome.setNotice(message),
  identity: identities.get,
  agentMenu: agentMenu.open,
  copyAssignment: (agent, additional) => agentMenu.copyAssignment({ agentId: agent?.agentId, additional }),
});
let stopTurns: (() => void) | undefined;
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
let appearance: { uiScale?: number; railWidth?: number; folioWidth?: number; commentTextSize?: number } = {};
function applyAppearance(value: typeof appearance) {
  appearance = value;
  document.documentElement.style.setProperty('--wm-ui-scale', String(interfaceScaleFactor(value.uiScale)));
  document.documentElement.style.setProperty('--wm-comment-text-size', `${value.commentTextSize ?? 16}px`);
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

type ApiFailure = Error & { status?: number; code?: string; details?: unknown };
/** A request that never got an answer is the only failure that means Tether can't be reached. */
async function request(pathname: string, init: RequestInit = {}): Promise<Response> {
  try {
    return await fetch(apiPath(pathname), {
      ...init,
      signal: init.signal ? AbortSignal.any([init.signal, AbortSignal.timeout(10_000)]) : AbortSignal.timeout(10_000),
      credentials: "same-origin",
      headers: { ...(init.body === undefined ? {} : { "content-type": "application/json" }), ...(currentLocationVersion === undefined || pathname === "api/bootstrap" ? {} : { "x-tether-location-version": String(currentLocationVersion) }), ...init.headers },
    });
  } catch (cause) {
    if (init.signal?.aborted) throw cause;
    throw Object.assign(new Error("Tether can't be reached.", { cause }), { code: UNREACHABLE_CODE });
  }
}
async function responseFailure(response: Response): Promise<ApiFailure> {
  const text = await response.text();
  const error: ApiFailure = new Error(apiErrorMessage(text, response.statusText));
  error.status = response.status;
  try { const payload = JSON.parse(text); error.code = payload.error?.code; error.details = payload.error?.details; } catch {}
  return error;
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
    actor: thread.comment.actor,
    createdAt: thread.comment.createdAt,
    body: thread.comment.body,
    anchor: thread.anchor ?? thread.comment.anchor,
    before: thread.comment.anchor?.before,
    replies: thread.replies,
    resolved: thread.status === "resolved",
    orphaned: thread.orphan?.status === "orphan" || thread.orphan?.status === "ambiguous",
    seq: thread.latestEvent?.seq ?? thread.comment.seq,
    deleted: thread.deleted,
    unreceived: thread.unreceived,
    hasNewActivity: changed.has(thread.id),
  }));
}
function applyAnnotationState(state: AnnotationState): void {
  annotationState = state;
  identities.want((state.threads ?? []).flatMap(thread => [thread.comment.actor, ...(thread.replies ?? []).map(reply => reply.actor)]));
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
  if (sharedReader) return;
  await api("api/draft", mutation.method === "DELETE"
    ? { method: "DELETE" }
    : { method: "POST", body: JSON.stringify(mutation.draft) });
});
function scheduleSave(): void {
  if (readOnly || switching || initializing || sharedReader && disconnected) return;
  void persistDraft();
  if (currentMarkdown() === savedEditorMarkdown || conflicted || unconfirmedSave) return;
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
    scroll: canvas?.scroller.scrollTop ?? 0,
  }, strict);
}
/** A save that may have landed is verified against the file, never shown as failed or as a lost connection. */
function isUnconfirmedSaveFailure(failure: ApiFailure): boolean {
  return errorFacts(failure.status ?? 0, failure.details).outcome === "outcome_unknown";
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
  const attempted = { markdown, body: currentContent(markdown), baseRevision: currentBodyRevision };
  try {
    const result = await api<DocumentResponse>("api/file", {
      method: "PUT",
      body: JSON.stringify({ content: attempted.body, expectedBodyRevision: attempted.baseRevision, expectedLocationVersion: currentLocationVersion }),
    });
    currentBodyRevision = result.bodyRevision;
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
      unconfirmedSave = attempted;
      chrome.setNotice("Save not yet confirmed. Your edit is retained here.", 0);
    } else if (failure.status === 409) showConflict();
    else chrome.setNotice(`Save failed: ${(error as Error).message}`, 0);
  } finally {
    saveInFlight = false;
    if (saveAgain) { saveAgain = false; if (succeeded) return await save(); }
  }
  return succeeded;
}

async function verifyUnconfirmedSave(): Promise<void> {
  if (!unconfirmedSave || verifyingSave) return;
  verifyingSave = true;
  const attempted = unconfirmedSave;
  try {
    const result = await api<{outcome:"matches_edit"|"matches_base"|"diverged";document:DocumentResponse}>("api/verify-save", {
      method: "POST", body: JSON.stringify({ body: attempted.body, expectedBodyRevision: attempted.baseRevision }),
    });
    if (unconfirmedSave !== attempted) return;
    saveConfirmation.replaceChildren();
    if (result.outcome === "matches_edit") {
      unconfirmedSave = null;
      if (attempted.frontmatter !== undefined) currentFrontmatter = attempted.frontmatter;
      currentBodyRevision = result.document.bodyRevision; diskBody = result.document.body;
      currentLedgerRevision = result.document.ledgerRevision; savedEditorMarkdown = attempted.markdown;
      applyAnnotationState(result.document.annotations);
      chrome.setNotice("The current file matches your edit.");
      scheduleSave();
    } else if (result.outcome === "matches_base") {
      chrome.setNotice("The file still matches your edit’s base. Retry when ready.", 0);
      const retry = document.createElement("button"); retry.type = "button"; retry.textContent = "Retry save";
      retry.onclick = () => { if (unconfirmedSave !== attempted) return; unconfirmedSave = null; currentBodyRevision = attempted.baseRevision; saveConfirmation.replaceChildren(); void save(); };
      saveConfirmation.append(retry);
    } else {
      unconfirmedSave = null;
      showConflict("The file differs from both versions. Your draft is retained; compare it before saving.");
    }
  } finally { verifyingSave = false; }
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
    commentButton.disabled = false;
    toolbarLabelObserver?.disconnect();
    headingMenuCleanup?.();
    overflowMenu?.destroy();
    const previousCrepe = crepe;
    crepe = null;
    selectionUi?.destroy();
    annotationUi?.destroy();
    selectionUi = null;
    annotationUi = null;
    commentButton.classList.remove("is-active");
    commentButton.setAttribute("aria-pressed", "false");
    await previousCrepe?.destroy();
    clearImageDisplayCache();
    canvas?.destroy();
    canvas = null;
    editorRoot.replaceChildren();
    annotationsRoot.replaceChildren();
    currentPath = documentResponse.path;
    diskBody = documentResponse.body;
    currentBodyRevision = documentResponse.bodyRevision;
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
      onCodeComment: (view) => {
        const anchor = captureAnchor(view, currentBodyRevision);
        if (anchor) nextAnnotationUi.openCommentComposer(anchor);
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
          proxyDomURL: source => loadImageDisplayUrl(source, currentLocationVersion),
          onUpload: async file => {
            try {
              if (readOnly) throw new Error("This document is read-only.");
              if (file.size > INPUT_LIMITS.imageUpload) throw new Error("Image exceeds 10 MiB.");
              const { source } = await api<{ source: string }>(`api/image?name=${encodeURIComponent(file.name)}`, {
                method: "POST", body: file,
                headers: { "content-type": file.type, "x-tether-location-version": String(documentResponse.locationVersion) },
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
            functions.addItem("comment", {
              icon: reviewNoteIconSvg,
              label: "Comment",
              active: () => false,
              onRun: (ctx) => {
                const view = ctx.get(editorViewCtx);
                const anchor = captureAnchor(view, currentBodyRevision);
                if (anchor) nextAnnotationUi.openCommentComposer(anchor);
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
        await postAnnotation(thread ? "/api/annotations/reanchor" : "/api/annotations", { type: thread ? "reanchor" : "comment", body, anchor, evidenceData, currentVisualRevision: anchor.visual!.layoutRevision, operationId, expectedBodyRevision: anchor.bodyRevision, ...(thread ? { threadId: thread.id, expectedThreadSequence: thread.seq } : {}) }, generation, currentPath);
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
        commentButton.title = count ? `Threads · ${count} ${count === 1 ? "needs" : "need"} your attention` : "Threads";
        commentButton.setAttribute("aria-label", commentButton.title);
      },
      onRailOpenChange: (open) => {
        commentButton.classList.toggle("is-active", open);
        commentButton.setAttribute("aria-pressed", String(open));
      },
      onCreateComment: async ({ body, anchor }) => {
        const selectedDoc = getEditorView()?.state.doc;
        const annotationPath = currentPath;
        if (documentResponse.readOnly || (!readOnly && !(await save()))) throw new Error("Save the document before commenting.");
        if (generation !== documentGeneration || annotationPath !== currentPath) throw new Error("The document changed before the comment was sent.");
        if (selectedDoc !== getEditorView()?.state.doc) throw new Error("The document changed while saving. Submit the comment again.");
        const revision = currentBodyRevision;
        await postAnnotation("/api/annotations", { type: "comment", body, anchor: { ...anchor, bodyRevision: revision }, expectedBodyRevision: revision }, generation, annotationPath);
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
      if (reviewKey.getState(view.state) === reviewKey.getState(previous) || crepe !== nextCrepe) return;
      queueMicrotask(syncReviewBar);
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
        ? (document.documentElement.hasAttribute("data-phone-reader") ? "" : "Reading and commenting. Document editing is unavailable in this session.")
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
  // The editor adopts the disk version; review draws what changed over it.
  const prepared = prepareMarkdown(disk.body);
  const baseRevision = currentBodyRevision;
  const adopted = startIncomingDiff(crepe.editor, prepared.editorMarkdown, baseRevision);
  if (!adopted) { showConflict(); return; }
  currentFrontmatter = prepared.frontmatter;
  currentBodyRevision = disk.bodyRevision;
  diskBody = disk.body;
  currentLedgerRevision = disk.ledgerRevision;
  savedEditorMarkdown = currentMarkdown();
  registerDocumentRevision(adopted, disk.bodyRevision);
  applyAnnotationState(disk.annotations);
  await draftPersistence.clear();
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
async function lease(generation = documentGeneration, path = currentPath, signal?: AbortSignal): Promise<void> {
  try {
    const result = await api<{ path?: string; bodyRevision: string | null; ledgerRevision: string | null; appearanceRevision: string; acknowledgementRevision?: string; identityRevision?: number; preferences?: SessionBootstrap["preferences"] }>("api/changes", {
      method: "POST", body: JSON.stringify({ clientId, appearanceRevision }), signal,
    });
    identities.observe(result.identityRevision);
    if (generation !== documentGeneration || path !== currentPath) return;
    if (result.preferences) { themePicker?.update(result.preferences); applyAppearance(result.preferences); }
    appearanceRevision = result.appearanceRevision;
    if (result.path && result.path !== currentPath) {
      currentPath = result.path;
      path = result.path;
      const view = getEditorView();
      document.title = view ? documentTabTitle(currentPath, view.state.doc) : filenameStem(currentPath);
    }
    if (disconnected) { disconnected = false; editorRoot.hidden = false; annotationsRoot.hidden = false; document.getElementById("historical-reviews")?.remove(); chrome.setNotice(""); }
    if (!currentPath || saveInFlight) return;
    if (unconfirmedSave) { await verifyUnconfirmedSave(); return; }
    if (readOnly && result.bodyRevision && result.bodyRevision !== currentBodyRevision) {
      const disk = await loadDocument();
      if (generation !== documentGeneration || path !== currentPath || !crepe) return;
      const previous = diskBody, prepared = prepareMarkdown(disk.body);
      setMermaidPreviews(disk.diagramPreviews, disk.diagramPalette);
      switching = true;
      try {
        const changes = updateReaderBody(crepe.editor, prepared.editorMarkdown);
        currentBodyRevision = disk.bodyRevision; currentFrontmatter = prepared.frontmatter;
        diskBody = disk.body; savedEditorMarkdown = crepe.getMarkdown();
        currentLedgerRevision = disk.ledgerRevision;
        sourceEditor?.replaceBody(disk.body);
        applyAnnotationState(disk.annotations);
        changesInspector.record(previous, disk.body, changes);
      } finally { switching = false; }
      return;
    }
    if (result.ledgerRevision && (result.ledgerRevision !== currentLedgerRevision || result.acknowledgementRevision !== acknowledgementRevision)) {
      await refreshAnnotations(generation, path);
      acknowledgementRevision = result.acknowledgementRevision ?? "";
    }
    if (result.bodyRevision && result.bodyRevision !== currentBodyRevision) await beginIncomingReview(generation, path);
  } catch (error) {
    if ((error as Error & { status?: number }).status === 422) {
      readOnly = true;
      editorRoot.toggleAttribute("data-readonly", true);
      crepe?.setReadonly(true);
      ledgerReadOnly = true;
      if (sourceEditor) sourceEditor.setReadOnly(true);
      fileActions.update(revealAvailable, true);
      editorRoot.querySelector<HTMLElement>(".ProseMirror")?.setAttribute("contenteditable", "false");
      chrome.setNotice(`Read-only: ${(error as Error).message}`, 0);
      return;
    }
    disconnected = true;
    if (sharedReader) {
      const hasDraft = currentMarkdown() !== savedEditorMarkdown || !!unconfirmedSave;
      editorRoot.hidden = !hasDraft; annotationsRoot.hidden = true;
      if (hasDraft) chrome.setNotice("File unavailable. Your unsaved draft is retained here; saving is paused.", 0);
      await showHistoricalReviews(query => api(`api/history${query ? `?${query}` : ""}`), document.body).catch(() => {});
    }
    throw error;
  }
}
let folioDrawer: ReturnType<typeof mountFolioDrawer> | undefined;
async function start(signal: AbortSignal): Promise<void> {
  const bootstrap = await api<SessionBootstrap>("api/bootstrap", { signal });
  signal.throwIfAborted();
  sharedReader = bootstrap.sharedReader === true;
  const folioButton = document.getElementById("toggle-folio") as HTMLButtonElement | null;
  if (folioButton && !folioDrawer) folioDrawer = mountFolioDrawer(folioButton, openFolioBrowser, bootstrap.document.documentId,
    width => api('api/preferences', { method: 'PUT', body: JSON.stringify({ folioWidth: width }) }),
    error => chrome.setNotice(`Could not save Folio width: ${String(error)}`));
  currentLocationVersion = sharedReader ? bootstrap.document.locationVersion : undefined;
  document.getElementById("historical-reviews")?.remove();
  editorRoot.hidden = false; annotationsRoot.hidden = false;
  if (sharedReader) try {
    const position = JSON.parse(localStorage.getItem(`tether.position:${location.pathname}`) ?? "null");
    if (position && typeof position.scroll === "number" && position.scroll >= 0) bootstrap.scroll = position.scroll;
    if (position && validTableLayouts(position.tableLayouts)) bootstrap.tableLayouts = position.tableLayouts;
    if (position && typeof position.zoom === "number" && position.zoom >= 75 && position.zoom <= 175) bootstrap.zoom = position.zoom;
  } catch {}
  tableLayouts = bootstrap.tableLayouts ?? [];
  if (!document.getElementById("phone-comment")) {
    const button = document.createElement("button");
    button.id = "phone-comment"; button.type = "button"; button.innerHTML = iconSvg("pencil-line");
    button.setAttribute("aria-label", "Comment on selection");
    button.title = "Comment on selection";
    button.addEventListener("mousedown", event => event.preventDefault());
    button.addEventListener("click", () => {
      const view = getEditorView();
      const anchor = view && captureAnchor(view, currentBodyRevision);
      if (anchor) annotationUi?.openCommentComposer(anchor);
      else chrome.setNotice("Select a passage first.");
    });
    button.className = "wm-comment-button";
    const controls = document.createElement("nav");
    controls.setAttribute("aria-label", "Reader comments");
    controls.className = "wm-phone-controls";
    controls.append(button);
    document.body.append(controls);
    const mobileTheme = themeButton.closest<HTMLElement>(".wm-theme-picker")!;
    const folio = bootstrap.remoteReader ? mountMobileFolio({ settingsUrl: sharedReader ? "/settings/" : undefined, list: () => api("api/folio"), beforeOpen: () => annotationUi?.setRailOpen(false) }) : undefined;
    readerLayout = mountReaderLayout({ controls, extras: [fileActions.root, sourceButton], comment: commentButton, theme: mobileTheme, closeFolio: () => folio?.close(false) });
  }
  if (bootstrap.updateControls && !updateMounted) { mountUpdates(); updateMounted = true; }
  pageOpensLinks = bootstrap.capabilities?.pageOpensLinks === true;
  hostOpensWebLinks = bootstrap.capabilities?.hostOpensWebLinks === true;
  revealAvailable = bootstrap.capabilities?.revealFile === true;
  fileActions.update(revealAvailable, readOnly || sharedReader, bootstrap.directoryPicker === true);
  // Host-owned turn status arrives without periodic Go requests.
  stopTurns?.();
  stopTurns = subscribeTurns('api/turn-events', (value: { agents: TurnAgent[]; identityRevision?: number }) => {
    identities.want(value.agents.map(agent => agent.agentId));
    identities.observe(value.identityRevision);
    turnAgents = value.agents;
    turnControls.update(value.agents);
  });
  stopFind?.();
  stopFind = bootstrap.capabilities?.pageFind ? installReaderFind(getEditorView) : undefined;
  installDiagramTrace();
  initializing = true;
  editorRoot.inert = true;
  annotationsRoot.inert = true;
  themePicker?.destroy();
  try {
    themePicker = createThemePicker(themeButton, themeMenu, editorRoot, {
      readerLayout,
      initialTheme: bootstrap.preferences.theme,
      hideInheritance: bootstrap.remoteReader && !sharedReader,
      paseoTheme: bootstrap.preferences.paseoTheme,
      customThemes: bootstrap.preferences.customThemes,
      makerButton: bootstrap.remoteReader && !sharedReader ? undefined : document.querySelector<HTMLButtonElement>("#theme-maker")!,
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
      if (recovery.conflicted) showConflict(RECOVERED_DRAFT_CONFLICT_MESSAGE);
      crepe.editor.action(replaceAll(prepared.editorMarkdown));
      if (!recovery.conflicted) chrome.setNotice(RECOVERED_DRAFT_NOTICE);
    }
    // Font and canvas layout can otherwise clamp a restored position to zero.
    await Promise.race([document.fonts.ready, new Promise(resolve => setTimeout(resolve, 1000))]);
    await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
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
  if (sharedReader) {
    try { localStorage.setItem(`tether.position:${location.pathname}`, JSON.stringify({ scroll: canvas?.scroller.scrollTop ?? 0, zoom: chrome.getZoom(), tableLayouts })); } catch {}
    return;
  }
  void api("api/position", { method: "POST", body: JSON.stringify({ scroll: canvas?.scroller.scrollTop ?? 0, zoom: chrome.getZoom(), tableLayouts }), keepalive }).catch(() => {});
}
addEventListener("scroll", (event) => {
  if (event.target !== canvas?.scroller) return;
  if (!initialized || initializing) return;
  clearTimeout(positionTimer);
  positionTimer = window.setTimeout(() => persistPosition(), 150);
}, { passive: true, capture: true });

commentButton.addEventListener("click", () => {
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
    commentButton.disabled = true;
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
  if (!link || (!editorRoot.contains(link) && !link.closest("[data-comment-body]"))) return;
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
    opener.href = documentLinkPath(target) + (currentLocationVersion === undefined ? "" : `&locationVersion=${currentLocationVersion}`);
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
/** A failure other than a lost connection stops the loop until the reader looks again. */
let stoppedOnError = false, shownError = "";
const errorActions: Record<ErrorAction, NoticeAction> = {
  retry: { label: "Retry", run: () => { if (viewIsVisible()) connection.refresh(); } },
  "show-in-folder": { label: "Show in Folder", run: () => { void api("api/file/reveal", { method: "POST" }).catch(error => chrome.setNotice(error.message, 0)); } },
  reload: { label: "Reload", run: () => location.reload() },
};
const connection = createReconnectLoop({
  intervalMs: 1500,
  run: async signal => {
    if (!viewIsVisible()) return;
    if (!initialized) {
      try { await start(signal); }
      catch (error) { if (location.pathname.startsWith("/reader/d/")) await showHistoricalReviews(query => api(`api/history${query ? `?${query}` : ""}`), document.body).catch(() => {}); throw error; }
    }
    else await lease(documentGeneration, currentPath, signal);
    // Retry the latest editor state, not an obsolete failed draft request.
    await persistDraft();
    await reportSeen();
    // Clear the error once it no longer applies, leaving any notice the recovery itself set.
    if (shownError && notice.textContent?.startsWith(shownError)) chrome.setNotice("");
    shownError = ""; stoppedOnError = false;
  },
  onError: error => {
    const failure = describeError(error as ApiFailure);
    // Before the first load the host's abilities are unknown; the service refuses a reveal it can't do.
    const actions = failure.actions.filter(action => action !== "show-in-folder" || revealAvailable || !initialized).map(action => errorActions[action]);
    shownError = failure.message;
    chrome.setNotice(failure.detail ? `${failure.message} ${failure.detail}` : failure.message, 0, actions);
    if (failure.category !== "connection") { stoppedOnError = true; connection.pause(); }
  },
});
addEventListener("focus", () => { if (stoppedOnError && viewIsVisible()) connection.wake(); });
addEventListener("pageshow", () => { if (viewIsVisible()) connection.wake(); });
addEventListener("online", () => { if (viewIsVisible()) connection.wake(); });
let lastViewVisibility = viewIsVisible();
const updateViewVisibility = () => {
  const visible = viewIsVisible();
  if (visible === lastViewVisibility) return;
  lastViewVisibility = visible;
  if (!viewIsVisible()) { persistPosition(true); void persistDraft(); connection.pause(); }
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
  readerLayout?.destroy();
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
function mountUpdates() { mountUpdateNotice(updateNotice, new URL("api", location.href).pathname, message => chrome.setNotice(message), async () => {
  if (!initialized || initializing || switching) throw new Error("Wait for the document to finish loading.");
  await persistDraft(true);
}, false, undefined, updateButton); }
