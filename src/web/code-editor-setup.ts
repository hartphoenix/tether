import { EditorState, Prec, Transaction } from '@codemirror/state';
import type { KeyBinding } from '@codemirror/view';
import { lineNumbers, highlightActiveLineGutter, highlightSpecialChars, drawSelection, dropCursor, rectangularSelection, crosshairCursor, highlightActiveLine, keymap } from '@codemirror/view';
import { foldGutter, indentOnInput, syntaxHighlighting, defaultHighlightStyle, bracketMatching, foldKeymap } from '@codemirror/language';
import { history, defaultKeymap, historyKeymap, indentWithTab } from '@codemirror/commands';
import * as commands from '@codemirror/commands';
import { highlightSelectionMatches, searchKeymap } from '@codemirror/search';
import { closeBrackets, autocompletion, closeBracketsKeymap, completionKeymap, acceptCompletion, deleteBracketPair } from '@codemirror/autocomplete';
import { lintKeymap } from '@codemirror/lint';
import { editorKeybindings } from './editor-keymaps';

// Keep CodeMirror's platform/modifier matching, and the same host exclusions as
// the installed keymaps. Reading commands (including Mod-I) are left alone.
const bodyCommands = new Set<NonNullable<KeyBinding['run']>>([
  commands.moveLineUp, commands.moveLineDown, commands.copyLineUp, commands.copyLineDown,
  commands.insertBlankLine, commands.indentSelection, commands.indentMore, commands.indentLess,
  commands.deleteLine, commands.toggleComment, commands.toggleBlockComment,
  commands.insertNewlineAndIndent, commands.deleteCharBackward, commands.deleteCharForward,
  commands.deleteGroupBackward, commands.deleteGroupForward,
  commands.deleteLineBoundaryBackward, commands.deleteLineBoundaryForward,
  commands.deleteToLineEnd, commands.deleteToLineStart, commands.splitLine, commands.transposeChars,
  commands.undo, commands.redo, deleteBracketPair, acceptCompletion,
]);
export function createCodeReviewGuard(reviewing: () => boolean, blocked: () => void) {
  const stop = () => { if (!reviewing()) return false; blocked(); return true; };
  const bindings = editorKeybindings([
    ...defaultKeymap, indentWithTab, ...historyKeymap, ...closeBracketsKeymap, ...completionKeymap,
  ]).filter(binding => binding.run && bodyCommands.has(binding.run)).map(binding => ({
    key: binding.key, mac: binding.mac, win: binding.win, linux: binding.linux,
    run: stop, shift: binding.shift && bodyCommands.has(binding.shift) ? stop : undefined,
  }));
  return [
    Prec.highest(keymap.of(bindings)),
    // Also stop user changes from completion clicks and other input paths. The
    // node view's document synchronization has no userEvent annotation and must
    // still follow incoming changes, acceptance and reverts.
    EditorState.transactionFilter.of(tr => {
      if (reviewing() && tr.docChanged && tr.annotation(Transaction.userEvent)) { blocked(); return []; }
      return tr;
    }),
  ];
}

// CodeMirror's basicSetup is not configurable; preserve its features with our keymap.
export const codeEditorSetup = [
  keymap.of(editorKeybindings([...defaultKeymap, indentWithTab])),
  lineNumbers(), highlightActiveLineGutter(), highlightSpecialChars(), history(), foldGutter(),
  drawSelection(), dropCursor(), EditorState.allowMultipleSelections.of(true), indentOnInput(),
  syntaxHighlighting(defaultHighlightStyle, { fallback: true }), bracketMatching(), closeBrackets(),
  autocompletion(), rectangularSelection(), crosshairCursor(), highlightActiveLine(), highlightSelectionMatches(),
  keymap.of(editorKeybindings([...closeBracketsKeymap, ...defaultKeymap, ...searchKeymap, ...historyKeymap, ...foldKeymap, ...completionKeymap, ...lintKeymap])),
];
