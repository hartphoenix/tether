import { expect, test } from 'bun:test';
import { JSDOM } from 'jsdom';
import { themePresets } from '../src/shared/theme-presets';

test('chat annotations follow a Paseo theme switch that does not re-render the chat', async () => {
  const dom = new JSDOM('<!doctype html><html class="unknown"><head><style id="unistyles-web"></style></head><body></body></html>', { pretendToBeVisual: true });
  const win = dom.window as unknown as Window & typeof globalThis;
  // Paseo's unistyles sheet sets each theme's variables on a root class; jsdom does not cascade them.
  const palettes: Record<string, Record<string, string>> = {
    unknown: { '--colors-surface0': '#abcdef', '--colors-foreground': '#fafafa' },
    dark: { '--colors-surface0': '#181B1A', '--colors-foreground': '#fafafa' },
    'tether-dark': { '--colors-surface0': themePresets['tether-dark'].colors.background, '--colors-foreground': themePresets['tether-dark'].colors['on-background'] },
  };
  const computed = win.getComputedStyle.bind(win);
  const keys = ['document', 'window', 'getComputedStyle', 'MutationObserver', 'ResizeObserver', 'requestAnimationFrame', 'cancelAnimationFrame', 'HTMLElement', 'Node', 'innerWidth', 'innerHeight'] as const;
  const previous = Object.fromEntries(keys.map(key => [key, (globalThis as Record<string, unknown>)[key]]));
  Object.assign(globalThis, {
    document: win.document, window: win, MutationObserver: win.MutationObserver, HTMLElement: win.HTMLElement, Node: win.Node,
    ResizeObserver: class { observe() {} disconnect() {} }, requestAnimationFrame: win.requestAnimationFrame.bind(win), cancelAnimationFrame: win.cancelAnimationFrame.bind(win),
    innerWidth: 1000, innerHeight: 800,
    getComputedStyle: (node: Element) => {
      const style = computed(node);
      const palette = palettes[win.document.documentElement.className] ?? {};
      return new Proxy(style, { get: (target, key) => key === 'getPropertyValue' ? (name: string) => palette[name] ?? target.getPropertyValue(name) : key === 'colorScheme' ? 'dark' : Reflect.get(target, key) });
    },
  });
  const { startChatUi } = await import('../integrations/paseo/chat/ui');
  const ui = startChatUi(new Map(), { update() {}, dispose() {} } as never);
  try {
    const root = win.document.documentElement;
    ui.render();
    expect(root.style.getPropertyValue('--tc-annotation')).toBe('var(--colors-accent)');
    // Set mode switches Paseo's theme with no chat render: the annotation color must still follow.
    root.className = 'tether-dark';
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(root.style.getPropertyValue('--tc-annotation')).toBe(themePresets['tether-dark'].colors.annotation);
    expect(root.dataset.tetherChatScheme).toBe('dark');
    root.className = 'dark';
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(root.style.getPropertyValue('--tc-annotation')).toBe(themePresets['paseo-dark'].colors.annotation);
  } finally {
    ui.dispose();
    Object.assign(globalThis, previous);
    dom.window.close();
  }
});
