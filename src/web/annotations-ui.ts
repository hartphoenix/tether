import { locateEditorVisual, mapEditorVisualAnchor } from "./visual-blocks";
import { documentRevision } from "./document-revision";
export { registerDocumentRevision } from "./document-revision";
import { componentMotion, smoothScroll } from "./motion";
import { placeOverlay } from './overlay';
import { iconSvg } from "./icons";
import { renderCommentBody } from "./comment-body";
import { keepContentEndVisible, overlayScrollHeader } from "./scroll-geometry";
import { bindSubmitShortcut } from "./submit-shortcut";
import { identityColor, identityName, type IdentityLookup } from "./identities";
import { bindAgentMenu } from "./agent-menu";
import { Plugin, PluginKey, Selection } from "@milkdown/kit/prose/state";
import type { Node as ProseMirrorNode } from "@milkdown/kit/prose/model";
import { Decoration, DecorationSet, type EditorView } from "@milkdown/kit/prose/view";
import { EditorView as CodeMirror } from "@codemirror/view";
import {
  createAnchor as createLedgerAnchor,
  renderedTextProjection,
  resolveAnchor as resolveLedgerAnchor,
  type AnnotationAnchor as LedgerAnchor,
  type RenderedTextProjection,
} from "../core/annotation-ledger";

/**
 * The UI deliberately knows about the derived shape, not the append-only
 * ledger. The server/codec can reduce events to this shape before handing it
 * to the controller.
 */
/** UI consumers and the ledger share one anchor contract. */
export type AnnotationAnchor = LedgerAnchor;

export interface AnnotationReply {
  id: string;
  actor: string;
  createdAt: string;
  body: string;
  seq?: number;
}

export interface AnnotationThread {
  /** Non-human annotation activity after this reader's attention snapshot. */
  hasNewActivity?: boolean;
  unreceived?: boolean;
  id: string;
  actor: string;
  createdAt: string;
  body: string;
  anchor: AnnotationAnchor;
  /** Earlier wording the comment was made on during change review. */
  before?: AnnotationAnchor["before"];
  replies?: readonly AnnotationReply[];
  resolved?: boolean;
  /** A derived orphan flag is accepted, but the resolver also verifies it. */
  orphaned?: boolean;
  seq?: number;
  deleted?: boolean;
}

export interface DerivedAnnotationState {
  threads: readonly AnnotationThread[];
}

export interface CommentDraft {
  body: string;
  anchor: AnnotationAnchor;
}

export interface ReplyDraft {
  body: string;
  thread: AnnotationThread;
}

export interface AnnotationUiOptions {
  visualDrawer?: boolean;
  fileControl?: HTMLElement;
  /** Anchored at the drawer's bottom-right corner; the scroll content reserves room for it. */
  turnControl?: HTMLElement;
  /** Element into which the controller mounts its narrow rail. */
  root: HTMLElement;
  /** The rendered editor root, used for selecting anchors and footnotes. */
  editorRoot?: HTMLElement;
  onCreateComment?: (draft: CommentDraft) => void | Promise<void>;
  onReply?: (draft: ReplyDraft) => void | Promise<void>;
  onResolve?: (thread: AnnotationThread) => void | Promise<void>;
  onReopen?: (thread: AnnotationThread) => void | Promise<void>;
  onEdit?: (draft: { thread: AnnotationThread; targetId: string; body: string }) => void | Promise<void>;
  onDelete?: (draft: { thread: AnnotationThread; targetId: string }) => void | Promise<void>;
  onVisibleThreadsChange?: (threads: readonly AnnotationThread[], activeThreadId: string | null) => void;
  onPendingCountChange?: (count: number) => void;
  onRailOpenChange?: (open: boolean) => void;
  onReanchor?: (thread: AnnotationThread, anchor: AnnotationAnchor) => Promise<void>;
  onRedraw?: (thread: AnnotationThread) => void;
  onSelectThread?: (thread: AnnotationThread) => void;
  onNotice?: (message: string) => void;
  /** Actor using this viewer; any other latest author hands the thread to them. */
  localActor?: string;
  /** Current name, icon and color for an author ID. */
  identity?: IdentityLookup;
  /** Open the shared agent menu from an author's name or dot. */
  onAgentMenu?: (id: string, x: number, y: number) => void;
  /** Optional lazy lookup keeps the controller independent of app state. */
  getEditorView?: () => EditorView | null;
}

export interface AnnotationUiController {
  readonly plugin: ReturnType<typeof createAnnotationPlugin>;
  setState(state: DerivedAnnotationState): void;
  /** Redraw author names, icons and colors after the identity registry changes. */
  refreshIdentities(): void;
  attachEditorView(view: EditorView): void;
  detachEditorView(view?: EditorView): void;
  openCommentComposer(anchor?: AnnotationAnchor): void;
  openThread(threadId: string, trigger?: HTMLElement): void;
  setVisualThreadCurrent(threadId: string, current: boolean | undefined): void;
  createVisualDrawer(root: HTMLElement, onOpenChange: (open: boolean) => void, onVisibleThreadsChange?: AnnotationUiOptions["onVisibleThreadsChange"]): AnnotationUiController;
  setRailOpen(open: boolean, anchorPosition?: number): void;
  isRailOpen(): boolean;
  closeFootnotePopover(): void;
  destroy(): void;
}

export type Projection = RenderedTextProjection;

export interface ResolvedAnchor {
  start: number;
  end: number;
  ranges: readonly { from: number; to: number }[];
}

export type ActorColor = "amber" | "blue" | "cyan" | "green" | "rose" | "violet";

const ACTOR_COLORS: readonly ActorColor[] = ["amber", "blue", "cyan", "green", "rose", "violet"];
const NOOP = (): void => undefined;
const UNKNOWN_BODY_REVISION = "sha256:" + "0".repeat(64);

/** Stable, non-authenticating visual identity for an asserted actor string. */
export function actorColor(actor: string): ActorColor {
  let hash = 2166136261;
  for (let index = 0; index < actor.length; index += 1) {
    hash ^= actor.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return ACTOR_COLORS[(hash >>> 0) % ACTOR_COLORS.length];
}

/** Compatibility alias for callers that use the UI module as their projection entry point. */
export const projectDocument = renderedTextProjection;

function projectionRanges(
  projection: RenderedTextProjection,
  start: number,
  end: number,
): Array<{ from: number; to: number }> {
  const result: Array<{ from: number; to: number }> = [];
  for (const segment of projection.segments) {
    if (segment.kind !== "text") continue;
    const overlapStart = Math.max(start, segment.projectionStart);
    const overlapEnd = Math.min(end, segment.projectionEnd);
    if (overlapStart >= overlapEnd) continue;
    result.push({
      from: segment.from + overlapStart - segment.projectionStart,
      to: segment.from + overlapEnd - segment.projectionStart,
    });
  }
  return result;
}

const selectedRanges = new WeakMap<AnnotationAnchor, { doc: ProseMirrorNode; from: number; to: number } | null>();

function currentAnchor(doc: ProseMirrorNode, anchor: AnnotationAnchor): AnnotationAnchor | null {
  if (!selectedRanges.has(anchor)) return anchor;
  const range = selectedRanges.get(anchor);
  if (!range || range.doc !== doc) return null;
  return captureRange(doc, range.from, range.to, documentRevision(doc) ?? UNKNOWN_BODY_REVISION);
}

/** Resolve using the canonical ledger resolver, then split cross-block quotes into inline runs. */
export function resolveAnchor(doc: ProseMirrorNode, anchor: AnnotationAnchor): ResolvedAnchor | null {
  if(anchor.visual){const block=locateEditorVisual(doc,anchor);return block?{start:block.start,end:block.end,ranges:[{from:block.from,to:block.to}]}:null;}
  const projection = renderedTextProjection(doc);
  const captured = currentAnchor(doc, anchor);
  if (!captured) return null;
  const resolution = selectedRanges.has(anchor)
    ? { status: "resolved" as const, projectionStart: captured.projectionStart, projectionEnd: captured.projectionEnd }
    : resolveLedgerAnchor(anchor, projection, documentRevision(doc));
  if (resolution.status !== "resolved") return null;
  const ranges = projectionRanges(projection, resolution.projectionStart, resolution.projectionEnd);
  return ranges.length > 0
    ? { start: resolution.projectionStart, end: resolution.projectionEnd, ranges }
    : null;
}

/** Capture a selected editor range as a portable quote anchor. */
export function captureAnchor(view: EditorView, sourceBodyRevision = UNKNOWN_BODY_REVISION): AnnotationAnchor | null {
  const { from, to } = view.state.selection;
  return captureRange(view.state.doc, from, to, sourceBodyRevision);
}

export function captureRange(doc: ProseMirrorNode, from: number, to: number, sourceBodyRevision: string): AnnotationAnchor | null {
  if (from >= to) return null;
  const projection = projectDocument(doc);
  let start: number | null = null;
  let end: number | null = null;
  for (let offset = 0; offset < projection.positions.length - 1; offset += 1) {
    const position = projection.positions[offset];
    const nextPosition = projection.positions[offset + 1];
    if (position === nextPosition) continue;
    if (position >= from && position < to && start === null) start = offset;
    if (position >= from && position < to && nextPosition !== undefined) end = offset + 1;
  }
  if (start === null || end === null || end <= start) return null;
  const anchor = createLedgerAnchor(projection, start, end, sourceBodyRevision);
  selectedRanges.set(anchor, { doc, from, to });
  return anchor;
}

function threadSort(a: AnnotationThread, b: AnnotationThread): number {
  const aStart = a.anchor.projectionStart ?? Number.POSITIVE_INFINITY;
  const bStart = b.anchor.projectionStart ?? Number.POSITIVE_INFINITY;
  return aStart - bStart
    || (a.seq ?? Number.POSITIVE_INFINITY) - (b.seq ?? Number.POSITIVE_INFINITY)
    || a.createdAt.localeCompare(b.createdAt)
    || a.id.localeCompare(b.id);
}

function latestMessage(thread: AnnotationThread): { actor: string; body: string; createdAt: string } {
  return thread.replies?.at(-1) ?? thread;
}

function actorMatches(left: string, right: string): boolean {
  return left.trim().toLocaleLowerCase() === right.trim().toLocaleLowerCase();
}

function createElement<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  if (className) element.className = className;
  return element;
}

