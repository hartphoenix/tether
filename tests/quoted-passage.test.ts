import { expect, test } from 'bun:test';
import { JSDOM } from 'jsdom';
import { renderQuotedPassage } from '../integrations/paseo/chat/quoted-passage';
import { anchorForQuote, markdownProjection, quoteCandidates } from '../src/server/quote-anchor';
import { bodyRevision } from '../src/core/index';
import { validateControlInput } from '../src/shared/control-input';
import { mkdtemp, realpath, rm, writeFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { runCli } from '../src/cli/main';
import { resolveConfig } from '../src/server/config';
import { createDaemon } from '../src/server/server';

test('submitted quoted passages retain Markdown, soft breaks, nested lists, code indentation and task state', () => {
  const previous = globalThis.document; globalThis.document = new JSDOM().window.document;
  try {
    const node = renderQuotedPassage('First line\nSecond line\n\n**Bold** and *italic* and ~~removed~~.\n\n- one\n  - nested\n- [x] done\n\n```ts\n  const x = 1;\n\treturn x;\n```\n\n| One | Two |\n| --- | --- |\n| a | b |');
    expect(node.querySelector('p')!.textContent).toBe('First line\nSecond line');
    expect(node.querySelector('strong')!.textContent).toBe('Bold');
    expect(node.querySelector('em')!.textContent).toBe('italic');
    expect(node.querySelector('del')!.textContent).toBe('removed');
    expect(node.querySelector('ul ul li')!.textContent).toBe('nested');
    expect(node.querySelector<HTMLInputElement>('input')!.checked).toBe(true);
    expect(node.querySelector('pre code')!.textContent).toBe('  const x = 1;\n\treturn x;');
    expect(node.querySelectorAll('th')).toHaveLength(2);
  } finally { globalThis.document = previous; }
});

test('submitted quoted passages never execute raw HTML, unsafe links, or load remote images', () => {
  const previous = globalThis.document; globalThis.document = new JSDOM().window.document;
  try {
    const node = renderQuotedPassage('<script>alert(1)</script>\n\n[bad](javascript:alert%281%29) [good](https://example.com) ![diagram](https://example.com/image.png)');
    expect(node.querySelector('script, img')).toBeNull();
    expect(node.textContent).toContain('<script>alert(1)</script>');
    expect([...node.querySelectorAll('a')].every(a=>a.href.startsWith('https://'))).toBe(true);
    expect(node.querySelector('a')!.rel).toBe('noopener noreferrer');
  } finally { globalThis.document = previous; }
});

const repeatedBody = 'First two words **shared phrase** before sunrise.\n\nOther two words shared phrase after sunset.\n';

test('quote context chooses the exact rendered occurrence with prefix, suffix, or both', () => {
  const projection = markdownProjection(repeatedBody), revision = bodyRevision(repeatedBody);
  for (const context of [{ prefix: 'Other two words ' }, { suffix: ' after sunset.' }, { prefix: 'Other two words ', suffix: ' after sunset.' }]) {
    expect(anchorForQuote(repeatedBody, 'shared phrase', revision, context)).toMatchObject({ exact: 'shared phrase', projectionStart: projection.lastIndexOf('shared phrase') });
  }
  expect(anchorForQuote(repeatedBody, 'shared phrase', revision, { prefix: 'First two words ' }).projectionStart).toBe(projection.indexOf('shared phrase'));
  expect(() => anchorForQuote(repeatedBody, 'shared phrase', revision, { prefix: 'Other two words', suffix: ' after sunset.' })).toThrow(expect.objectContaining({ code: 'quote_not_found' }));
  expect(() => anchorForQuote(repeatedBody, 'shared phrase', revision, { prefix: 'First two words ', suffix: ' after sunset.' })).toThrow(expect.objectContaining({ code: 'quote_not_found' }));
  expect(() => anchorForQuote(repeatedBody, 'absent', revision)).toThrow(expect.objectContaining({ code: 'quote_not_found' }));
  expect(anchorForQuote('unique', 'unique', bodyRevision('unique')).projectionStart).toBe(0);
});

test('unmatched quote context supplies unfiltered candidates for retry', () => {
  const revision = bodyRevision(repeatedBody);
  for (const context of [{ prefix: 'wrong ' }, { suffix: ' wrong' }, { prefix: 'First two words ', suffix: ' after sunset.' }]) {
    expect(() => anchorForQuote(repeatedBody, 'shared phrase', revision, context)).toThrow(expect.objectContaining({
      code: 'quote_not_found', details: quoteCandidates(repeatedBody, 'shared phrase'),
    }));
  }
  for (const candidate of quoteCandidates(repeatedBody, 'shared phrase').candidates) {
    expect(anchorForQuote(repeatedBody, 'shared phrase', revision, candidate).exact).toBe('shared phrase');
  }
});

test('continued ambiguity supplies bounded, reusable context', () => {
  for (const context of [{}, { prefix: 'two words ' }, { prefix: '', suffix: '' }]) {
    try {
      anchorForQuote(repeatedBody, 'shared phrase', bodyRevision(repeatedBody), context);
      throw new Error('Expected ambiguity');
    } catch (error: any) {
      expect(error.code).toBe('quote_ambiguous');
      expect(error.details.candidates).toHaveLength(2);
      for (const candidate of error.details.candidates) {
        expect(Object.keys(candidate)).toEqual(['prefix', 'suffix']);
        expect(candidate.prefix.length).toBeLessThanOrEqual(120);
        expect(candidate.suffix.length).toBeLessThanOrEqual(120);
        expect(anchorForQuote(repeatedBody, 'shared phrase', bodyRevision(repeatedBody), candidate).exact).toBe('shared phrase');
      }
    }
  }
  const bounded = quoteCandidates('a shared phrase b '.repeat(100), 'shared phrase');
  expect(bounded.omitted).toBe(true);
  expect(bounded.candidates).toHaveLength(10);
});

test('continued ambiguity filters context before limiting candidates', () => {
  const body = 'skip shared phrase rejected.\n\n'.repeat(12)
    + 'keep shared phrase rejected.\n\nskip shared phrase accepted.\n\n'
    + 'keep shared phrase accepted one.\n\nkeep shared phrase accepted two.\n';
  const projection = markdownProjection(body), quote = 'shared phrase', all: Array<{ prefix: string; suffix: string }> = [];
  for (let start = projection.indexOf(quote); start >= 0; start = projection.indexOf(quote, start + 1)) all.push({ prefix: projection.slice(Math.max(0, start - 120), start), suffix: projection.slice(start + quote.length, start + quote.length + 120) });
  expect(all.length).toBeGreaterThan(10);
  for (const context of [{ prefix: 'keep ' }, { suffix: ' accepted' }, { prefix: 'keep ', suffix: ' accepted' }]) {
    const expected = all.filter(candidate => (context.prefix === undefined || candidate.prefix.endsWith(context.prefix))
      && (context.suffix === undefined || candidate.suffix.startsWith(context.suffix)));
    expect(expected.length).toBeGreaterThanOrEqual(2);
    try {
      anchorForQuote(body, 'shared phrase', bodyRevision(body), context);
      throw new Error('Expected ambiguity');
    } catch (error: any) {
      expect(error.code).toBe('quote_ambiguous');
      expect(error.details.candidates).toEqual(expected);
      expect(error.details.omitted).toBe(false);
    }
  }
});

test('quote context is validated as bounded text and retains whitespace', () => {
  for (const key of ['prefix', 'suffix']) {
    for (const value of [12, null, {}, 'x'.repeat(65537)]) expect(() => validateControlInput({ [key]: value }, '/control/note')).toThrow();
    for (const value of ['', ' ', '\n']) expect(() => validateControlInput({ [key]: value }, '/control/note')).not.toThrow();
  }
});

test('CLI notes resolve repeats in one call and keep the body bytes', async () => {
  const root = await realpath(await mkdtemp('/tmp/tether-quote-context-'));
  const path = join(root, 'review.md');
  const config = resolveConfig({ profile: 'quote-test', configDir: join(root, 'config'), runtimeDir: join(root, 'runtime') });
  const daemon = createDaemon({ config, startupGraceMs: 600000 });
  try {
    await daemon.ready;
    await writeFile(path, repeatedBody);
    const run = (args: string[]) => runCli(args, { config, env: { CODEX_THREAD_ID: 'quoter' }, readBody: async () => 'A note' });
    const note = (extra: string[] = [], quote = 'shared phrase', body = 'A note') => ['note', path, '--quote', quote, '--body', body, ...extra];
    for (const [index, context] of [['--prefix', 'Other two words '], ['--suffix', ' after sunset.']].entries()) {
      const result = await run([...note(context, 'shared phrase', `Note ${index}`), '--json']);
      expect(result.response.ok).toBe(true);
      const thread = JSON.parse((await run(['thread', path, (result.response as any).data.thread])).output!);
      expect(thread).toMatchObject({ quote: 'shared phrase' });
      expect(thread).not.toHaveProperty('orphaned');
      // The same note again is recognized, not applied twice.
      expect((await run(note(context, 'shared phrase', `Note ${index}`))).output).toStartWith(`Your earlier identical note landed as thread ${(result.response as any).data.thread}; this one wasn't applied.`);
    }
    const ambiguous = await run(note());
    expect(ambiguous.response).toMatchObject({ ok: false, error: { code: 'quote_ambiguous', details: { candidates: [{ prefix: expect.any(String), suffix: expect.any(String) }, { prefix: expect.any(String), suffix: expect.any(String) }] } } });
    expect(JSON.stringify(ambiguous.response)).not.toMatch(/outcome|retrySafe|candidateId/);
    for (const [operation, args] of [
      ['missing-quote', note([], 'missing phrase')],
      ['missing-context', note(['--prefix', 'missing context'])],
    ] as const) {
      const { response } = await run(args);
      expect(response, operation).toMatchObject({ ok: false, error: { code: 'quote_not_found' } });
    }
    expect(await readFile(path, 'utf8')).toBe(repeatedBody);
  } finally {
    await daemon.stop();
    await rm(root, { recursive: true, force: true });
  }
});
