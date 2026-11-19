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

test('continued ambiguity supplies bounded, reusable context without removing legacy candidates', () => {
  for (const context of [{}, { prefix: 'two words ' }, { prefix: '', suffix: '' }]) {
    try {
      anchorForQuote(repeatedBody, 'shared phrase', bodyRevision(repeatedBody), context);
      throw new Error('Expected ambiguity');
    } catch (error: any) {
      expect(error.code).toBe('quote_ambiguous');
      expect(error.details.candidates).toHaveLength(2);
      for (const candidate of error.details.candidates) {
        expect(candidate.prefix).toBe(candidate.before);
        expect(candidate.suffix).toBe(candidate.after);
        expect(candidate.prefix.length).toBeLessThanOrEqual(120);
        expect(candidate.suffix.length).toBeLessThanOrEqual(120);
        const anchor = anchorForQuote(repeatedBody, 'shared phrase', bodyRevision(repeatedBody), { prefix: candidate.prefix, suffix: candidate.suffix });
        const legacy = anchorForQuote(repeatedBody, 'shared phrase', bodyRevision(repeatedBody), { candidateId: candidate.candidateId });
        expect(anchor).toEqual(legacy);
      }
    }
  }
  const bounded = quoteCandidates('a shared phrase b '.repeat(100), 'shared phrase', { maxBytes: 2048 });
  expect(bounded.omitted).toBe(true);
  expect(Buffer.byteLength(JSON.stringify(bounded))).toBeLessThanOrEqual(2048);
  expect(() => anchorForQuote(repeatedBody, 'shared phrase', bodyRevision(repeatedBody), { candidateId: 'stale' })).toThrow(expect.objectContaining({ code: 'quote_candidate_stale' }));
});

test('continued ambiguity filters context before limiting candidates', () => {
  const body = 'skip shared phrase rejected.\n\n'.repeat(12)
    + 'keep shared phrase rejected.\n\nskip shared phrase accepted.\n\n'
    + 'keep shared phrase accepted one.\n\nkeep shared phrase accepted two.\n';
  const all = quoteCandidates(body, 'shared phrase', { limit: 100, maxBytes: 65536 }).candidates;
  for (const context of [{ prefix: 'keep ' }, { suffix: ' accepted' }, { prefix: 'keep ', suffix: ' accepted' }]) {
    const expected = all.filter(candidate => (context.prefix === undefined || candidate.before.endsWith(context.prefix))
      && (context.suffix === undefined || candidate.after.startsWith(context.suffix)));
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
    for (const value of [12, null, {}, 'x'.repeat(65537)]) expect(() => validateControlInput({ [key]: value }, '/control/review/comment')).toThrow();
    for (const value of ['', ' ', '\n']) expect(() => validateControlInput({ [key]: value }, '/control/review/comment')).not.toThrow();
  }
});

test('CLI comments resolve repeats in one call and preserve replay, candidate IDs, and body bytes', async () => {
  const root = await realpath(await mkdtemp('/tmp/tether-quote-context-'));
  const path = join(root, 'review.md');
  const config = resolveConfig({ profile: 'quote-test', configDir: join(root, 'config'), runtimeDir: join(root, 'runtime') });
  const daemon = createDaemon({ config, startupGraceMs: 600000 });
  try {
    await daemon.ready;
    await writeFile(path, repeatedBody);
    const call = async (args: string[]) => {
      const result = await runCli(args, { config, readBody: async () => 'A note' });
      if (!result.response.ok) throw new Error(JSON.stringify(result.response));
      return result.response.data as any;
    };
    const comment = (operation: string, extra: string[] = [], quote = 'shared phrase') => ['comment', path, '--actor', 'hart', '--agent-id', 'hart', '--quote', quote, '--body-file', '-', '--operation-id', operation, ...extra];
    for (const [index, context] of [['--prefix', 'Other two words '], ['--suffix', ' after sunset.']].entries()) {
      const args = comment(`context-${index}`, context);
      const result = await call(args);
      const thread = await call(['thread', path, result.mutation.appliedEventId]);
      expect(thread.thread.selection).toMatchObject({ status: 'located', projectionStart: markdownProjection(repeatedBody).lastIndexOf('shared phrase') });
      expect((await call(args)).mutation.replayed).toBe(true);
    }
    const mismatch = await runCli(comment('context-0', ['--prefix', 'First two words ']), { config, readBody: async () => 'A note' });
    expect(mismatch.response).toMatchObject({ ok: false, error: { code: 'conflict' } });
    const ambiguous = await runCli(comment('ambiguous'), { config, readBody: async () => 'A note' });
    expect(ambiguous.response).toMatchObject({ ok: false, error: { code: 'quote_ambiguous', details: { outcome: 'not_applied', retrySafe: true, candidates: [{ prefix: expect.any(String), suffix: expect.any(String) }, { prefix: expect.any(String), suffix: expect.any(String) }] } } });
    for (const [operation, args] of [
      ['missing-quote', comment('missing-quote', [], 'missing phrase')],
      ['missing-context', comment('missing-context', ['--prefix', 'missing context'])],
    ] as const) {
      const { response } = await runCli(args, { config, readBody: async () => 'A note' });
      expect(response, operation).toMatchObject({ ok: false, error: {
        code: 'quote_not_found', details: { outcome: 'not_applied', retrySafe: true },
      } });
    }
    const candidates = await call(['quote-candidates', path, '--quote', 'shared phrase']);
    await call(comment('candidate', ['--candidate-id', candidates.candidates[0].candidateId, '--expected-body-revision', candidates.bodyRevision]));
    const stale = await runCli(comment('stale', ['--prefix', 'Other two words ', '--expected-body-revision', bodyRevision('old')]), { config, readBody: async () => 'A note' });
    expect(stale.response).toMatchObject({ ok: false, error: { code: 'conflict' } });
    expect(await readFile(path, 'utf8')).toBe(repeatedBody);
  } finally {
    await daemon.stop();
    await rm(root, { recursive: true, force: true });
  }
});