/** Moves only misplaced children; a removed node loses its running transitions. */
function reconcileChildren(parent: HTMLElement, children: readonly HTMLElement[]): void {
  for (const child of [...parent.children]) if (!children.includes(child as HTMLElement)) child.remove();
  children.forEach((child, index) => { if (parent.children[index] !== child) parent.insertBefore(child, parent.children[index] ?? null); });
}

function setBusy(button: HTMLButtonElement, busy: boolean): void {
  button.disabled = busy;
  button.toggleAttribute("aria-busy", busy);
}

function formatTimestamp(value: string): string {
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) return value;
  return new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(timestamp);
}

function createAnnotationPlugin(controller: AnnotationUiControllerLike): Plugin<AnnotationPluginState> {
  const plugin = new Plugin<AnnotationPluginState>({
    key: annotationUiPluginKey,
    state: {
      init: (_config, state) => ({ threads: [], draftAnchor: null, activeThreadId: null, decorations: DecorationSet.create(state.doc, []) }),
      apply: (transaction, previous, _oldState, newState) => {
        const meta = transaction.getMeta(annotationUiPluginKey) as AnnotationPluginMeta | undefined;
        if (meta || transaction.docChanged) {
          const threads = meta?.threads ?? previous.threads;
          if(transaction.docChanged) for(const thread of threads) if(thread.anchor.visual) mapEditorVisualAnchor(thread.anchor,_oldState.doc,newState.doc,transaction.mapping);
          const draftAnchor = meta?.draftAnchor === undefined ? previous.draftAnchor : meta.draftAnchor;
          if (transaction.docChanged && draftAnchor && selectedRanges.has(draftAnchor)) {
            const range = selectedRanges.get(draftAnchor);
            if (range && range.doc === _oldState.doc) {
              const from = transaction.mapping.map(range.from, 1);
              const to = transaction.mapping.map(range.to, -1);
              selectedRanges.set(draftAnchor, from < to ? { doc: newState.doc, from, to } : null);
            }
          }
          const activeThreadId = meta?.activeThreadId === undefined ? previous.activeThreadId : meta.activeThreadId;
          return { threads, draftAnchor, activeThreadId, decorations: createAnnotationDecorations(newState.doc, threads, draftAnchor, activeThreadId) };
        }
        return previous;
      },
    },
    view: () => ({
      update(view, previous) {
        // CodeMirror forwards selections while its nested contenteditable owns focus.
        if (view.dom.contains(view.dom.ownerDocument.activeElement) && !view.state.selection.eq(previous.selection)) {
          controller.editorSelectionChanged(view);
        }
      },
    }),
    props: {
      decorations: (state) => annotationUiPluginKey.getState(state)?.decorations ?? DecorationSet.empty,
      handleDOMEvents: {
        click: (_view, event) => {
          const target = event.target instanceof Element
            ? event.target.closest<HTMLElement>("[data-wm-annotation-id]")
            : null;
          const threadId = target?.dataset.wmAnnotationId;
          if (!threadId) return false;
          controller.openThread(threadId, target);
          return true;
        },
      },
    },
  });
  return plugin;
}

interface AnnotationPluginState {
  threads: readonly AnnotationThread[];
  draftAnchor: AnnotationAnchor | null;
  activeThreadId: string | null;
  decorations: DecorationSet;
}

interface AnnotationPluginMeta {
  threads: readonly AnnotationThread[];
  draftAnchor?: AnnotationAnchor | null;
  activeThreadId?: string | null;
}

interface AnnotationUiControllerLike {
  clearThreadSelection(threadId?: string): void;
  editorSelectionChanged(view: EditorView): void;
  openThread(threadId: string, trigger?: HTMLElement): void;
}

export const annotationUiPluginKey = new PluginKey<AnnotationPluginState>("wave-markdown-annotations");

export function createAnnotationDecorations(
  doc: ProseMirrorNode,
  threads: readonly AnnotationThread[],
  draftAnchor: AnnotationAnchor | null = null,
  activeThreadId: string | null = null,
): DecorationSet {
  const decorations: Decoration[] = [];
  if (draftAnchor) {
    for (const range of resolveAnchor(doc, draftAnchor)?.ranges ?? []) {
      decorations.push(Decoration.inline(range.from, range.to, {
        class: "wm-annotation-highlight tether-highlight",
      }, { draft: true }));
    }
  }
  const badges = new Map<number, { threadId: string; count: number }>();
  for (const thread of threads) {
    if (thread.orphaned || thread.deleted || thread.anchor.visual) continue;
    const resolved = resolveAnchor(doc, thread.anchor);
    if (!resolved) continue;
    const color = actorColor(thread.actor);
    const className = [
      "wm-annotation-highlight tether-highlight",
      thread.id === activeThreadId ? "is-selected" : "",
      `wm-annotation-${color}`,
      thread.resolved ? "wm-annotation-resolved" : "",
    ].filter(Boolean).join(" ");
    for (const range of resolved.ranges) {
      decorations.push(Decoration.inline(range.from, range.to, {
        class: className,
        "data-wm-annotation-id": thread.id,
        "data-wm-annotation-color": color,
      }, { annotationId: thread.id }));
    }
    const badgePosition = resolved.ranges.at(-1)?.to;
    if (badgePosition != null) {
      const existing = badges.get(badgePosition);
      badges.set(badgePosition, existing
        ? { threadId: existing.threadId, count: existing.count + 1 + (thread.replies?.length ?? 0) }
        : { threadId: thread.id, count: 1 + (thread.replies?.length ?? 0) });
    }
  }
  for (const [position, badge] of badges) {
    decorations.push(Decoration.widget(position, () => {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "wm-annotation-count tether-badge";
      button.dataset.wmAnnotationId = badge.threadId;
      button.setAttribute("aria-label", `${badge.count} messages in thread`);
      button.textContent = String(badge.count);
      return button;
    }, { side: 1, key: `annotation-count-${position}-${badge.threadId}-${badge.count}` }));
  }
  return DecorationSet.create(doc, decorations);
}

type FootnoteReference = HTMLElement;

function readFootnoteLabel(reference: FootnoteReference): string {
  return reference.dataset.label
    || reference.dataset.footnoteLabel
    || reference.getAttribute("data-id")
    || reference.textContent?.trim().replace(/^\[\^|\]$/g, "")
    || "";
}

function findFootnoteDefinition(root: HTMLElement, label: string): HTMLElement | null {
  const definition = [...root.querySelectorAll<HTMLElement>('[data-type="footnote_definition"][data-label]')]
    .find(node => node.dataset.label?.toUpperCase() === label.toUpperCase());
  if (definition) return definition;
  const escaped = typeof CSS !== "undefined" && typeof CSS.escape === "function"
    ? CSS.escape(label)
    : label.replace(/[^a-zA-Z0-9_-]/g, "\\$&");
  return root.querySelector<HTMLElement>([
    `[data-type="footnote_definition"][data-label="${escaped}"]`,
    `[data-footnote-label="${escaped}"]`,
    `#fn-${escaped}`,
    `#footnote-${escaped}`,
  ].join(", "));
}

function showFootnotePopover(root: HTMLElement, reference: FootnoteReference, view: EditorView | null): HTMLElement | null {
  const label = readFootnoteLabel(reference);
  const definition = findFootnoteDefinition(root, label);
  if (!definition) return null;
  root.ownerDocument.querySelector(".wm-footnote-popover")?.remove();
  const popover = createElement("aside", "wm-footnote-popover");
  popover.setAttribute("role", "dialog");
  popover.setAttribute("aria-label", `Footnote ${reference.textContent?.trim() || "reference"}`);
  const heading = createElement("strong", "wm-footnote-label");
  heading.textContent = label ? `Footnote ${reference.textContent?.trim() || label}` : "Footnote";
  const body = createElement("div", "wm-footnote-body");
  const content = definition.querySelector(":scope > dd") ?? definition;
  const note = content.cloneNode(true) as HTMLElement;
  note.querySelectorAll(".wm-annotation-count, .ProseMirror-widget").forEach(element => element.remove());
  body.textContent = note.textContent?.trim() || "(Empty footnote)";
  const close = createElement("button", "wm-footnote-close");
  close.type = "button";
  close.setAttribute("aria-label", "Close footnote");
  close.textContent = "×";
  close.addEventListener("click", () => popover.remove());
  popover.append(heading, close, body);
  if (view?.editable) {
    const actions = createElement("div", "wm-footnote-actions");
    const edit = createElement("button", "wm-comment-button");
    edit.type = "button";
    edit.title = "Edit footnote";
    edit.setAttribute("aria-label", "Edit footnote");
    edit.innerHTML = iconSvg("pencil-line");
    edit.addEventListener("click", () => {
      if (!view.editable) return;
      let position: number | undefined;
      view.state.doc.descendants((node, pos) => {
        if (position === undefined && node.type.name === "footnote_definition" && String(node.attrs.label).toUpperCase() === label.toUpperCase()) position = pos;
      });
      if (position === undefined) return;
      const selection = Selection.findFrom(view.state.doc.resolve(position + 1), 1, true);
      if (!selection) return;
      popover.remove();
      view.dispatch(view.state.tr.setSelection(selection).scrollIntoView());
      view.focus();
    });
    actions.append(edit);
    popover.append(actions);
  }
  root.ownerDocument.body.append(popover);
  placeOverlay(popover, { root, policy: 'follow', reference: () => reference.isConnected ? reference.getBoundingClientRect() : null });
  return popover;
}

