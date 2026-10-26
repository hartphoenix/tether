import { expect, test } from 'bun:test';
import { JSDOM } from 'jsdom';
import { createMenu } from '../src/web/menus';

test('menu ownership follows the trigger toolbar, including portaled menus and moved controls', () => {
  const dom = new JSDOM('<body><div data-tether-toolbar></div><div role="toolbar"></div></body>');
  const doc = dom.window.document;
  const [reader, viewer] = [...doc.querySelectorAll<HTMLElement>('div')];
  const make = (toolbar: HTMLElement) => {
    const trigger = doc.createElement('button'); toolbar.append(trigger);
    const menu = doc.createElement('div'); menu.hidden = true;
    menu.innerHTML = '<button>Menu action</button>'; doc.body.append(menu);
    return { trigger, menu, ...createMenu(trigger, menu) };
  };
  const theme = make(reader!), zoom = make(reader!), file = make(viewer!);
  try {
    theme.open(); file.open();
    expect(theme.menu.hidden).toBe(false); // Other toolbars keep their own menu.
    zoom.open();
    expect(theme.menu.hidden).toBe(true);
    expect(file.menu.hidden).toBe(false);
    expect(doc.activeElement).toBe(zoom.menu.firstElementChild);
    theme.destroy(); // Disposing the old menu cannot release the new menu's ownership.
    reader!.append(file.trigger);
    file.open();
    expect(zoom.menu.hidden).toBe(true);
    expect(doc.activeElement).toBe(file.menu.firstElementChild);
    doc.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape' }));
    expect(file.menu.hidden).toBe(true);
    expect(file.trigger.getAttribute('aria-expanded')).toBe('false');
    zoom.open();
    doc.body.dispatchEvent(new dom.window.Event('pointerdown', { bubbles: true }));
    expect(zoom.menu.hidden).toBe(true);
  } finally {
    theme.destroy(); zoom.destroy(); file.destroy(); dom.window.close();
  }
});

test('pinned menu releases its own styles on replacement and destruction', () => {
  const dom = new JSDOM('<body><div data-tether-toolbar><button id="zoom"></button><button id="theme"></button></div><div id="panel" hidden style="--wm-ui-scale:.85;left:7px!important;top:9px;position:absolute;opacity:.7"><input></div><div id="other" hidden><button>Theme</button></div></body>');
  const doc = dom.window.document;
  const panel = doc.querySelector<HTMLElement>('#panel')!;
  const zoom = createMenu(doc.querySelector<HTMLButtonElement>('#zoom')!, panel, { pinWhileOpen: true });
  const theme = createMenu(doc.querySelector<HTMLButtonElement>('#theme')!, doc.querySelector<HTMLElement>('#other')!);
  const original = panel.style.cssText;
  try {
    zoom.open();
    expect(panel.style.position).toBe('fixed');
    expect(panel.style.opacity).toBe('0.7');
    zoom.open(); // Repeated opening must not replace the original style snapshot.
    theme.open();
    expect(panel.hidden).toBe(true);
    expect(panel.style.cssText).toBe(original);
    expect(doc.activeElement?.textContent).toBe('Theme');
    panel.style.setProperty('--wm-ui-scale', '1.2');
    zoom.open();
    expect(panel.style.getPropertyValue('--wm-ui-scale')).toBe('1.2');
    zoom.destroy();
    expect(panel.style.position).toBe('absolute');
    expect(panel.style.getPropertyValue('--wm-ui-scale')).toBe('1.2');
    expect(panel.style.getPropertyPriority('left')).toBe('important');
  } finally { zoom.destroy(); theme.destroy(); dom.window.close(); }
});
