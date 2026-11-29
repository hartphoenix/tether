import { renderSafeMarkdown } from './safe-markdown';

/** Review messages use safe Markdown and the owning reader's document links. */
export function renderNoteBody(source: string): HTMLElement {
  const body = renderSafeMarkdown(source, { documentLinks: true });
  body.dataset.noteBody = '';
  return body;
}
