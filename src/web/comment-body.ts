import { renderSafeMarkdown } from './safe-markdown';

/** Review messages use safe Markdown and the owning reader's document links. */
export function renderCommentBody(source: string): HTMLElement {
  const body = renderSafeMarkdown(source, { documentLinks: true });
  body.dataset.commentBody = '';
  return body;
}
