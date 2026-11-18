import { JSDOM } from "jsdom";
import { prepareMarkdown, restoreMarkdown } from "../src/core/markdown-codec";
import { configureMarkdownSerialization } from "../src/web/markdown-serialization";

export function installEditorDom(): void {
  const dom = new JSDOM('<!doctype html>', { url: "http://localhost", pretendToBeVisual: true });
  const window = dom.window as unknown as Window & typeof globalThis;
  Object.defineProperty(window.navigator, "hardwareConcurrency", { value: 2 });
  Object.assign(globalThis, {
    window,
    document: window.document,
    navigator: window.navigator,
    Node: window.Node,
    Element: window.Element,
    HTMLElement: window.HTMLElement,
    SVGElement: window.SVGElement,
    ShadowRoot: window.ShadowRoot,
    customElements: window.customElements,
    DocumentFragment: window.DocumentFragment,
    MutationObserver: window.MutationObserver,
    getComputedStyle: window.getComputedStyle,
    requestAnimationFrame: (callback: FrameRequestCallback) => setTimeout(() => callback(Date.now()), 0),
    cancelAnimationFrame: clearTimeout,
    ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
    IntersectionObserver: class { observe() {} unobserve() {} disconnect() {} },
  });
}

/** Load Markdown into a Crepe editor configured as the reader saves, and serialize it. */
export async function roundTrip(markdown: string): Promise<string> {
  installEditorDom();
  const { Crepe } = await import("@milkdown/crepe");
  const { editorMarkdown, frontmatter } = prepareMarkdown(markdown);
  const root = document.createElement("div");
  document.body.append(root);
  const crepe = new Crepe({
    root,
    defaultValue: editorMarkdown,
    features: { [Crepe.Feature.TopBar]: true, [Crepe.Feature.BlockEdit]: false },
  });
  crepe.editor.config(configureMarkdownSerialization);
  await crepe.create();
  try {
    return restoreMarkdown(crepe.getMarkdown(), frontmatter);
  } finally {
    await crepe.destroy();
  }
}
