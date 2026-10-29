import { describe, expect, test } from 'bun:test';
import css from '../src/web/components.css' with { type: 'text' };
import { folioHtml } from '../src/web/folio-page';
import { builtInThemes } from '../src/shared/themes';

const folioSource = await Bun.file(new URL('../src/web/folio.ts', import.meta.url)).text();

describe('shared components', () => {
  test('all Folio themes and Settings load the same sheet and publish the palette', () => {
    for (const { value } of builtInThemes) {
      for (const settingsOnly of [false, true]) {
        const html = folioHtml({ theme: value, settingsOnly });
        expect(html).toContain('href="/assets/folio.css"');
        expect(folioSource).toContain('import "./components.css"');
        expect(html).toContain('--wm-color-annotation:');
        expect(html).toContain('data-wm-scheme=');
        expect(folioSource.match(/import "\.\/components\.css"/g)).toHaveLength(1);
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

test('desktop component skins have one stylesheet owner', async () => {
  // Legacy hooks may position a component or hide it, but cannot grow another skin.
  // Phone and the full-page Settings presentation deliberately remain separate.
  const hooks = /\.(?:wm-(?:theme-menu|theme-(?:row|choice|icon|label|edit)|tool-overflow-menu|zoom-menu|file-menu|context-menu|menu-(?:item|attribution)|thread-sizing-menu|agent-rename(?:-error)?|turn-caption|pending-(?:count|badge)|annotation-count|visual-(?:badge|fallback)|thread-count|notice|maker-confirm|move-dialog|changes-dialog)|menu|filter-pill|attention|settings-confirm|hub-options)(?![\w-])|#(?:status|freshness|fly-feedback|error-popup|app-menu|row-menu)(?![\w-])/;
  const skin = /^(?:background(?:-.+)?|border(?:-.+)?|box-shadow|color|font(?:-.+)?|line-height|padding(?:-.+)?|text-align|text-overflow|white-space|transition(?:-.+)?|opacity)$/;
  const badges = /\.(?:wm-(?:pending-(?:count|badge)|annotation-count|visual-(?:badge|fallback)|thread-count)|attention)(?![\w-])/;
  const sources: [string, string][] = [];
  for await (const path of new Bun.Glob('src/web/*.css').scan('.')) {
    if (path.endsWith('/components.css') || path.endsWith('/phone-reader.css')) continue;
    sources.push([path, await Bun.file(path).text()]);
  }
  sources.push(['Folio', folioHtml().split('<style>')[1]!.split('</style>')[0]!.replace(css, '')]);
  sources.push(['Settings', (await import('../src/web/settings-styles')).settingsStyles]);
  sources.push(['Paseo chat', (await import('../integrations/paseo/chat/style')).chatCss]);
  const violations: string[] = [];
  for (const [path, source] of sources) {
    for (const [, selector, body] of source.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      // A trigger may react to an open menu without owning that menu's skin.
      const targetSelector = selector!.replace(/:has\((?:[^()]|\([^()]*\))*\)/g, '');
      // Drawer/header grounds and filter skins must not acquire local overrides.
      const drawerGround = /\.wm-annotation-rail(?![\w-])(?=\s*(?:$|[,)]))|\.top\s*$/.test(targetSelector);
      const folioFilter = path.endsWith('/folio.css') && /\.(?:toolbar|filter-entry)(?![\w-])/.test(targetSelector)
        && !/\.(?:icon|tether-icon)|#filter-(?:save|clear)|select/.test(targetSelector);
      for (const declaration of body!.split(';')) {
        const property = declaration.split(':')[0]!.trim();
        if ((drawerGround && /^background(?:-.+)?$/.test(property))
          || (folioFilter && /^(?:background(?:-.+)?|border(?:-.+)?|font(?:-.+)?|box-shadow)$/.test(property))) {
          violations.push(`${path}: ${selector!.trim()} duplicates shared drawer/field ${property}`);
        }
      }
      if (!hooks.test(targetSelector) && !/\[data-tether-chat="(?:menu|badge)"\]|\.tether-collection-number/.test(targetSelector) && !/\.(?:milkdown-toolbar|top-bar-heading-(?:dropdown|option)|language-list-item|list-wrapper)(?![\w-])/.test(selector!)) continue;
      for (const declaration of body!.split(';')) {
        const property = declaration.split(':')[0]!.trim();
        if (skin.test(property) || (badges.test(selector!) && /^(?:min-)?(?:width|height)$/.test(property))) {
          violations.push(`${path}: ${selector!.trim()} owns ${property}`);
        }
      }
    }
  }
  expect(violations).toEqual([]);
  expect(await Bun.file('src/web/relaunch-notice.ts').text()).not.toContain('.style.cssText');
  expect(await Bun.file('src/web/themes.ts').text()).not.toContain('separator.style');
});
