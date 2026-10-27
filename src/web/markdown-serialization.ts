import type { Ctx } from '@milkdown/kit/ctx';
import { remarkPluginsCtx, remarkStringifyOptionsCtx } from '@milkdown/kit/core';
import { remarkEmptyParagraphs } from '../core/markdown-empty-paragraphs';

/** Preserve empty paragraphs and literal text when Markdown round-trips through Milkdown. */
export function configureMarkdownSerialization(ctx: Ctx): void {
  // Run before Milkdown's HTML-break removal so saved empty paragraphs survive reload.
  ctx.update(remarkPluginsCtx, plugins => [{ plugin: remarkEmptyParagraphs, options: {} }, ...plugins]);
  // Milkdown's trailing-space shortcut bypasses escaping, including math delimiters.
  ctx.update(remarkStringifyOptionsCtx, previous => {
    const text = previous.handlers?.text;
    return { ...previous, handlers: { ...previous.handlers, text(node, parent, state, info) {
      if (node.value.includes('$') || !text) return state.safe(node.value, { ...info, encode: [] });
      return text(node, parent, state, info);
    } } };
  });
}