export function createAnnotationUi(options: AnnotationUiOptions): AnnotationUiController {
  const visualDrawers = new Set<AnnotationUiController>();
  const visualThreadCurrent = new Map<string, boolean | undefined>();
  const {
    root,
    editorRoot,
    onCreateComment = NOOP,
    onReply = NOOP,
    onResolve = NOOP,
    onReopen = NOOP,
    onEdit = NOOP,
    onDelete = NOOP,
    onPendingCountChange = NOOP,
    onRailOpenChange = NOOP,
    onSelectThread = NOOP,
    onNotice = NOOP,
    getEditorView,
    localActor = "human",
  } = options;
  const authorName = (actor: string) => identityName(options.identity, actor);
  /** Sign an author element with its agent's current name, dot and color; the human stays plain. */
  const signAuthor = (element: HTMLElement, actor: string) => {
    element.dataset.authorId = actor;
    const identity = options.identity?.(actor);
    const dot = createElement("span", "tether-author-dot");
    dot.setAttribute("aria-hidden", "true");
    element.replaceChildren(dot, document.createTextNode(authorName(actor)));
    if (actorMatches(actor, localActor)) return;
    const colored = element.closest<HTMLElement>(".wm-editable-annotation") ?? element;
    colored.style.setProperty("--wm-agent-color", identityColor(identity) ?? "var(--wm-annotation-muted)");
    if (identity?.kind === 'agent' && options.onAgentMenu && !element.dataset.agentMenuBound) {
      element.dataset.agentMenuBound = "true";
      bindAgentMenu(element, (x, y) => options.onAgentMenu!(element.dataset.authorId!, x, y));
    }
  };
  const authorSignature = (thread: AnnotationThread) => [thread.actor, ...(thread.replies ?? []).map(reply => reply.actor)].map(actor => options.identity?.(actor) ?? actor);

  let state: DerivedAnnotationState = { threads: [] };
  let editorView: EditorView | null = null;
  let destroyed = false;
  let cancelReselect = () => {};
  let activeThreadId: string | null = null;
  let composer: HTMLElement | null = null;
  let composerAnchor: AnnotationAnchor | undefined;
  let composerThreadId: string | null = null;
  let railOpen = false;
  let filterOpen = false;
  let threadFilter: "open" | "resolved" | "all" = "open";
  let filterQuery = "";
  let batchSubmitting = false;
  let batchResolving = false;
  const batchSelection = new Set<string>();
  const beginMessageEdit = new WeakMap<HTMLElement, () => void>();
  const messageBodies = new WeakMap<HTMLElement, string>();
  const submittingMessages = new WeakMap<HTMLElement, string>();
  const cards = new Map<string, { card: HTMLElement; signature: string }>();
  let stopThreadScroll = () => {};
  let drawerAnimation: Animation | undefined;
  let batchAnimation: Animation | undefined;
  const threadAnimations = new Map<HTMLElement, Animation>();
  const rail = createElement("aside", "wm-annotation-rail");
  rail.setAttribute("aria-label", "Threads");
  root.append(rail);
  const content = createElement("div", "wm-annotation-rail-content");
  const scroller = createElement("div", "wm-annotation-rail-scroll");
  scroller.append(content);
  rail.append(scroller);
  if (options.turnControl) { rail.classList.add('has-turn-control'); rail.append(options.turnControl); }
  const stopEndRecovery = keepContentEndVisible(content, scroller);
  // Cards keep their parents across renders so CSS transitions can run.
  const orphanGroup = createElement("section", "wm-orphan-group");
  const orphanHeading = createElement("h3");
  orphanHeading.textContent = "Orphaned threads";
  const railHeader = createRailHeader();
  rail.prepend(railHeader.header);
  railHeader.header.append(railHeader.batchBar);
  const stopHeaderOverlay = overlayScrollHeader(scroller, railHeader.header);
  const win = root.ownerDocument.defaultView!;
  let runwayFrame = 0;
  const runwayResize = win.ResizeObserver ? new win.ResizeObserver(() => {
    if (!runwayFrame) runwayFrame = win.requestAnimationFrame(() => {
      runwayFrame = 0;
      updateThreadRunway();
    });
  }) : null;
  for (const element of [scroller, content, railHeader.header, ...(options.turnControl ? [options.turnControl] : [])]) runwayResize?.observe(element);

  const controller: AnnotationUiController & AnnotationUiControllerLike = {
    plugin: undefined as unknown as ReturnType<typeof createAnnotationPlugin>,
    setState(nextState) {
      if (destroyed) return;
      const focused = rail.contains(document.activeElement) ? document.activeElement as HTMLElement : null;
      const previousOrder = [...content.querySelectorAll<HTMLElement>('[data-thread-id]')].map(card => card.dataset.threadId!);
      const previousIndex = activeThreadId ? previousOrder.indexOf(activeThreadId) : -1;
      state = { threads: [...nextState.threads] };
      const visible = new Set(visibleThreads().map(thread => thread.id));
      const removedActive = activeThreadId !== null && !visible.has(activeThreadId);
      let nextThreadId: string | undefined;
      if (removedActive) {
        nextThreadId = previousOrder.slice(previousIndex + 1).find(id => visible.has(id))
          ?? previousOrder.slice(0, previousIndex).reverse().find(id => visible.has(id));
        selectThread(null);
      }
      const composingThread = state.threads.find(thread => thread.id === composerThreadId && !thread.deleted);
      const field = composer?.querySelector("textarea");
      const receivedDraft = composingThread && !canEditUnreceived(composingThread) && hasComposerDraft() && field && field.value !== composingThread.body
        ? { thread: composingThread, body: field.value, start: field.selectionStart, end: field.selectionEnd } : null;
      if (composerThreadId && (!composingThread || !canEditUnreceived(composingThread))) closeComposer();
      renderRail();
      if (focused?.isConnected && !focused.closest('[hidden],[inert]')) focused.focus({ preventScroll: true });
      if (removedActive || threadAnimations.size) updateExpansion(nextThreadId ?? activeThreadId ?? undefined);
      onPendingCountChange(attentionCount());
      syncDecorations();
      // Receipt retires unreceived actions, but never submits or discards an edit.
      if (receivedDraft) {
        controller.setRailOpen(true);
        controller.openThread(receivedDraft.thread.id);
        const message = [...rail.querySelectorAll<HTMLElement>('[data-message-id]')]
          .find(node => node.dataset.messageId === receivedDraft.thread.id);
        if (message) beginMessageEdit.get(message)?.();
        const editor = message?.querySelector('textarea');
        if (editor) {
          editor.value = receivedDraft.body;
          editor.setSelectionRange(receivedDraft.start, receivedDraft.end);
        }
      }
    },
    attachEditorView(view) {
      editorView = view;
      syncDecorations(view);
    },
    detachEditorView(view) {
      if (!view || editorView === view) editorView = null;
    },
    openCommentComposer(anchor) {
      if (destroyed) return;
      const view = currentView();
      const nextAnchor = anchor ?? (view ? captureAnchor(view) : null) ?? undefined;
      if (view && (!nextAnchor || !resolveAnchor(view.state.doc, nextAnchor))) {
        onNotice("Couldn’t locate the selected passage. Select it again before commenting.");
        return;
      }
      // Supplied quote anchors also become a live range while composing.
      if (view && nextAnchor && !selectedRanges.has(nextAnchor)) {
        const ranges = resolveAnchor(view.state.doc, nextAnchor)!.ranges;
        selectedRanges.set(nextAnchor, { doc: view.state.doc, from: ranges[0].from, to: ranges.at(-1)!.to });
      }
      showCommentComposer(nextAnchor);
    },
    refreshIdentities() {
      if (destroyed) return;
      renderRail();
      for (const drawer of visualDrawers) drawer.refreshIdentities();
      for (const element of root.ownerDocument.querySelectorAll<HTMLElement>("[data-author-id]")) if (root.contains(element)) signAuthor(element, element.dataset.authorId!);
    },
    setVisualThreadCurrent(threadId, current) {
      if (destroyed) return;
      visualThreadCurrent.set(threadId, current);
      const anchor = cards.get(threadId)?.card.querySelector<HTMLElement>('.wm-thread-anchor');
      if (anchor) anchor.hidden = current !== false;
    },
    createVisualDrawer(drawerRoot, onOpenChange, onVisibleThreadsChange) {
      const drawer = createAnnotationUi({ ...options, root: drawerRoot, visualDrawer: true,
        editorRoot: undefined, getEditorView: undefined, fileControl: undefined, turnControl: undefined,
        onVisibleThreadsChange, onPendingCountChange: undefined,
        onSelectThread: undefined, onRailOpenChange: onOpenChange });
      visualDrawers.add(drawer);
      const destroy = drawer.destroy;
      drawer.destroy = () => { visualDrawers.delete(drawer); destroy(); };
      return drawer;
    },
    editorSelectionChanged(view) {
      const thread = state.threads.find(thread => thread.id === activeThreadId);
      if (!thread) return;
      const { from, to } = view.state.selection;
      // A highlight click can also place the caret inside that passage.
      if (!resolveAnchor(view.state.doc, thread.anchor)?.ranges.some(range => from >= range.from && to <= range.to)) {
        controller.clearThreadSelection();
      }
    },
    clearThreadSelection(threadId) {
      if (activeThreadId !== null && (threadId === undefined || threadId === activeThreadId)) selectThread(null);
    },
    openThread(threadId, trigger) {
      if (destroyed) return;
      const thread = state.threads.find((candidate) => candidate.id === threadId);
      if (!thread) return;
      // Keep the selection cue attached to the draft that Save will edit.
      if (hasComposerDraft() && composerThreadId !== threadId) {
        composer?.querySelector("textarea")?.focus({ preventScroll: true });
        return;
      }
      revealThreadInFilter(thread);
      if (trigger && !thread.anchor.visual && canEditUnreceived(thread)) {
        selectThread(threadId);
        showCommentComposer(thread.anchor, thread, trigger);
        onSelectThread(thread);
        return;
      }
      if (!hasComposerDraft()) closeComposer();
      const view = currentView();
      let anchorPosition = trigger && view && !thread.anchor.visual
        ? resolveAnchor(view.state.doc, thread.anchor)?.ranges.at(-1)?.to : undefined;
      if (trigger && view?.dom.contains(trigger) && !thread.anchor.visual) {
        try { anchorPosition = view.posAtDOM(trigger, 0); } catch { /* Nested code views use the resolved endpoint. */ }
      }
      controller.setRailOpen(true, anchorPosition);
      // A passage badge opens its first conversation; cards keep their own target.
      const selected = trigger ? passageThreads(thread)[0] ?? thread : thread;
      selectThread(selected.id);
      onSelectThread(selected);
    },
    setRailOpen(open, anchorPosition) {
      if (railOpen === open) return;
      if (!open) {
        setBatchResolving(false);
        setFilterOpen(false);
        controller.clearThreadSelection();
      }
      rail.ownerDocument.dispatchEvent(new rail.ownerDocument.defaultView!.CustomEvent("wm-before-rail-layout", { detail: { anchorPosition } }));
      railOpen = open;
      renderRailVisibility(true);
      onRailOpenChange(open);
    },
    isRailOpen() {
      return railOpen;
    },
    closeFootnotePopover() {
      editorRoot?.ownerDocument.querySelector(".wm-footnote-popover")?.remove();
    },
    destroy() {
      cancelReselect();
      if (destroyed) return;
      destroyed = true;
      for (const drawer of visualDrawers) drawer.destroy();
      stopThreadScroll();
      drawerAnimation?.cancel();
      batchAnimation?.cancel();
      for (const animation of threadAnimations.values()) animation.cancel();
      stopEndRecovery();
      stopHeaderOverlay();
      runwayResize?.disconnect();
      win.cancelAnimationFrame(runwayFrame);
      root.ownerDocument.removeEventListener("keydown", handleEscape);
      editorRoot?.removeEventListener("click", handleEditorClick);
      editorRoot?.removeEventListener("keydown", handleFootnoteKeydown);
      editorRoot?.ownerDocument.querySelector(".wm-footnote-popover")?.remove();
      composer?.remove();
      composer = null;
      composerAnchor = undefined;
      syncDecorations();
      rail.remove();
      editorView = null;
    },
  };
  (controller as unknown as { plugin: ReturnType<typeof createAnnotationPlugin> }).plugin = createAnnotationPlugin(controller);

  function currentView(): EditorView | null {
    return getEditorView?.() ?? editorView;
  }

  const placements = new WeakMap<HTMLElement, () => void>();
  function positionPopover(node: HTMLElement, anchor?: AnnotationAnchor, trigger?: HTMLElement): void {
    placements.get(node)?.();
    const reference = () => {
      if (trigger?.isConnected) return trigger.getBoundingClientRect();
      const view = currentView();
      if (!view) return null;
      const resolved = anchor ? resolveAnchor(view.state.doc, anchor) : null;
      if (anchor && !resolved) return null;
      const position = resolved?.ranges.at(-1)?.to ?? view.state.selection.to;
      return view.coordsAtPos(position);
    };
    placements.set(node, placeOverlay(node, { root: editorRoot, policy: 'pin', reference }));
    // The opening animation (motion.ts) grows from the edge nearest the passage.
    let ref = null; try { ref = reference(); } catch {}
    node.dataset.wmMenuOrigin = `left ${ref && node.getBoundingClientRect().top < ref.top ? 'bottom' : 'top'}`;
  }

  // Drag from anywhere on the window except its controls; it stays inside the viewport.
  function makeDraggable(node: HTMLElement): void {
    node.classList.add("wm-draggable");
    node.addEventListener("pointerdown", (event) => {
      if (event.button !== 0 || (event.target as Element).closest("textarea, input, button, a, select")) return;
      event.preventDefault();
      const start = node.getBoundingClientRect(), dx = event.clientX - start.left, dy = event.clientY - start.top;
      const clamp = (value: number, max: number) => Math.max(0, Math.min(value, max));
      node.setPointerCapture(event.pointerId);
      const move = (next: PointerEvent) => {
        node.style.left = `${clamp(next.clientX - dx, window.innerWidth - start.width)}px`;
        node.style.top = `${clamp(next.clientY - dy, window.innerHeight - start.height)}px`;
      };
      const end = () => { node.removeEventListener("pointermove", move); node.removeEventListener("pointerup", end); node.removeEventListener("pointercancel", end); };
      node.addEventListener("pointermove", move); node.addEventListener("pointerup", end); node.addEventListener("pointercancel", end);
    });
  }

  function preserveMessageEditors(previous: HTMLElement, next: HTMLElement): void {
    for (const editor of previous.querySelectorAll<HTMLElement>('[data-message-id]')) {
      const replacement = [...next.querySelectorAll<HTMLElement>('[data-message-id]')].find(node => node.dataset.messageId === editor.dataset.messageId);
      if (!replacement) continue;
      const nextBody = messageBodies.get(replacement);
      if (submittingMessages.has(editor) && submittingMessages.get(editor) === nextBody) continue;
      const sameActions = Boolean(editor.querySelector('.wm-inline-edit')) === Boolean(replacement.querySelector('.wm-inline-edit'));
      if (editor.querySelector('textarea') || (sameActions && messageBodies.get(editor) === nextBody)) replacement.replaceWith(editor);
    }
  }

  function canEditUnreceived(thread: AnnotationThread): boolean {
    return Boolean(thread.unreceived && !thread.deleted && !thread.replies?.length && actorMatches(thread.actor, localActor));
  }

  function closeComposer(): void {
    composer?.remove();
    composer = null;
    composerAnchor = undefined;
    composerThreadId = null;
    syncDecorations();
  }

  function hasComposerDraft(): boolean {
    const field = composer?.querySelector("textarea");
    return Boolean(field && field.value !== field.defaultValue);
  }

  function showCommentComposer(anchor?: AnnotationAnchor, thread?: AnnotationThread, trigger?: HTMLElement): void {
    if (composer && ((thread && composerThreadId === thread.id) || hasComposerDraft())) {
      composer.querySelector("textarea")?.focus({ preventScroll: true });
      return;
    }
    closeComposer();
    composerThreadId = thread?.id ?? null;
    composerAnchor = thread ? undefined : anchor;
    composer = createCommentComposer(anchor, thread);
    document.body.append(composer);
    syncDecorations();
    positionPopover(composer, anchor, trigger);
    // Float in place after initial placement, including while the page scrolls.
    placements.get(composer)?.(); placements.delete(composer);
    makeDraggable(composer);
    composer.querySelector<HTMLTextAreaElement>("textarea")?.focus({ preventScroll: true });
  }

  function createCommentComposer(anchor?: AnnotationAnchor, thread?: AnnotationThread): HTMLElement {
    const section = createElement("section", "wm-annotation-composer wm-comment-popover tether-comment-surface");
    section.setAttribute("role", "dialog");
    section.setAttribute("aria-label", thread ? "Edit comment" : "Comment");
    const textarea = createElement("textarea");
    textarea.rows = 3;
    textarea.defaultValue = thread?.body ?? "";
    textarea.placeholder = "Comment...";
    textarea.setAttribute("aria-label", "Comment");
    const error = createElement("p", "tether-comment-error");
    error.hidden = true;
    const actions = createElement("div", "tether-comment-actions");
    const cancel = createElement("button", "tether-button");
    cancel.type = "button";
    cancel.textContent = "Cancel";
    const submit = createElement("button", "tether-button primary");
    submit.type = "submit";
    submit.textContent = thread ? "Save" : "Comment";
    actions.append(cancel, submit);
    const form = createElement("form", "wm-annotation-form");
    form.append(textarea, error, actions);
    section.append(form);
    const close = () => {
      // An older in-flight save must not clear a newer composer's highlight.
      if (composer === section) {
        composer = null;
        composerAnchor = undefined;
        composerThreadId = null;
        syncDecorations();
      }
      section.remove();
    };
    cancel.addEventListener("click", close);
    let busy = false;
    const currentThread = () => state.threads.find(candidate => candidate.id === thread?.id && canEditUnreceived(candidate));
    const run = (operation: () => void | Promise<void>) => {
      if (busy) return;
      busy = true;
      error.hidden = true;
      for (const button of actions.querySelectorAll('button')) setBusy(button, true);
      const execute = async () => { await operation(); };
      execute().then(() => {
        if (composer === section) controller.clearThreadSelection();
        close();
      }).catch((reason: unknown) => {
        busy = false;
        for (const button of actions.querySelectorAll('button')) setBusy(button, false);
        error.textContent = reason instanceof Error ? reason.message : "Comment could not be saved.";
        error.hidden = false;
      });
    };
    if (thread && options.onDelete) {
      const remove = createElement("button", "tether-button danger");
      remove.type = "button";
      remove.textContent = "Delete";
      remove.addEventListener("click", () => run(() => {
        const latest = currentThread();
        if (!latest) throw new Error("This comment has been received. Open its thread to edit it.");
        return options.onDelete!({ thread: latest, targetId: latest.id });
      }));
      actions.prepend(remove);
    }
    bindSubmitShortcut(textarea, submit, !thread);
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      if (busy) return;
      const body = textarea.value;
      if (!body.trim()) {
        error.textContent = "A comment cannot be empty.";
        error.hidden = false;
        return;
      }
      if (thread) {
        run(() => {
          const latest = currentThread();
          if (!latest || !options.onEdit) throw new Error("This comment has been received. Open its thread to edit it.");
          return options.onEdit({ thread: latest, targetId: latest.id, body });
        });
        return;
      }
      const view = currentView();
      const located = anchor ? (view ? currentAnchor(view.state.doc, anchor) : anchor) : (view ? captureAnchor(view) : null);
      // Re-locating the passage keeps the earlier wording a review comment was made on.
      const resolvedAnchor = located && anchor?.before ? { ...located, before: anchor.before } : located;
      if (!resolvedAnchor) {
        error.textContent = "Couldn’t locate the selected passage. Close this comment and select it again.";
        error.hidden = false;
        return;
      }

      const submittedSelection = view?.state.selection;
      run(async () => {
        await onCreateComment({ body, anchor: resolvedAnchor });
        // Checkbox toggles refocus the editor without moving its selection.
        // Retire the submitted range, but preserve any newer user selection.
        if (composer === section && view && !view.isDestroyed && currentView() === view &&
            submittedSelection && !submittedSelection.empty && view.state.selection.eq(submittedSelection)) {
          view.dispatch(view.state.tr.setSelection(Selection.near(view.state.doc.resolve(view.state.selection.to))));
          // An unfocused code block keeps its own selection; collapse it too.
          const { $to } = view.state.selection;
          if ($to.parent.type.name === "code_block") {
            const content = (view.nodeDOM($to.before()) as HTMLElement | null)?.querySelector<HTMLElement>(".cm-content");
            const code = content ? CodeMirror.findFromDOM(content) : null;
            code?.dispatch({ selection: { anchor: $to.parentOffset } });
          }
        }
      });
    });
    return section;
  }

  function replyForm(thread: AnnotationThread): HTMLElement {
    const form = createElement("form", "wm-annotation-reply-form tether-reply");
    const textarea = createElement("textarea", "wm-annotation-textarea");
    textarea.rows = 1;
    textarea.placeholder = "Reply…";
    textarea.setAttribute("aria-label", `Reply to ${authorName(thread.actor)}`);
    const error = createElement("p", "wm-annotation-error");
    error.hidden = true;
    const actions = createElement("div", "wm-annotation-actions");
    const submit = createElement("button", "wm-button wm-button-primary tether-button primary");
    submit.type = "submit";
    submit.textContent = "Reply";
    actions.classList.add("tether-reply-actions");
    const cancel = createElement("button", "wm-button wm-reply-cancel tether-button");
    cancel.type = "button";
    cancel.textContent = "Cancel";
    cancel.addEventListener("click", () => {
      textarea.value = "";
      form.classList.remove("is-active");
      error.hidden = true;
      form.closest(".wm-thread-card")?.querySelector<HTMLButtonElement>(".wm-thread-summary")?.focus({ preventScroll: true });
    });
    textarea.addEventListener("focus", () => form.classList.add("is-active"));
    actions.append(cancel, submit);
    bindSubmitShortcut(textarea, submit);
    form.append(textarea, error, actions);
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      if (submit.disabled) return;
      const body = textarea.value;
      if (!body.trim()) {
        error.textContent = "A reply cannot be empty.";
        error.hidden = false;
        return;
      }
      error.hidden = true;
      setBusy(submit, true);
      Promise.resolve(onReply({ body, thread })).then(() => {
        if (textarea.value === body) { textarea.value = ""; form.classList.remove("is-active"); }
        setBusy(submit, false);
        controller.clearThreadSelection(thread.id);
      }).catch((reason: unknown) => {
        setBusy(submit, false);
        error.textContent = reason instanceof Error ? reason.message : "Reply could not be sent.";
        error.hidden = false;
      });
    });
    return form;
  }

  function editableAnnotation(thread: AnnotationThread, targetId: string, value: string, className: string, actor: string, createdAt: string): HTMLElement {
    const container = createElement("div", "wm-editable-annotation tether-message");
    container.dataset.messageId = targetId;
    messageBodies.set(container, value);
    // Agents sign their work with their own color; the human uses the selection color.
    if (!actorMatches(actor, localActor)) container.classList.add("is-agent");
    const header = createElement("header", "wm-message-header");
    const author = createElement("span", "wm-message-author tether-message-author");
    container.append(author);
    signAuthor(author, actor);
    author.title = formatTimestamp(createdAt);
    header.append(author);
    const body = renderCommentBody(value);
    body.className = `${className} tether-message-body`;
    const edit = createElement("button", "wm-inline-edit");
    edit.type = "button";
    edit.textContent = "Edit";
    edit.setAttribute("aria-label", targetId === thread.id ? "Edit comment" : "Edit reply");
    const canEdit = () => targetId === thread.id && canEditUnreceived(state.threads.find(candidate => candidate.id === thread.id) ?? thread);
    if (canEdit()) header.append(edit);
    // Receipt may carry an already-started edit here without offering a new Edit action.
    const beginEdit = () => {
      const textarea = createElement("textarea", "wm-annotation-textarea");
      textarea.value = value;
      textarea.setAttribute("aria-label", targetId === thread.id ? "Edit comment text" : "Edit reply text");
      textarea.rows = 3;
      const actions = createElement("div", "wm-annotation-actions");
      const remove = createElement("button", "wm-button wm-button-danger tether-button danger");
      remove.type = "button";
      remove.textContent = "Delete";
      const cancel = createElement("button", "wm-button wm-button-secondary tether-button");
      cancel.type = "button";
      cancel.textContent = "Cancel";
      const save = createElement("button", "wm-button wm-button-primary tether-button primary");
      save.type = "button";
      save.textContent = "Save";
      actions.append(remove, cancel, save);
      container.replaceChildren(textarea, actions);
      textarea.focus({ preventScroll: true });
      cancel.addEventListener("click", () => {
        if (!canEdit()) edit.remove();
        container.replaceChildren(header, body);
      });
      save.addEventListener("click", () => {
        const next = textarea.value;
        if (!next.trim()) { textarea.focus(); return; }
        setBusy(save, true);
        submittingMessages.set(container, next);
        Promise.resolve(onEdit({ thread, targetId, body: next })).then(() => {
          controller.clearThreadSelection(thread.id);
        }).catch((reason: unknown) => {
          submittingMessages.delete(container);
          setBusy(save, false);
          onNotice(reason instanceof Error ? reason.message : "Comment could not be edited.");
        });
      });
      remove.addEventListener("click", () => {
        setBusy(remove, true);
        Promise.resolve(onDelete({ thread, targetId }))
          .then(() => {
            controller.clearThreadSelection(thread.id);
            renderRail();
          })
          .catch((reason: unknown) => {
            setBusy(remove, false);
            onNotice(reason instanceof Error ? reason.message : "Comment could not be deleted.");
          });
      });
    };
    beginMessageEdit.set(container, beginEdit);
    edit.addEventListener("click", () => { if (canEdit()) beginEdit(); });
    container.append(header, body);
    return container;
  }

  function renderThreadDetails(thread: AnnotationThread, orphaned: boolean): HTMLElement {
    const details = createElement("div", "wm-thread-details");
    if (thread.anchor.visual) {
      if (options.onRedraw) {
        const anchor = createElement('div', 'wm-thread-anchor');
        anchor.hidden = visualThreadCurrent.get(thread.id) !== false;
        anchor.setAttribute('role', 'group');
        anchor.setAttribute('aria-label', 'Region anchor');
        const explanation = createElement('p', 'wm-thread-anchor-status');
        explanation.textContent = 'The saved region no longer matches this visual.';
        const redraw = createElement('button', 'tether-button wm-thread-redraw');
        redraw.type = 'button';
        redraw.innerHTML = iconSvg('square-dashed-mouse-pointer') + '<span>Redraw selection</span>';
        redraw.addEventListener('click', () => options.onRedraw!(thread));
        anchor.append(explanation, redraw);
        details.append(anchor);
      }
    } else if (orphaned && options.onReanchor) {
      const button=createElement('button','wm-button');button.textContent='Reselect text';let abort:AbortController|undefined;
      const cancel=()=>{abort?.abort();abort=undefined;editorRoot?.classList.remove('wm-reselecting');button.textContent='Reselect text';button.classList.remove('is-active');button.setAttribute('aria-pressed','false');};
      button.onclick=()=>{
        if(abort){cancel();return;}cancelReselect();cancelReselect=cancel;abort=new AbortController();const signal=abort.signal;
        button.textContent='Reselect text · [esc] to cancel';button.classList.add('is-active');button.setAttribute('aria-pressed','true');editorRoot?.classList.add('wm-reselecting');
        document.addEventListener('keydown',event=>{if(event.key==='Escape'){event.preventDefault();event.stopPropagation();cancel();}},{signal,capture:true});
        editorRoot?.addEventListener('pointerup',()=>{setTimeout(()=>{const view=currentView();const anchor=view?captureAnchor(view):null;if(!anchor||signal.aborted)return;button.disabled=true;options.onReanchor!(thread,anchor).then(cancel).catch(e=>onNotice((e as Error).message)).finally(()=>{button.disabled=false;});},0);},{signal});
      };details.append(button);
    }
    const earlier = thread.before ?? thread.anchor.before;
    const quotedText = earlier?.exact ?? thread.anchor.exact;
    const quote = createElement(orphaned ? "blockquote" : "p", (orphaned ? "wm-thread-quote" : "wm-thread-wording") + (earlier ? " wm-thread-before" : ""));
    quote.textContent = thread.anchor.visual ? `${thread.anchor.visual.kind} region` : quotedText || "(No quoted passage)";
    if (earlier) quote.title = "Earlier wording this comment was made on";
    if (!thread.anchor.visual && (orphaned || earlier || quotedText.length > 180)) {
      const context = createElement("details", "wm-thread-context");
      const summary = createElement("summary");
      summary.textContent = !orphaned ? (earlier ? "Earlier wording" : "Quoted passage") : "Expand quoted passage";
      summary.title = "Expand quoted passage";
      context.append(summary, quote);
      details.append(orphaned && quotedText.length <= 180 ? quote : context);
    }
    details.append(editableAnnotation(thread, thread.id, thread.body, "wm-thread-body", thread.actor, thread.createdAt));
    const replies = createElement("div", "wm-thread-replies");
    for (const reply of thread.replies ?? []) {
      const item = createElement("article", "wm-thread-reply");
      item.append(editableAnnotation(thread, reply.id, reply.body, "wm-thread-body", reply.actor, reply.createdAt));
      replies.append(item);
    }
    details.append(replies);
    details.append(threadReplyForm(thread));
    return details;
  }

  function threadReplyForm(thread: AnnotationThread): HTMLElement {
    const form = replyForm(thread);
    const stateButton = createElement("button", "wm-button wm-button-secondary tether-button");
    stateButton.type = "button";
    stateButton.textContent = thread.resolved ? "Reopen" : "Resolve";
    stateButton.addEventListener("click", async () => {
      try {
        await (thread.resolved ? onReopen(thread) : onResolve(thread));
      } catch (reason) {
        onNotice(reason instanceof Error ? reason.message : "Comment state could not be changed.");
      }
    });
    form.querySelector(".wm-annotation-actions")!.prepend(stateButton);
    return form;
  }

  // Match the count badge's endpoint grouping without merging conversation IDs.
  function passageKey(thread: AnnotationThread): string {
    const own = `thread:${thread.id}`;
    if (thread.orphaned || thread.anchor.visual) return own;
    const view = currentView();
    if (!view) return JSON.stringify([thread.anchor.exact, thread.anchor.projectionEnd]);
    const end = resolveAnchor(view.state.doc, thread.anchor)?.ranges.at(-1)?.to;
    return end == null ? own : `passage:${end}`;
  }

  function passageOrder(a: AnnotationThread, b: AnnotationThread): number {
    return a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);
  }

  function passageThreads(thread: AnnotationThread): AnnotationThread[] {
    const key = passageKey(thread);
    return visibleThreads().filter(candidate => passageKey(candidate) === key).sort(passageOrder);
  }

  function needsUserAttention(thread: AnnotationThread): boolean {
    return !thread.resolved && !thread.deleted && !actorMatches(latestMessage(thread).actor, localActor);
  }

  function attentionCount(): number {
    return state.threads.filter(needsUserAttention).length;
  }

  function canvasThreads(): AnnotationThread[] {
    const showResolved = filterOpen && (threadFilter === "all" || threadFilter === "resolved");
    return state.threads.filter(thread => !thread.deleted && (showResolved || !thread.resolved));
  }

  function visibleThreads(): AnnotationThread[] {
    const threads = canvasThreads();
    if (!filterOpen) return threads;
    const query = filterQuery.trim().toLocaleLowerCase();
    return threads.filter(thread => {
      if (threadFilter === "open" && thread.resolved) return false;
      if (threadFilter === "resolved" && !thread.resolved) return false;
      return !query || [thread.anchor.exact, ...[thread, ...(thread.replies ?? [])]
        .flatMap(message => [message.body, authorName(message.actor)])]
        .some(text => text.toLocaleLowerCase().includes(query));
    });
  }

  function revealThreadInFilter(thread: AnnotationThread): void {
    if (visibleThreads().some(candidate => candidate.id === thread.id)) return;
    filterQuery = "";
    threadFilter = thread.resolved ? "all" : "open";
    if (thread.resolved) filterOpen = true;
    applyThreadFilter();
  }

  function applyThreadFilter(): void {
    if (activeThreadId && !visibleThreads().some(thread => thread.id === activeThreadId)) selectThread(null);
    renderRail();
    syncDecorations();
  }

  function setFilterOpen(open: boolean): void {
    filterOpen = open;
    if (!open) { filterQuery = ""; threadFilter = "open"; }
    applyThreadFilter();
    if (open) railHeader.search.focus({ preventScroll: true });
  }

  function syncDecorations(view = currentView()): void {
    options.onVisibleThreadsChange?.(canvasThreads(), activeThreadId);
    if (view && !view.isDestroyed) view.dispatch(view.state.tr.setMeta(annotationUiPluginKey, {
      threads: canvasThreads(), draftAnchor: composerAnchor ?? null, activeThreadId,
    } satisfies AnnotationPluginMeta));
  }

  function renderThread(thread: AnnotationThread, orphaned: boolean): HTMLElement {
    const signature = JSON.stringify([thread, orphaned, authorSignature(thread)]);
    const cached = cards.get(thread.id);
    const active = state.threads.find(candidate => candidate.id === activeThreadId);
    const selected = Boolean(active && passageKey(active) === passageKey(thread));
    if (cached?.signature === signature) {
      cached.card.classList.toggle("is-selected", selected);
      return cached.card;
    }
    const latest = latestMessage(thread);
    const card = createElement("article", "wm-thread-card tether-thread-card");
    card.dataset.threadId = thread.id;
    if (thread.id === activeThreadId) card.classList.add("is-active", "is-expanded");
    if (thread.hasNewActivity) card.classList.add("is-attention");
    if (selected) card.classList.add("is-selected");
    if (orphaned) card.classList.add("is-orphaned");
    if (thread.resolved) card.classList.add("is-resolved");
    const summary = createElement("button", "wm-thread-summary");
    summary.type = "button";
    summary.setAttribute("aria-expanded", String(thread.id === activeThreadId));
    summary.setAttribute("aria-label", `Open thread started by ${authorName(thread.actor)}`);
    const identity = createElement("span", "wm-thread-identity");
    const actor = createElement("span", "wm-thread-actor tether-message-author");
    if (!actorMatches(latest.actor, localActor)) actor.classList.add("is-agent");
    signAuthor(actor, latest.actor);
    actor.title = formatTimestamp(latest.createdAt);
    identity.append(actor);
    const labels = createElement("span", "wm-thread-labels");
    const status = createElement("span", "wm-thread-status");
    status.textContent = thread.resolved ? "Resolved" : "Open";
    labels.append(status);
    if (orphaned) {
      const location = createElement("span", "wm-thread-location");
      location.textContent = "Orphaned";
      labels.append(location);
    }
    const excerpt = createElement("span", "wm-thread-excerpt");
    excerpt.textContent = latest.body;
    const count = createElement("span", "wm-thread-count tether-badge tether-badge--messages");
    const replyCount = thread.replies?.length ?? 0;
    count.textContent = String(replyCount + 1);
    count.setAttribute("aria-label", `${replyCount + 1} ${replyCount ? "messages" : "message"}`);
    summary.append(identity, labels, excerpt);
    if (orphaned && !thread.anchor.visual) {
      const quote = createElement("span", "wm-thread-quote");
      const text = thread.before?.exact ?? thread.anchor.before?.exact ?? thread.anchor.exact;
      quote.textContent = `${text.slice(0, 160)}${text.length > 160 ? "…" : ""}`;
      summary.prepend(quote);
    }
    card.append(count);
    {
      const select = createElement("input", "wm-thread-select");
      select.type = "checkbox";
      select.checked = batchSelection.has(thread.id);
      select.setAttribute("aria-label", `Select thread started by ${authorName(thread.actor)}`);
      select.addEventListener("change", () => {
        if (select.checked) batchSelection.add(thread.id); else batchSelection.delete(thread.id);
        renderRail();
      });
      card.append(select);
    }
    const clippedContent = createElement("div", "wm-thread-card-content");
    clippedContent.append(summary);
    card.append(clippedContent);

    const details = renderThreadDetails(thread, orphaned);
    details.hidden = thread.id !== activeThreadId;
    clippedContent.append(details);
    const activate = () => {
      if (batchResolving) {
        if (batchSelection.has(thread.id)) batchSelection.delete(thread.id); else batchSelection.add(thread.id);
        renderRail();
        return;
      }
      if (activeThreadId === thread.id) {
        controller.clearThreadSelection();
      } else {
        controller.openThread(thread.id);
        if (activeThreadId === thread.id && !thread.anchor.visual) {
          const target = [...(editorRoot?.querySelectorAll<HTMLElement>('[data-wm-annotation-id]') ?? [])]
            .find(node => node.dataset.wmAnnotationId === thread.id);
          const documentScroller = target?.closest<HTMLElement>('.wm-document-scroll');
          if (target && documentScroller) {
            const viewport = documentScroller.getBoundingClientRect();
            const highlight = target.getBoundingClientRect();
            smoothScroll(documentScroller, documentScroller.scrollTop + highlight.top - viewport.top - (viewport.height - highlight.height) / 2);
          }
        }
      }
    };
    summary.addEventListener("click", activate);
    card.addEventListener("click", event => {
      if (!(event.target instanceof Element) || event.target.closest('button, input, textarea, a, summary, [aria-haspopup]')) return;
      if (!card.ownerDocument.getSelection()?.isCollapsed) return;
      activate();
    });
    if (cached) {
      // Preserve the live reply form and active edit controls across remote updates.
      const form = cached.card.querySelector('.wm-annotation-reply-form');
      if (form) {
        const nextForm = card.querySelector('.wm-annotation-reply-form');
        const stateButton = nextForm?.querySelector('.wm-button-secondary');
        if (stateButton) form.querySelector('.wm-button-secondary')?.replaceWith(stateButton);
        nextForm?.replaceWith(form);
      }
      preserveMessageEditors(cached.card, card);
      cached.card.className = card.className;
      cached.card.replaceChildren(...card.childNodes);
      cards.set(thread.id, { card: cached.card, signature });
      return cached.card;
    }
    cards.set(thread.id, { card, signature });
    return card;
  }

  function setBatchResolving(on: boolean): void {
    if (batchResolving === on) return;
    const bar = railHeader.batchBar;
    const from = bar.getBoundingClientRect().height;
    batchAnimation?.cancel();
    batchAnimation = undefined;
    batchResolving = on;
    batchSelection.clear();
    rail.classList.toggle("is-batch", on);
    if (!on && bar.contains(document.activeElement)) railHeader.batch.focus({ preventScroll: true });
    bar.inert = !on;
    bar.hidden = false;
    renderRail();
    const to = on ? bar.scrollHeight : 0;
    const motion = componentMotion(bar, 'card');
    if (!bar.animate || !Number(motion.duration) || Math.abs(from - to) < 1) {
      bar.hidden = !on;
      return;
    }
    // The inner controls retain their natural height while the bar clips them away.
    const animation = bar.animate([{ height: `${from}px` }, { height: `${to}px` }], motion);
    batchAnimation = animation;
    animation.onfinish = () => {
      if (batchAnimation !== animation) return;
      batchAnimation = undefined;
      bar.hidden = !batchResolving;
    };
  }

  async function changeSelectedThreads(resolved: boolean): Promise<void> {
    if (batchSubmitting) return;
    const selected = state.threads.filter(thread => batchSelection.has(thread.id) && !thread.deleted && Boolean(thread.resolved) !== resolved);
    batchSubmitting = true;
    renderRail();
    try {
      for (const thread of selected) await (resolved ? onResolve(thread) : onReopen(thread));
      setBatchResolving(false);
    } catch (reason) {
      onNotice(reason instanceof Error ? reason.message : "Thread state could not be changed.");
    } finally {
      batchSubmitting = false;
      renderRail();
    }
  }

  function updateThreadRunway(): void {
    if (options.turnControl) {
      const clearance = `${options.turnControl.offsetHeight + 14}px`;
      if (rail.style.getPropertyValue("--wm-go-clearance") !== clearance) rail.style.setProperty("--wm-go-clearance", clearance);
    }
    if (!scroller.clientHeight) return;
    // Leave the last thread below the glass header even at maximum scroll.
    // Go-button clearance already contributes trailing space inside content.
    const clearance = parseFloat(getComputedStyle(content).paddingBottom) || 0;
    const padding = `${Math.max(28, scroller.clientHeight - railHeader.header.offsetHeight - clearance - 12)}px`;
    if (scroller.style.paddingBottom !== padding) scroller.style.paddingBottom = padding;
  }

  // The only writer of thread selection. Decorations and drawer expansion derive from it.
  function selectThread(threadId: string | null): void {
    activeThreadId = threadId;
    syncDecorations();
    updateExpansion(threadId ?? undefined);
  }

  function updateExpansion(alignId?: string): void {
    stopThreadScroll();
    const before = new Map([...cards.values()].map(({ card }) => [card, card.getBoundingClientRect().height]));
    for (const animation of threadAnimations.values()) animation.cancel();
    threadAnimations.clear();
    const active = state.threads.find(thread => thread.id === activeThreadId);
    const selectedIds = new Set(active ? passageThreads(active).map(thread => thread.id) : []);
    for (const [id, { card }] of cards) {
      const expanded = id === activeThreadId;
      card.classList.remove('is-collapsing');
      card.classList.toggle('is-active', expanded);
      card.classList.toggle('is-expanded', expanded);
      card.classList.toggle('is-selected', selectedIds.has(id));
      card.querySelector('.wm-thread-summary')?.setAttribute('aria-expanded', String(expanded));
      const details = card.querySelector<HTMLElement>('.wm-thread-details')!;
      if (!expanded && details.contains(document.activeElement)) card.querySelector<HTMLButtonElement>('.wm-thread-summary')?.focus({ preventScroll: true });
      details.inert = !expanded;
      details.hidden = !expanded;
    }
    // A trailing runway permits even the last card to align below the header.
    // Retain it while that card stays anchored, including after collapse.
    updateThreadRunway();
    const alignedCard = alignId ? cards.get(alignId)?.card : undefined;
    const viewportTop = Math.max(scroller.getBoundingClientRect().top, rail.querySelector('.wm-annotation-rail-header')?.getBoundingClientRect().bottom ?? 0) + 12;
    const destination = alignedCard ? scroller.scrollTop + alignedCard.getBoundingClientRect().top - viewportTop : undefined;
    if (!(rail.ownerDocument.defaultView?.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? true)) {
      for (const { card } of cards.values()) {
        const from = before.get(card) ?? 0, to = card.getBoundingClientRect().height;
        if (!card.isConnected || Math.abs(from - to) < 1 || !card.animate) continue;
        const details = card.querySelector<HTMLElement>('.wm-thread-details')!;
        const collapsed = card.dataset.threadId !== activeThreadId;
        // Keep exiting content painted while the measured card clips it away.
        if (collapsed) { details.hidden = false; card.classList.add("is-collapsing"); }
        const animation = card.animate([{ height: `${from}px` }, { height: `${to}px` }], componentMotion(card, 'card'));
        threadAnimations.set(card, animation);
        animation.onfinish = () => { if (threadAnimations.get(card) !== animation) return; threadAnimations.delete(card); details.hidden = collapsed; card.classList.remove("is-collapsing"); };
      }
    }
    if (destination !== undefined && railOpen && scroller.getClientRects().length) stopThreadScroll = smoothScroll(scroller, destination);
  }

  function renderRailVisibility(animate = false): void {
    const wasHidden = rail.hidden;
    const fromTransform = wasHidden ? 'translateX(100%)' : getComputedStyle(rail).transform;
    const fromOpacity = wasHidden ? '0' : getComputedStyle(rail).opacity;
    drawerAnimation?.cancel();
    rail.dataset.open = String(railOpen);
    rail.inert = !railOpen;
    if (!railOpen && rail.contains(document.activeElement)) (options.visualDrawer ? root.closest('dialog')?.querySelector<HTMLElement>('.wm-diagram-viewport') : document.querySelector<HTMLElement>('#comment'))?.focus({ preventScroll: true });
    if (!animate || (rail.ownerDocument.defaultView?.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? true) || !rail.animate) { rail.hidden = !railOpen; return; }
    rail.hidden = false;
    drawerAnimation = rail.animate([{ transform: fromTransform, opacity: fromOpacity }, { transform: railOpen ? 'translateX(0)' : 'translateX(100%)', opacity: railOpen ? 1 : 0 }], componentMotion(rail, 'drawer'));
    drawerAnimation.onfinish = () => { rail.hidden = !railOpen; drawerAnimation = undefined; };
  }

  function createRailHeader() {
    const header = createElement("header", "wm-annotation-rail-header");
    const row = createElement("div", "wm-rail-header-row");
    row.dataset.tetherToolbar = "";
    const heading = createElement("div", "wm-rail-heading");
    const selectAll = createElement("input", "wm-thread-select wm-select-all");
    selectAll.type = "checkbox";
    selectAll.setAttribute("aria-label", "Select all threads");
    selectAll.addEventListener("change", () => {
      if (selectAll.checked) for (const id of selectAll.dataset.ids?.split(" ").filter(Boolean) ?? []) batchSelection.add(id);
      else batchSelection.clear();
      renderRail();
    });
    const title = createElement("h2");
    title.textContent = "Threads";
    heading.append(selectAll, title);
    const filter = createElement("button", "wm-rail-button wm-thread-filter");
    filter.type = "button";
    filter.title = "Filter threads";
    filter.setAttribute("aria-label", filter.title);
    filter.innerHTML = iconSvg("funnel");
    filter.addEventListener("click", () => setFilterOpen(!filterOpen));
    const batch = createElement("button", "wm-rail-button wm-thread-batch");
    batch.type = "button";
    batch.title = "Select threads";
    batch.setAttribute("aria-label", batch.title);
    batch.innerHTML = iconSvg("square-check");
    batch.addEventListener("click", () => setBatchResolving(!batchResolving));
    const controls = createElement("div", "wm-annotation-rail-controls");
    controls.append(filter, batch);
    if (options.fileControl) controls.append(options.fileControl);
    const hide = createElement("button", "wm-rail-button wm-hide-threads");
    hide.type = "button";
    hide.title = "Hide threads";
    hide.setAttribute("aria-label", "Hide threads");
    hide.innerHTML = '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M3 10h10m-4-4 4 4-4 4m7-10v12"/></svg>';
    hide.addEventListener("click", () => controller.setRailOpen(false));
    controls.append(hide);
    row.append(heading, controls);

    const filters = createElement("div", "wm-thread-filters");
    const field = createElement("label", "tether-field");
    const search = createElement("input");
    search.type = "text";
    search.placeholder = "Filter threads or authors";
    search.setAttribute("aria-label", search.placeholder);
    search.addEventListener("input", () => { filterQuery = search.value; applyThreadFilter(); });
    const clear = createElement("button", "wm-rail-button");
    clear.type = "button";
    clear.title = "Clear filter";
    clear.setAttribute("aria-label", clear.title);
    clear.innerHTML = iconSvg("x");
    clear.addEventListener("click", () => { filterQuery = ""; applyThreadFilter(); search.focus({ preventScroll: true }); });
    field.append(search, clear);
    const chips = createElement("div", "wm-thread-filter-states");
    chips.setAttribute("role", "group");
    chips.setAttribute("aria-label", "Thread state");
    for (const [value, label] of [["open", "Open"], ["resolved", "Resolved"], ["all", "All"]] as const) {
      const chip = createElement("button", "tether-chip");
      chip.type = "button";
      chip.textContent = label;
      chip.dataset.filter = value;
      chip.addEventListener("click", () => { threadFilter = value; applyThreadFilter(); });
      chips.append(chip);
    }
    filters.append(field, chips);
    header.append(row, filters);

    const batchBar = createElement("div", "wm-thread-batch-bar");
    batchBar.hidden = true;
    const batchContent = createElement("div", "wm-thread-batch-content");
    const selectedCount = createElement("span");
    selectedCount.setAttribute("role", "status");
    const resolve = createElement("button", "tether-button");
    resolve.type = "button";
    resolve.textContent = "Resolve";
    resolve.addEventListener("click", () => void changeSelectedThreads(true));
    const reopen = createElement("button", "tether-button");
    reopen.type = "button";
    reopen.textContent = "Reopen";
    reopen.addEventListener("click", () => void changeSelectedThreads(false));
    batchContent.append(selectedCount, resolve, reopen);
    batchBar.append(batchContent);
    return { header, selectAll, filter, batch, filters, search, clear, chips, batchBar, selectedCount, resolve, reopen };
  }

  /** Updates the persistent controls in place so typing and gutter motion keep their state. */
  function renderRailHeader(selectableIds: readonly string[]): void {
    const { selectAll, filter, batch, filters, search, clear, chips, selectedCount, resolve, reopen } = railHeader;
    const selected = selectableIds.filter(id => batchSelection.has(id)).length;
    selectAll.dataset.ids = selectableIds.join(" ");
    selectAll.checked = selected > 0 && selected === selectableIds.length;
    selectAll.indeterminate = selected > 0 && selected < selectableIds.length;
    selectAll.disabled = !selectableIds.length || batchSubmitting;
    for (const select of content.querySelectorAll<HTMLInputElement>(".wm-thread-card > .wm-thread-select")) {
      select.checked = batchSelection.has(select.closest<HTMLElement>(".wm-thread-card")!.dataset.threadId!);
      select.disabled = batchSubmitting;
    }
    filter.setAttribute("aria-pressed", String(filterOpen));
    filter.setAttribute("aria-expanded", String(filterOpen));
    filters.hidden = !filterOpen;
    search.value = filterQuery;
    clear.hidden = !filterQuery;
    for (const chip of chips.querySelectorAll<HTMLButtonElement>("button")) chip.setAttribute("aria-pressed", String(chip.dataset.filter === threadFilter));
    batch.setAttribute("aria-pressed", String(batchResolving));
    batch.disabled = batchSubmitting;
    selectedCount.textContent = `${selected} selected`;
    const selectedThreads = state.threads.filter(thread => batchSelection.has(thread.id));
    resolve.disabled = batchSubmitting || !selectedThreads.some(thread => !thread.resolved);
    reopen.disabled = batchSubmitting || !selectedThreads.some(thread => thread.resolved);
  }

  function renderRail(): void {
    const nextContent: HTMLElement[] = [];
    const allThreads = state.threads.filter((thread) => !thread.deleted);
    const threads = visibleThreads().sort(threadSort);
    const view = currentView();
    const resolved = new Map<string, boolean>();
    for (const thread of threads) {
      // A rail can render before Milkdown has mounted. Only classify by
      // resolver when a view exists; the decoration plugin will resolve again
      // once the host attaches it.
      resolved.set(thread.id, Boolean(thread.orphaned || (view && !resolveAnchor(view.state.doc, thread.anchor))));
    }
    const groups = new Map<string, AnnotationThread[]>();
    for (const thread of threads.filter(thread => !resolved.get(thread.id))) {
      const key = passageKey(thread);
      const group = groups.get(key) ?? [];
      group.push(thread);
      groups.set(key, group);
    }
    const validThreads = [...groups.values()].flatMap(group => group.sort(passageOrder));
    const orphanedThreads = threads.filter((thread) => resolved.get(thread.id));
    for (const id of batchSelection) if (!threads.some(thread => thread.id === id)) batchSelection.delete(id);
    if (threads.length === 0) {
      const empty = createElement("p", "wm-empty-comments");
      empty.textContent = filterOpen ? "No threads match." : allThreads.length ? "No open threads." : "No threads.";
      nextContent.push(empty);
    }
    for (const thread of validThreads) nextContent.push(renderThread(thread, false));
    if (orphanedThreads.length > 0) {
      reconcileChildren(orphanGroup, [orphanHeading, ...orphanedThreads.map(thread => renderThread(thread, true))]);
      nextContent.push(orphanGroup);
    }
    reconcileChildren(content, nextContent);
    renderRailHeader(threads.map(thread => thread.id));
    for (const id of cards.keys()) if (!allThreads.some(thread => thread.id === id)) cards.delete(id);
    for (const id of visualThreadCurrent.keys()) if (!allThreads.some(thread => thread.id === id)) visualThreadCurrent.delete(id);
    renderRailVisibility();
  }

  function handleEditorClick(event: Event): void {
    if (!(event.target instanceof Element)) return;
    if (!event.target.closest('[data-wm-annotation-id]')) controller.clearThreadSelection();
    const handle = event.target.closest<HTMLElement>('dl[data-type="footnote_definition"] > dt');
    if (handle && editorRoot) {
      const label = handle.parentElement?.dataset.label?.toUpperCase();
      const reference = [...editorRoot.querySelectorAll<HTMLElement>('sup[data-type="footnote_reference"]')]
        .find(node => node.dataset.label?.toUpperCase() === label);
      if (reference) {
        event.preventDefault();
        reference.scrollIntoView({ behavior: window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth', block: 'center' });
      }
      return;
    }
    const reference = event.target.closest<HTMLElement>([
      'sup[data-type="footnote_reference"]',
      "[data-footnote-reference]",
      "sup.footnote-reference",
    ].join(", "));
    if (!reference || !editorRoot) return;
    event.preventDefault();
    showFootnotePopover(editorRoot, reference, currentView());
  }

  function handleFootnoteKeydown(event: KeyboardEvent): void {
    if (event.key !== "Enter" || !(event.target instanceof Element) || !event.target.matches('dl[data-type="footnote_definition"] > dt')) return;
    handleEditorClick(event);
  }

  function handleEscape(event: KeyboardEvent): void {
    if (event.key === "Escape") controller.clearThreadSelection();
  }

  root.ownerDocument.addEventListener("keydown", handleEscape);
  editorRoot?.addEventListener("click", handleEditorClick);
  editorRoot?.addEventListener("keydown", handleFootnoteKeydown);
  renderRail();
  onPendingCountChange(0);
  return controller;
}
