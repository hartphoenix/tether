import type { Ctx } from '@milkdown/kit/ctx';
import { inlineCodeKeymap, strongKeymap, blockquoteKeymap, headingKeymap, bulletListKeymap, orderedListKeymap, listItemKeymap } from '@milkdown/kit/preset/commonmark';
import { tableKeymap } from '@milkdown/kit/preset/gfm';
import type { KeyBinding } from '@codemirror/view';

// Leave host navigation shortcuts unhandled so the embedding app can receive them.
const hostShortcuts = new Set(['Mod-e', 'Mod-b', 'Mod-Shift-b', 'Mod-[', 'Mod-]', ...Array.from({ length: 8 }, (_, i) => `Mod-Alt-${i + 1}`)]);

export function configureEditorKeymaps(ctx: Ctx): void {
  function filter<T extends Record<string, { shortcuts: string | string[] }>>(entries: T): T {
    const next = { ...entries };
    for (const name in next) next[name] = { ...next[name], shortcuts: [next[name].shortcuts].flat().filter(shortcut => !hostShortcuts.has(shortcut)) };
    return next;
  }
  ctx.update(inlineCodeKeymap.key, filter);
  ctx.update(strongKeymap.key, filter);
  ctx.update(blockquoteKeymap.key, filter);
  ctx.update(headingKeymap.key, filter);
  ctx.update(bulletListKeymap.key, filter);
  ctx.update(orderedListKeymap.key, filter);
  ctx.update(listItemKeymap.key, filter);
  ctx.update(tableKeymap.key, filter);
}

export function editorKeybindings(bindings: readonly KeyBinding[]): KeyBinding[] {
  return bindings.filter(binding => !hostShortcuts.has(binding.key ?? '') && !hostShortcuts.has(binding.mac ?? ''));
}
