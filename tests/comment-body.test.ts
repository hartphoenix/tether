import { expect, test } from 'bun:test';
import { JSDOM } from 'jsdom';
import { renderCommentBody } from '../src/web/comment-body';
import { localDocumentLink } from '../src/web/local-document-link';

function withDocument(run: () => void) {
  const previous = globalThis.document;
  globalThis.document = new JSDOM().window.document;
  try { run(); } finally { globalThis.document = previous; }
}

test('comments preserve all non-link Markdown and whitespace as literal text', () => withDocument(() => {
  const source = 'First line\nSecond line\n\n**Bold** and *italic* and ~~removed~~.\n\n- [x] done\n\n```ts\n  const x = 1;\n```\n\n| One | Two |\n| --- | --- |';
  const node = renderCommentBody(source);
  expect(node.textContent).toBe(source);
  expect(node.children).toHaveLength(0);
}));

test('comments render Markdown and wiki links with the document link targets', () => withDocument(() => {
  const node = renderCommentBody('See [[../notes.md|Notes]] and [PDF](files/report.pdf), [[notes#Heading]], [web](https://example.com), [mail](mailto:hi@example.com), [section](#heading).');
  const links = [...node.querySelectorAll('a')];
  expect(links.map(a => a.textContent)).toEqual(['Notes', 'PDF', 'notes#Heading', 'web', 'mail', 'section']);
  expect(localDocumentLink(links[0]!.getAttribute('href')!)).toEqual({ target: '../notes.md|Notes', format: 'wikilink' });
  expect(localDocumentLink(links[1]!.getAttribute('href')!)).toEqual({ target: 'files/report.pdf', format: 'markdown' });
  expect(links.every(a => a.target === '_blank' && a.rel === 'noopener noreferrer')).toBe(true);
  expect(node.hasAttribute('data-comment-body')).toBe(true);
  const literalLabel = renderCommentBody('[[notes.md|**Notes**]]');
  expect(literalLabel.querySelector('a')!.textContent).toBe('**Notes**');
  expect(literalLabel.querySelector('strong')).toBeNull();
}));

test('comments never execute HTML, unsafe links, or load images', () => withDocument(() => {
  const source = '<script>alert(1)</script>\n\n[bad](javascript:alert%281%29) [data](data:text/html,bad) [file](file:///tmp/a.md) [protocol](//example.com) [spaced](< javascript:alert(1)>) [control](java&#x09;script:alert%281%29) ![diagram](https://example.com/image.png)';
  const node = renderCommentBody(source);
  expect(node.children).toHaveLength(0);
  expect(node.textContent).toBe(source);
}));

test('link labels stay literal and code and HTML are never linkified', () => withDocument(() => {
  const source = '[**literal** <img src=x>](https://example.com) `[[code]]`\n\n```\n[code](https://example.com)\n```\n\n<div>[[html]]</div>';
  const node = renderCommentBody(source);
  expect(node.querySelectorAll('a')).toHaveLength(1);
  expect(node.querySelector('a')!.textContent).toBe('**literal** <img src=x>');
  expect(node.querySelector('img, strong, code, div')).toBeNull();
  expect(node.textContent).toContain('`[[code]]`');
}));

test('reference links use definitions while leaving the definition text literal', () => withDocument(() => {
  const node = renderCommentBody('[Notes][n]\n\n[n]: ../notes.md "Title"');
  expect(node.querySelector('a')!.getAttribute('href')).toBe('../notes.md');
  expect(node.querySelector('a')!.title).toBe('Title');
  expect(node.textContent).toBe('Notes\n\n[n]: ../notes.md "Title"');
}));
