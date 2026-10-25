import { describe, expect, test } from 'bun:test';
import css from '../src/web/components.css' with { type: 'text' };
import { folioHtml } from '../src/web/folio-page';
import { builtInThemes } from '../src/shared/themes';

describe('shared components', () => {
  test('all Folio themes and Settings load the same sheet and publish the palette', () => {
    for (const { value } of builtInThemes) {
      for (const settingsOnly of [false, true]) {
        const html = folioHtml({ theme: value, settingsOnly });
        expect(html).toContain(css);
        expect(html).toContain('--wm-color-annotation:');
        expect(html).toContain('data-wm-scheme=');
        expect(html.match(/Shared component contract/g)).toHaveLength(1);
      }
    }
  });
  test('registry slots retain twelve unique offsets outside the attention hue', () => {
    const offsets = [...css.matchAll(/--tether-agent-\d+:.*calc\(h \+ ([\d.]+)\)/g)].map(match => Number(match[1]));
    expect(offsets).toEqual([147.5, 245, 82.5, 180, 277.5, 115, 212.5, 131.3, 293.8, 196.3, 98.8, 261.3]);
    expect(offsets.every(hue => Math.min(hue, 360 - hue) >= 50)).toBe(true);
  });
  test('highlight opacity and palette are not privately defined by consumers', async () => {
    for (const path of ['src/web/annotations-ui.css', 'src/web/thread-layout.css', 'integrations/paseo/chat/ui.ts']) {
      const source = await Bun.file(path).text();
      expect(source).not.toMatch(/(?:42|58)%|\? 58 : 42|--tether-agent-\d+:/);
    }
    expect(css).toContain('--tether-highlight-mix: 42%');
    expect(css).toContain('--tether-highlight-mix: 58%');
  });
});

test('host stylesheet survives overlapping chat and fallback mounts', async () => {
  const { JSDOM } = await import('jsdom');
  const { mountComponentStyles } = await import('../src/web/component-styles');
  const dom = new JSDOM('<!doctype html>');
  const doc = dom.window.document;
  const releaseChat = mountComponentStyles(doc), releaseFallback = mountComponentStyles(doc);
  expect(doc.querySelectorAll('[data-tether-components]')).toHaveLength(1);
  releaseChat();
  expect(doc.querySelectorAll('[data-tether-components]')).toHaveLength(1);
  releaseFallback();
  expect(doc.querySelectorAll('[data-tether-components]')).toHaveLength(0);
  dom.window.close();
});
