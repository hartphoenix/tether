import type { Ctx } from '@milkdown/kit/ctx';
import { remarkPluginsCtx, remarkStringifyOptionsCtx } from '@milkdown/kit/core';
import { remarkGFMPlugin } from '@milkdown/kit/preset/gfm';
import { defaultHandlers, type Options } from 'mdast-util-to-markdown';
import { remarkEmptyParagraphs } from '../core/markdown-empty-paragraphs';

/** Preserve content and set the Markdown style written by Milkdown. */
export function configureMarkdownSerialization(ctx: Ctx): void {
  // Restore breaks before Milkdown removes them.
  ctx.update(remarkPluginsCtx, plugins => [{ plugin: remarkEmptyParagraphs, options: {} }, ...plugins]);
  ctx.update(remarkGFMPlugin.options.key, previous => ({ ...previous, tablePipeAlign: false }));
  ctx.update(remarkStringifyOptionsCtx, (previous): Options => {
    const text = previous.handlers?.text;
    const hardBreak = previous.handlers?.break ?? defaultHandlers.break;
    const html = previous.handlers?.html ?? defaultHandlers.html;
    const stringifyHtml: typeof html = (node, parent, state, info) => {
      if (state.stack.includes('tableCell') && node.value.trim() === '<br />') return '';
      return html(node, parent, state, info);
    };
    if ('peek' in html) Object.assign(stringifyHtml, { peek: html.peek });

    return {
      ...previous,
      bullet: '-',
      rule: '-',
      handlers: {
        ...previous.handlers,
        break(node, parent, state, info) {
          if (state.stack.includes('tableCell')) return '<br>';
          return hardBreak(node, parent, state, info);
        },
        html: stringifyHtml,
        text(node, parent, state, info) {
          // Milkdown's trailing-space shortcut bypasses escaping.
          if (node.value.includes('$') || node.value.includes('`') || !text) {
            return state.safe(node.value, { ...info, encode: [] });
          }
          return text(node, parent, state, info);
        },
      },
    };
  });
}
