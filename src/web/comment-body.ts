import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';
import type { RootContent, Definition } from 'mdast';
import { wikilinkRoute } from '../core/markdown-codec';
import { localDocumentLink } from './local-document-link';

const parser = unified().use(remarkParse).use(remarkGfm);

/** Untrusted comments are literal text, with only authored links rendered. */
export function renderCommentBody(source: string): HTMLElement {
  const body = document.createElement('div');
  body.className = 'wm-thread-body';
  body.dataset.commentBody = '';
  const tree = parser.parse(source);
  const definitions = new Map<string, Definition>();
  for (const node of tree.children) if (node.type === 'definition') definitions.set(node.identifier.toLowerCase(), node);
  const links: { start: number; end: number; url: string; label: string; title?: string | null }[] = [];
  const excluded: { start: number; end: number }[] = [];
  function collect(node: RootContent): void {
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (start === undefined || end === undefined) return;
    if (['code', 'inlineCode', 'html', 'image', 'imageReference', 'definition', 'link', 'linkReference'].includes(node.type)) {
      excluded.push({ start, end });
    }
    if (node.type === 'link' || node.type === 'linkReference') {
      const target = node.type === 'link' ? node : definitions.get(node.identifier.toLowerCase());
      if (target) {
        const first = node.children[0]?.position?.start.offset;
        const last = node.children.at(-1)?.position?.end.offset;
        links.push({ start, end, url: target.url, title: target.title,
          label: first === undefined || last === undefined ? '' : source.slice(first, last) });
      }
      return;
    }
    if ('children' in node) node.children.forEach(collect);
  }
  tree.children.forEach(collect);
  // Scan the authored text so Markdown-looking labels remain literal too.
  for (const match of source.matchAll(/(?<!\\)\[\[([^\]\n]+)\]\]/g)) {
    const start = match.index, end = start + match[0].length;
    if (excluded.some(range => start < range.end && end > range.start)) continue;
    const value = match[1]!;
    links.push({ start, end, url: wikilinkRoute + encodeURIComponent(value),
      label: value.includes('|') ? value.slice(value.lastIndexOf('|') + 1) : value });
  }
  let cursor = 0;
  for (const link of links.sort((a, b) => a.start - b.start)) {
    // Browsers strip ASCII controls before interpreting schemes. Reject them first.
    if (/[\u0000-\u001f\u007f]/.test(link.url) || link.url !== link.url.trim()) continue;
    if (!localDocumentLink(link.url) && !/^(https?:\/\/|mailto:|#)/i.test(link.url)) continue;
    body.append(document.createTextNode(source.slice(cursor, link.start)));
    const anchor = document.createElement('a');
    anchor.setAttribute('href', link.url);
    anchor.target = '_blank';
    anchor.rel = 'noopener noreferrer';
    if (link.title) anchor.title = link.title;
    anchor.textContent = link.label;
    body.append(anchor);
    cursor = link.end;
  }
  body.append(document.createTextNode(source.slice(cursor)));
  return body;
}
