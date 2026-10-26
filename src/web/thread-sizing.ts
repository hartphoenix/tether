import { interfaceScale, interfaceScaleFactor } from '../shared/interface-scale';
type Sizing = { uiScale?: number; commentTextSize?: number };
// Appearance sliders share the reader's zoom menu and its dismissal/focus lifecycle.
export function createAppearanceSizing(menu: HTMLElement, change: (value: Sizing) => Promise<unknown>, notice: (message: string) => void) {
  const rows: HTMLElement[] = [];
  const inputs = new Map<keyof Sizing, HTMLInputElement>();
  const editing = new Set<keyof Sizing>();
  let queue = Promise.resolve();
  for (const [key, label, min, max, step] of [['commentTextSize', 'Comment text', 12, 24, 1], ['uiScale', 'Interface scale', interfaceScale.min * 100, interfaceScale.max * 100, interfaceScale.step * 100]] as const) {
    const row = document.createElement('label');
    row.textContent = label;
    const input = document.createElement('input');
    input.type = 'range'; input.min = String(min); input.max = String(max); input.step = String(step);
    input.setAttribute('aria-label', label);
    const output = document.createElement('output');
    const show = () => { output.textContent = input.value + (key === 'uiScale' ? '%' : 'px'); };
    input.addEventListener('input', () => {
      editing.add(key);
      show();
      document.documentElement.style.setProperty(key === 'uiScale' ? '--wm-ui-scale' : '--wm-comment-text-size', key === 'uiScale' ? String(interfaceScaleFactor(Number(input.value) / 100)) : `${input.value}px`);
    });
    input.addEventListener('change', () => {
      editing.delete(key);
      const value = Number(input.value) / (key === 'uiScale' ? 100 : 1);
      queue = queue.then(() => change({ [key]: value })).then(() => {}, error => notice(`Could not save appearance: ${String(error)}`));
    });
    row.append(input, output); menu.append(row); rows.push(row); inputs.set(key, input);
  }
  return {
    update(value: Sizing) {
      for (const [key, input] of inputs) {
        if (editing.has(key)) continue;
        input.value = String(key === 'uiScale' ? Math.round((value.uiScale ?? 1) * 100) : value.commentTextSize ?? 16);
        input.nextElementSibling!.textContent = input.value + (key === 'uiScale' ? '%' : 'px');
      }
    },
    destroy() { for (const row of rows) row.remove(); },
  };
}
