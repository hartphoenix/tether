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
