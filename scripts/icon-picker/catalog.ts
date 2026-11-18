import { iconSvg as lucideSvg } from '../../src/web/icons';

// Rows identify controls, not just glyphs: shared glyphs may get different replacements.
function row(id: string, label: string, area: string, source: string, size: number, suggestions: string[], rotate = false, note = '', targets: string[] = []) {
  return { id, label, area, source, lucide: null as string | null, size, suggestions, svg: '', rotate, note, targets };
}
function themeAction(id: string, label: string, icon: Parameters<typeof lucideSvg>[0], suggestions: string[], target: string) {
  return { ...row(id, label, 'Theme menu', 'src/web/themes.ts', 16, suggestions, false, '', [target]), lucide: icon, svg: lucideSvg(icon) };
}
function contextAction(action: string, label: string, suggestions: string[]) {
  return row(`folio-context-${action}`, label, 'Folio right-click menu', 'src/web/folio-page.ts', 16, suggestions, false,
    'Add an icon to the left of the label.', [`#row-menu [data-action="${action}"]`]);
}
const rail = 20 * 9 / 11;
export const rows = [
  row('source', 'Edit Markdown source', 'Reader', 'src/web/index.html', 16, ['code', 'code-xml', 'file-code']),
  row('document-zoom', 'Document zoom', 'Reader', 'src/web/index.html', 16, ['zoom-in', 'search', 'scan']),
  row('theme', 'Theme', 'Reader', 'src/web/index.html', 16, ['paintbrush', 'palette', 'swatch-book']),
  themeAction('theme-inherit', 'Inherit Paseo theme', 'layers-arrow-down', ['layers-arrow-down', 'layers', 'download'], '#theme-menu [data-inherit-paseo]'),
  themeAction('theme-maker', 'Theme maker…', 'layers-plus', ['layers-plus', 'palette', 'paintbrush'], '#theme-maker'),
  row('threads', 'Show threads', 'Reader', 'src/web/index.html', 16, ['message-square', 'messages-square', 'panel-right']),
  row('formatting', 'More formatting tools', 'Formatting', 'src/web/app.ts', 16, ['case-sensitive', 'type', 'text-cursor-input']),
  row('code-block', 'Insert code block', 'Formatting', 'src/web/app.ts', 16, ['square-code', 'code-xml', 'file-code']),
  row('decrease-quote', 'Decrease quote level', 'Formatting', 'src/web/app.ts', 16, ['quote', 'text-quote', 'indent-decrease'], true),
  row('thread-zoom', 'Thread zoom', 'Threads', 'src/web/thread-sizing.ts', rail, ['zoom-in', 'search', 'type']),
  row('file-actions', 'File actions', 'Threads', 'src/web/file-actions.ts', rail, ['file-cog', 'file', 'file-code']),
  row('show-resolved', 'Show resolved', 'Threads', 'src/web/annotations-ui.ts', rail, ['square-check', 'list-checks', 'circle-check']),
  row('edit-footnote', 'Edit footnote', 'Footnotes', 'src/web/annotations-ui.ts', 20, ['pencil-line', 'square-pen', 'pencil']),
  row('export-review', 'Export with annotations', 'Threads', 'src/web/annotations-ui.ts', rail, ['download', 'file-down', 'notebook-pen']),
  row('copy-review-path', 'Copy file path', 'Threads', 'src/web/annotations-ui.ts', rail, ['copy', 'file-code', 'clipboard-copy']),
  row('copy-path', 'Copy file path', 'File menu', 'src/web/file-actions.ts', 20, ['copy', 'clipboard-copy', 'file-code']),
  row('reveal', 'Reveal in Finder', 'File menu', 'src/web/file-actions.ts', 20, ['folder-open', 'folder-search', 'folder']),
  row('move', 'Move file', 'File menu', 'src/web/file-actions.ts', 20, ['folder-input', 'folder-output', 'folder-symlink']),
  row('export-file', 'Export with annotations', 'File menu', 'src/web/file-actions.ts', 20, ['file-down', 'download', 'file-output']),
  row('active', 'Active documents', 'Folio', 'src/web/folio-page.ts', 16, ['activity', 'files', 'inbox']),
  row('archive', 'Archive', 'Folio', 'src/web/folio-page.ts', 16, ['archive', 'archive-restore', 'folder-archive'], false,
    'Shared by the Archive section and batch Archive (currently text-only). Replace batch text with this icon; retain its accessible label. Restore is a separate state.',
    ['.tab[data-view="archive"]', '#batch-move (active view / Archive action only)']),
  row('filters', 'Show filters', 'Folio', 'src/web/folio-page.ts', 16, ['funnel', 'list-filter', 'filter']),
  row('view-options', 'View options', 'Folio', 'src/web/folio-page.ts', 16, ['sliders-horizontal', 'settings-2', 'list-filter']),
  row('open-threads', 'Open threads', 'Folio', 'src/web/folio-page.ts', 16, ['message-square', 'messages-square', 'message-circle']),
  row('folio-menu', 'Folio menu', 'Folio', 'src/web/folio-page.ts', 16, ['menu', 'ellipsis', 'list']),
  row('folio-select', 'Select documents', 'Folio menu', 'src/web/folio-page.ts', 16, ['list-checks', 'square-check', 'mouse-pointer-2'], false, 'Add an icon to the left of the label.', ['#app-menu #select']),
  row('folio-open', 'Open Markdown', 'Folio menu', 'src/web/folio-page.ts', 16, ['folder-open', 'file-plus', 'file-text'], false, 'Add an icon to the left of the label.', ['#app-menu #add']),
  row('folio-import', 'Import annotations', 'Folio menu', 'src/web/folio-page.ts', 16, ['file-input', 'import', 'message-square-plus'], false, 'Add an icon to the left of the label.', ['#app-menu [data-app-action="import"]']),
  row('folio-check-updates', 'Check for updates', 'Folio menu', 'src/web/folio-page.ts', 16, ['refresh-cw', 'package-check', 'download'], false, 'Add an icon to the left of the label.', ['#app-menu #check-updates']),
  row('folio-settings', 'Settings', 'Folio menu', 'src/web/folio-page.ts', 16, ['settings', 'sliders-horizontal', 'settings-2'], false, 'Add an icon to the left of the label.', ['#app-menu [data-app-action="settings"]']),
  row('folio-restart', 'Restart service', 'Folio menu', 'src/web/folio-page.ts', 16, ['rotate-cw', 'refresh-cw', 'power'], false, 'Add an icon to the left of the label.', ['#app-menu [data-app-action="restart"]']),
  row('folio-quit', 'Quit Tether', 'Folio menu', 'src/web/folio-page.ts', 16, ['power', 'log-out', 'circle-x'], false, 'Add an icon to the left of the label.', ['#app-menu [data-app-action="quit"]']),
  contextAction('pin', 'Pin', ['pin', 'bookmark', 'map-pin']),
  contextAction('unpin', 'Unpin', ['pin-off', 'bookmark-minus', 'bookmark-x']),
  contextAction('copy-path', 'Copy file path', ['route', 'copy', 'clipboard-copy']),
  contextAction('reveal', 'Reveal in Finder', ['folder-search', 'folder-open', 'search']),
  contextAction('default', 'Open in Default App', ['external-link', 'app-window', 'square-arrow-out-up-right']),
  contextAction('export', 'Export with annotations', ['file-down', 'download', 'file-output']),
  contextAction('locate', 'Locate file', ['file-search', 'folder-search', 'search']),
  contextAction('archive', 'Archive', ['archive', 'folder-archive', 'archive-restore']),
  contextAction('restore', 'Restore to active', ['archive-restore', 'rotate-ccw', 'undo-2']),
  contextAction('remove-entry', 'Remove from Folio', ['list-minus', 'circle-minus', 'x']),
  contextAction('delete-conversation', 'Delete conversation', ['message-square-x', 'message-circle-x', 'trash-2']),
  contextAction('trash', 'Move file to Trash', ['trash-2', 'trash', 'file-x']),
  row('clear-filter', 'Clear filter', 'Folio', 'src/web/folio-page.ts', 20, ['x', 'circle-x', 'list-x']),
  row('delete-filter', 'Delete saved filter', 'Folio', 'src/web/folio-page.ts', 13, ['x', 'trash-2', 'circle-minus']),
  row('pin', 'Pin selected documents', 'Folio', 'src/web/folio-page.ts', 20, ['pin', 'map-pin', 'bookmark']),
  row('batch-export', 'Export selected documents', 'Folio', 'src/web/folio-page.ts', 20, ['download', 'files', 'folder-output']),
  row('finish-selection', 'Finish selecting', 'Folio', 'src/web/folio-page.ts', 20, ['x', 'check', 'circle-check']),
  row('folio-update', 'Update available', 'Folio', 'src/web/folio-page.ts', 16, ['package', 'package-check', 'download']),
  row('reader-update', 'Update available', 'Reader', 'src/web/app.ts', 20, ['package', 'package-check', 'download']),
  row('edit-theme', 'Edit theme', 'Appearance', 'src/web/themes.ts', 14, ['pencil-line', 'palette', 'square-pen']),
  row('diagram-zoom-out', 'Zoom out', 'Diagram', 'src/web/diagram-viewer.ts', 20, ['zoom-out', 'minus', 'circle-minus']),
  row('diagram-zoom-in', 'Zoom in', 'Diagram', 'src/web/diagram-viewer.ts', 20, ['zoom-in', 'plus', 'circle-plus']),
  row('diagram-fit', 'Fit diagram', 'Diagram', 'src/web/diagram-viewer.ts', 20, ['minimize', 'shrink', 'scan']),
  row('diagram-close', 'Close diagram', 'Diagram', 'src/web/diagram-viewer.ts', 20, ['x', 'circle-x', 'minimize-2']),
];
