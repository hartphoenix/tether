import { TableNodeView, tableBlockView } from '@milkdown/kit/component/table-block';
import { columnResizingPlugin, tableSchema } from '@milkdown/kit/preset/gfm';
import { $view, $prose } from '@milkdown/kit/utils';
import { Plugin } from '@milkdown/kit/prose/state';
import { columnResizingPluginKey } from '@milkdown/kit/prose/tables';
import type { EditorView } from '@milkdown/kit/prose/view';
import { fitColumns, headerKeys, matchTables, type TableLayout } from '../shared/table-layout';
import { createMenu } from './menus';

// Preserve Crepe's table tools while allowing the GFM resize handle to receive mousedown.
export { tableBlockView, columnResizingPlugin };
export const resizableTableView = $view(tableSchema.node, ctx => (node, view, getPos) => {
  const result = new TableNodeView(ctx, node, view, getPos);
  const update = result.update.bind(result);
  // Selection/resize-handle decorations must not replace the table DOM and its colgroup.
  result.update = next => next === result.node || update(next);
  const stop = result.stopEvent.bind(result);
  result.stopEvent = event => {
    if ((event.type === 'mousedown' || event.type === 'pointerdown') && (event as MouseEvent).button !== 0) return true;
    const handle = columnResizingPluginKey.getState(view.state)?.activeHandle ?? -1;
    if ((event.type === 'mousedown' || event.type === 'pointerdown') && handle >= 0) {
      if (event.type === 'mousedown' && (event as MouseEvent).button === 0) {
        const table = result.dom.querySelector<HTMLTableElement>('table.children');
        const start = getPos();
        if (table && start !== undefined) {
          const scale = table.getBoundingClientRect().width / table.offsetWidth;
          const widths = [...table.rows[0]!.cells].map(cell => Math.round(cell.getBoundingClientRect().width / scale));
          const tr = view.state.tr.setMeta('addToHistory', false);
          result.node.forEach((row, rowOffset) => row.forEach((cell, offset, index) => {
            tr.setNodeMarkup(start + 2 + rowOffset + offset, undefined, { ...cell.attrs, colwidth: [widths[index]] });
          }));
          view.dispatch(tr);
        }
      }
      return false;
    }
    return stop(event);
  };
  return result;
});

