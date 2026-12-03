/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
import { transcriptSelector } from "./dom";
import { parseSubmitted, type SubmittedPart } from "./submitted";
import { renderQuotedPassage } from "./quoted-passage";
import { isBatchCarrier } from "./queue";

const sourceSelector = `${transcriptSelector} [data-testid="user-message"] [data-message-text="true"]:not([data-tether-submitted])`;
const sourceAttribute = "data-tether-submitted-source";
const css = `
[data-tether-submitted-source], [data-tether-batch-carrier] { display:none !important; }
[data-tether-submitted] { white-space:pre-wrap; overflow-wrap:anywhere; user-select:text; min-width:0; }
[data-tether-submitted] p { margin:0; }
[data-tether-submitted] > :not(:first-child) { margin-top:12px; }
[data-tether-submitted] blockquote { margin:0; padding:0 0 0 10px; border-left:2px solid var(--colors-accent); }
[data-tether-submitted] > section > blockquote { padding:10px 12px; border-radius:6px; background:var(--colors-surface0); color:var(--colors-foreground); }
[data-tether-submitted] .tether-submitted-markdown > :not(:first-child) { margin-top:.6em; }
[data-tether-submitted] .tether-submitted-markdown :is(ul,ol) { white-space:normal; padding-left:1.5em; margin-block:0; }
[data-tether-submitted] .tether-submitted-markdown :is(p,li) { white-space:pre-wrap; }
[data-tether-submitted] .tether-submitted-markdown a { color:inherit; text-decoration:underline; }
[data-tether-submitted] .tether-submitted-markdown code { font-family:ui-monospace,monospace; }
[data-tether-submitted] .wm-note-table { overflow-x:auto; white-space:normal; }
[data-tether-submitted] .tether-submitted-speaker { color:var(--colors-foreground-muted); font-size:.8em; margin-bottom:3px; }
[data-tether-submitted] .tether-submitted-feedback { margin-top:6px; }
[data-tether-submitted] pre { margin:0; font:inherit; font-family:ui-monospace,monospace; white-space:pre-wrap; }
`;

export function renderSubmittedParts(parts: SubmittedPart[]): HTMLElement {
  const body = document.createElement("div");
  body.dataset.tetherSubmitted = "true";
  body.dataset.messageText = "true"; // Keep visible text available to native find-in-chat.
  for (const part of parts) {
    if (part.kind === "prose") {
      // Separators become spacing between blocks; prose itself remains native plain text.
      const text = part.text.replace(/^(?:\r?\n)+|(?:\r?\n)+$/g, "");
      if (text) { const p = document.createElement("p"); p.textContent = text; body.append(p); }
      continue;
    }
    const section = document.createElement("section"), quote = document.createElement("blockquote"), speaker = document.createElement("div");
    speaker.className = "tether-submitted-speaker";
    speaker.textContent = part.draft.code ? "Code" : part.draft.from === "assistant" ? "Assistant" : part.draft.from === "user" ? "You" : "Selected passage";
    const passage = part.draft.code ? document.createElement("pre") : renderQuotedPassage(part.draft.quote);
    if (part.draft.code) {
      passage.textContent = part.draft.quote;
      passage.dataset.pmono = ""; // Opt out of Paseo's app-wide UI font rule.
      passage.dataset.paseoMarkdownTag = "pre";
      if (typeof part.draft.code === "string") passage.dataset.paseoMarkdownLanguage = part.draft.code;
    } else {
      passage.className = "tether-submitted-markdown";
      for (const code of passage.querySelectorAll<HTMLElement>("pre,code")) {
        code.dataset.pmono = "";
        code.dataset.paseoMarkdownTag = code.tagName.toLowerCase();
      }
    }
    quote.append(speaker, passage); section.append(quote);
    if (part.draft.feedback) {
      const feedback = document.createElement("p"); feedback.className = "tether-submitted-feedback";
      feedback.textContent = part.draft.feedback; section.append(feedback);
    }
    body.append(section);
  }
  return body;
}

// Native message decoration and plugin timeline items share one style lifetime.
let styleMount: { element: HTMLStyleElement; users: number } | undefined;
export function mountSubmittedStyles(): () => void {
  if (!styleMount) {
    const element = document.createElement("style"); element.textContent = css;
    document.head.append(element); styleMount = { element, users: 0 };
  }
  const mount = styleMount; mount.users++;
  return () => { if (--mount.users === 0) { mount.element.remove(); styleMount = undefined; } };
}

type Fiber = { key?: string | null; memoizedProps?: Record<string, unknown>; stateNode?: unknown; return?: Fiber | null; child?: Fiber | null; sibling?: Fiber | null; alternate?: Fiber | null };
const carrierAttribute = "data-tether-batch-carrier";
/** Paseo 0.18.2 shows a sent queued batch with the attachments it queued, including
 * Tether's carrier. Hide that one pill, found by React key `text:<index>`, only when every
 * pill's key matches Paseo's keying of the same attachments in order. Fails open:
 * if Paseo's internals differ, the pill stays visible and nothing else changes. */
