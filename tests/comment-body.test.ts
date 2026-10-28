import { expect, test } from 'bun:test';
import { JSDOM } from 'jsdom';
import { renderCommentBody } from '../src/web/comment-body';
import { renderQuotedPassage } from '../integrations/paseo/chat/quoted-passage';
import { localDocumentLink } from '../src/web/local-document-link';

function withDocument(run: () => void) {
  const previous = globalThis.document;
  globalThis.document = new JSDOM().window.document;
  try { run(); } finally { globalThis.document = previous; }
}

test('comments render Markdown, soft breaks, nested lists, code indentation and task state', () => withDocument(() => {
  const node = renderCommentBody('First line\nSecond line\n\n**Bold** and *italic* and ~~removed~~.\n\n- one\n  - nested\n- [x] done\n\n```ts\n  const x = 1;\n\treturn x;\n```\n\n| One | Two |\n| --- | --- |\n| a | b |');
  expect(node.querySelector('p')!.textContent).toBe('First line\nSecond line');
  expect(node.querySelector('strong')!.textContent).toBe('Bold');
  expect(node.querySelector('em')!.textContent).toBe('italic');
  expect(node.querySelector('del')!.textContent).toBe('removed');
  expect(node.querySelector('ul ul li')!.textContent).toBe('nested');
  expect(node.querySelector<HTMLInputElement>('input')!.checked).toBe(true);
  expect(node.querySelector('pre code')!.textContent).toBe('  const x = 1;\n\treturn x;');
  expect(node.querySelectorAll('th')).toHaveLength(2);
}));

test('comments render Markdown and wiki links with the document link targets', () => withDocument(() => {
  const node = renderCommentBody('See [[../notes.md|Notes]] and [PDF](files/report.pdf), [[notes#Heading]], [web](https://example.com), [mail](mailto:hi@example.com), [section](#heading).');
  const links = [...node.querySelectorAll('a')];
  expect(links.map(a => a.textContent)).toEqual(['Notes', 'PDF', 'notes#Heading', 'web', 'mail', 'section']);
  expect(localDocumentLink(links[0]!.getAttribute('href')!)).toEqual({ target: '../notes.md|Notes', format: 'wikilink' });
  expect(localDocumentLink(links[1]!.getAttribute('href')!)).toEqual({ target: 'files/report.pdf', format: 'markdown' });
  expect(links.every(a => a.target === '_blank' && a.rel === 'noopener noreferrer')).toBe(true);
  expect(node.hasAttribute('data-comment-body')).toBe(true);
  const formattedLabel = renderCommentBody('[[notes.md|**Notes**]]');
  expect(formattedLabel.querySelector('a')!.textContent).toBe('Notes');
  expect(formattedLabel.querySelector('strong')!.textContent).toBe('Notes');
}));

test('comments never execute HTML, unsafe links, or load images', () => withDocument(() => {
  const source = '<script>alert(1)</script>\n\n[bad](javascript:alert%281%29) [data](data:text/html,bad) [file](file:///tmp/a.md) [protocol](//example.com) [spaced](< javascript:alert(1)>) [control](java&#x09;script:alert%281%29) ![diagram](https://example.com/image.png)';
  const node = renderCommentBody(source);
  expect(node.querySelector('script, img')).toBeNull();
  expect(node.querySelectorAll('a')).toHaveLength(1);
  expect(node.querySelector('a')!.getAttribute('href')).toBe('https://example.com/image.png');
  expect(node.textContent).toContain('<script>alert(1)</script>');
}));

test('link labels support safe Markdown while code and HTML stay literal', () => withDocument(() => {
  const source = '[**literal** <img src=x>](https://example.com) `[[code]]`\n\n```\n[code](https://example.com)\n```\n\n<div>[[html]]</div>';
  const node = renderCommentBody(source);
  expect(node.querySelectorAll('a')).toHaveLength(1);
  expect(node.querySelector('a')!.textContent).toBe('literal <img src=x>');
  expect(node.querySelector('img, script')).toBeNull();
  expect(node.querySelector('strong')!.textContent).toBe('literal');
  expect(node.querySelector('code')!.textContent).toBe('[[code]]');
}));

test('reference links resolve definitions without displaying their syntax', () => withDocument(() => {
  const node = renderCommentBody('[Notes][n]\n\n[n]: ../notes.md "Title"');
  expect(node.querySelector('a')!.getAttribute('href')).toBe('../notes.md');
  expect(node.querySelector('a')!.title).toBe('Title');
  expect(node.textContent).toBe('Notes');
}));

test('comments and chat quotes share the same safe Markdown rendering', () => withDocument(() => {
  const source = '## Heading\n\n- **Bold** and *italic* with `code`.\n\n> A quote.\n\n[web](https://example.com) <img src=x>';
  expect(renderCommentBody(source).innerHTML).toBe(renderQuotedPassage(source).innerHTML);
}));

test('wikilinks do not rewrite authored code, HTML, or Markdown link targets', () => withDocument(() => {
  const node = renderCommentBody('[[notes.md|Notes]] `[[code]]`\n\n```\n[[block]]\n```\n\n<div>[[html]]</div>\n\n[existing](<[[target]]>)');
  expect([...node.querySelectorAll('a')].map(a => a.getAttribute('href'))).toEqual(['/_tether/wikilink/notes.md%7CNotes', '[[target]]']);
  expect(node.querySelector('pre code')!.textContent).toBe('[[block]]');
  expect(node.textContent).toContain('<div>[[html]]</div>');
}));