/** DOM widths are private reader layout; only the GFM resize plugin touches colwidth attrs. */
export function tableLayoutsPlugin(read: () => TableLayout[], write: (layouts: TableLayout[]) => void) {
  return $prose(() => new Plugin({ view(view) {
    let frame = 0, disposed = false;
    let closeMenu: (() => void) | undefined;
    const tables = () => [...view.dom.querySelectorAll<HTMLTableElement>('.milkdown-table-block table.children')];
    const headers = (table: HTMLTableElement) => [...(table.rows[0]?.cells ?? [])].map(cell => cell.textContent?.trim() ?? '');
    const schedule = () => { if (!frame && !disposed) frame = requestAnimationFrame(layout); };
    function layout() {
      frame = 0;
      if (columnResizingPluginKey.getState(view.state)?.dragging) return;
      const scene = view.dom.closest<HTMLElement>('.wm-canvas-scene');
      if (!scene) return;
      observer.observe(scene);
      const scale = scene.getBoundingClientRect().width / scene.offsetWidth;
      const available = scene.clientWidth - 32 / scale;
      const current = tables(), matched = matchTables(current.map(headers), read());
      const retained = matched.filter((layout): layout is TableLayout => !!layout);
      for (const [index, table] of current.entries()) {
        const names = headers(table), saved = matched[index];
        const block = table.closest<HTMLElement>('.milkdown-table-block')!;
        block.style.width = `${available}px`;
        // Center against the viewport, including tables nested in a list or quote.
        block.style.marginLeft = '0px';
        const left = block.getBoundingClientRect().left;
        block.style.marginLeft = `${(scene.getBoundingClientRect().left + 16 - left) / scale}px`;
        let group = table.querySelector('colgroup');
        if (!group) { group = document.createElement('colgroup'); table.prepend(group); }
        group.replaceChildren(...names.map(() => document.createElement('col')));
        table.style.width = 'max-content'; table.style.minWidth = '0'; table.style.tableLayout = 'auto';
        table.style.maxWidth = `${available}px`;
        // Min-content measurement uses the browser's actual fonts, inline code and cell padding.
        table.style.width = 'min-content';
        const minimums = [...table.rows[0]!.cells].map(cell => cell.getBoundingClientRect().width / scale);
        table.style.width = 'max-content';
        const natural = [...table.rows[0]!.cells].map(cell => cell.getBoundingClientRect().width / scale);
        const total = Math.min(available, natural.reduce((a, b) => a + b, 0));
        const prefs = saved ? headerKeys(names).map((key, i) => saved.widths[key] ?? natural[i]! / Math.max(total, 1)) : natural;
        const widths = fitColumns(prefs, minimums, saved ? available : total);
        // Pathological unbreakable content wider than the whole view scrolls inside the wrapper.
        table.style.width = `${Math.min(available, widths.reduce((a, b) => a + b, 0))}px`;
        table.style.tableLayout = 'fixed';
        [...group.children].forEach((col, i) => (col as HTMLElement).style.width = `${widths[i]}px`);
      }
      if (retained.length !== read().length) write(retained);
    }
    function capture(handle: number) {
      const cell = view.nodeDOM(handle) as HTMLElement | null;
      const table = cell?.closest<HTMLTableElement>('table.children');
      if (!table) return;
      const names = headers(table), layouts = [...read()];
      const $cell = view.state.doc.resolve(handle);
      const row = $cell.node(-1).firstChild!;
      const widths: number[] = [];
      row.forEach(cell => widths.push(cell.attrs.colwidth?.[0] ?? 25));
      const total = widths.reduce((a, b) => a + b, 0);
      const current = tables();
      const old = matchTables(current.map(headers), layouts)[current.indexOf(table)];
      if (old) layouts.splice(layouts.indexOf(old), 1);
      layouts.push({ headers: names, widths: Object.fromEntries(headerKeys(names).map((key, i) => [key, widths[i]! / total])) });
      write(layouts); schedule();
    }
    const context = (event: MouseEvent) => {
      const cell = tables().flatMap(table => [...table.querySelectorAll<HTMLElement>('th, td')]).find(cell => {
        const r = cell.getBoundingClientRect();
        return event.clientX >= r.left - 2 && event.clientX <= r.right + 2 && event.clientY >= r.top - 2 && event.clientY <= r.bottom + 2;
      });
      const table = cell?.closest<HTMLTableElement>('table.children');
      if (!cell || !table) return;
      const rect = cell.getBoundingClientRect();
      // A cell padding click belongs to the editor/change menu, not the border.
      if (Math.min(Math.abs(event.clientX - rect.left), Math.abs(event.clientX - rect.right), Math.abs(event.clientY - rect.top), Math.abs(event.clientY - rect.bottom)) > 2) return;
      event.preventDefault(); event.stopPropagation(); closeMenu?.();
      const menu = document.createElement('div'); menu.className = 'tether-menu tether-menu--list'; menu.role = 'menu'; menu.hidden = true;
      Object.assign(menu.style, { position: 'fixed', zIndex: '1000', left: `${Math.min(event.clientX, innerWidth - 150)}px`, top: `${Math.min(event.clientY, innerHeight - 50)}px` });
      const button = document.createElement('button'); button.type = 'button'; button.role = 'menuitem'; button.textContent = 'Reset layout'; menu.append(button); document.body.append(menu);
      const control = createMenu(button, menu);
      closeMenu = () => { control.destroy(); menu.remove(); };
      button.onclick = () => {
        const current = tables(), old = matchTables(current.map(headers), read())[current.indexOf(table)];
        write(read().filter(item => item !== old)); closeMenu?.(); schedule();
      };
      control.open();
    };
    const observer = new ResizeObserver(schedule); observer.observe(view.dom);
    // Fixed table widths can hide glyph-metric changes from ResizeObserver.
    // Theme variables also change for cached fonts, without a loadingdone event.
    const typography = new MutationObserver(schedule);
    typography.observe(view.dom.ownerDocument.documentElement, { attributes: true, attributeFilter: ['style', 'data-wm-theme'] });
    const fonts = view.dom.ownerDocument.fonts;
    fonts?.addEventListener?.('loadingdone', schedule);
    void fonts?.ready.then(schedule);
    view.dom.addEventListener('contextmenu', context, true);
    schedule();
    return {
      update(next: EditorView, previous) {
        const before = columnResizingPluginKey.getState(previous), after = columnResizingPluginKey.getState(next.state);
        if (before?.dragging && !after?.dragging) { cancelAnimationFrame(frame); frame = 0; capture(before.activeHandle); return; }
        if (next.state.doc !== previous.doc) schedule();
      },
      destroy() { disposed = true; cancelAnimationFrame(frame); observer.disconnect(); typography.disconnect(); fonts?.removeEventListener?.('loadingdone', schedule); closeMenu?.(); view.dom.removeEventListener('contextmenu', context, true); },
    };
  } }));
}