function hideBatchCarriers(row: HTMLElement) {
  // React reuses a keyed node for whatever attachment later takes that index.
  for (const hidden of row.querySelectorAll(`[${carrierAttribute}]`)) hidden.removeAttribute(carrierAttribute);
  try {
    const key = Object.keys(row).find(key => key.startsWith("__reactFiber$"));
    const props = Object.keys(row).find(key => key.startsWith("__reactProps$"));
    let owner: Fiber | null | undefined = key ? Reflect.get(row, key) : undefined;
    // The node may still point at the previous render's fiber; the current one carries the node's current props.
    if (owner?.alternate && props && owner.alternate.memoizedProps === Reflect.get(row, props)) owner = owner.alternate;
    for (let depth = 0; owner && depth < 10 && !(Array.isArray(owner.memoizedProps?.attachments) && typeof owner.memoizedProps?.message === "string"); depth++) owner = owner.return;
    const attachments = owner?.memoizedProps?.attachments as unknown[] | undefined;
    if (!owner || !attachments) return;
    const carriers = new Set(attachments.flatMap((a, index) => isBatchCarrier(a) ? [`text:${index}`] : []));
    if (!carriers.size) return;
    // Paseo 0.18.2's key for each pill; any other list means indices may not line up, so hide nothing.
    const expected = attachments.map((a, index) => `${(a as { type?: unknown })?.type}:${a && typeof a === "object" && "number" in a ? (a as { number: unknown }).number : index}`).join("\n");
    const stack: Fiber[] = owner.child ? [owner.child] : [];
    for (let visited = 0; stack.length && visited < 5000; visited++) {
      const fiber = stack.pop()!;
      if (fiber.sibling) stack.push(fiber.sibling);
      if (!fiber.key || !carriers.has(fiber.key)) { if (fiber.child) stack.push(fiber.child); continue; }
      const pills: Fiber[] = [];
      for (let sibling = fiber.return?.child; sibling; sibling = sibling.sibling) pills.push(sibling);
      if (pills.map(pill => pill.key).join("\n") !== expected) return;
      for (const pill of pills) {
        if (!pill.key || !carriers.has(pill.key)) continue;
        let host: Fiber | null | undefined = pill;
        while (host && !(host.stateNode instanceof HTMLElement)) host = host.child;
        const element = host?.stateNode as HTMLElement | undefined;
        if (element && row.contains(element)) element.setAttribute(carrierAttribute, "");
      }
      const list = row.querySelector(`[${carrierAttribute}]`)?.parentElement;
      if (list && list !== row && [...list.children].every(child => child.hasAttribute(carrierAttribute))) list.setAttribute(carrierAttribute, "");
      return;
    }
  } catch { /* Fail open: the native pill stays visible. */ }
}

/** Paseo 0.11.2's public renderer replaces attachments and actions too. Keep its
 * native row and React-owned text untouched; mount only a reversible text view. */
export function startSubmittedAnnotations() {
  const releaseStyles = mountSubmittedStyles();
  const entries = new Map<HTMLElement, { text: string; body: HTMLElement; aria: string | null }>();
  const restore = (source: HTMLElement) => {
    const entry = entries.get(source); if (!entry) return;
    entry.body.remove(); source.removeAttribute(sourceAttribute);
    if (entry.aria === null) source.removeAttribute("aria-hidden"); else source.setAttribute("aria-hidden", entry.aria);
    entries.delete(source);
  };
  function refresh() {
    for (const row of document.querySelectorAll<HTMLElement>(`${transcriptSelector} [data-testid="user-message"]`)) hideBatchCarriers(row);
    for (const [source] of entries) if (!source.isConnected || !source.matches(sourceSelector)) restore(source);
    for (const source of document.querySelectorAll<HTMLElement>(sourceSelector)) {
      const text = source.textContent ?? "";
      let entry = entries.get(source);
      if (entry && entry.text !== text) { restore(source); entry = undefined; }
      if (!entry) {
        const parts = parseSubmitted(text); if (!parts) continue;
        entry = { text, body: renderSubmittedParts(parts), aria: source.getAttribute("aria-hidden") };
        entries.set(source, entry);
        source.setAttribute(sourceAttribute, ""); source.setAttribute("aria-hidden", "true");
      }
      if (source.nextSibling !== entry.body) source.after(entry.body);
      const native = getComputedStyle(source);
      // Native text owns its typography; keep it through theme/font changes.
      for (const property of ["font-family", "font-size", "font-weight", "line-height", "letter-spacing", "color"])
        entry.body.style.setProperty(property, native.getPropertyValue(property));
    }
  }
  let frame = 0;
  const observer = new MutationObserver(() => {
    if (!frame) frame = requestAnimationFrame(() => { frame = 0; refresh(); });
  });
  observer.observe(document.body, { childList: true, characterData: true, subtree: true });
  refresh();
  return { refresh, dispose() { observer.disconnect(); cancelAnimationFrame(frame); for (const [source] of entries) restore(source);
    for (const hidden of document.querySelectorAll(`[${carrierAttribute}]`)) hidden.removeAttribute(carrierAttribute);
    releaseStyles(); } };
}
