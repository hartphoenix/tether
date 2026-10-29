/** Private reader preferences; never part of the Markdown document. */
export type TableLayout = { headers: string[]; widthEm: number; widths: Record<string, number> };
export function headerKeys(headers: string[]): string[] {
  return headers.map((header, index) => header && headers.filter(value => value === header).length === 1 ? `name:${header}` : `position:${index}`);
}
function overlap(headers: string[], layout: TableLayout): number {
  const names = new Set(headers.filter(Boolean));
  return new Set(layout.headers.filter(header => names.has(header))).size;
}
export function matchTable(headers: string[], layouts: TableLayout[]): TableLayout | undefined {
  return matchTables([headers], layouts)[0];
}
/** Strongest matches claim their layout first, so an inserted table cannot steal it. */
export function matchTables(tables: string[][], layouts: TableLayout[]): (TableLayout | undefined)[] {
  const matches: (TableLayout | undefined)[] = tables.map(() => undefined);
  const used = new Set<TableLayout>();
  const candidates = tables.flatMap((headers, index) => layouts.map(layout => ({ index, layout, score: overlap(headers, layout) })))
    .filter(candidate => candidate.score > 0).sort((a, b) => b.score - a.score);
  for (const { index, layout } of candidates) {
    if (!matches[index] && !used.has(layout)) { matches[index] = layout; used.add(layout); }
  }
  return matches;
}
export function validTableLayouts(value: unknown): value is TableLayout[] {
  return Array.isArray(value) && value.length <= 200 && value.every(layout => layout &&
    typeof layout.widthEm === 'number' && Number.isFinite(layout.widthEm) && layout.widthEm > 0 && layout.widthEm <= 10000 &&
    Array.isArray(layout.headers) && layout.headers.length <= 200 && layout.headers.every((h: unknown) => typeof h === 'string' && h.length <= 2000) &&
    layout.widths && typeof layout.widths === 'object' && !Array.isArray(layout.widths) && Object.entries(layout.widths).length <= 200 &&
    Object.entries(layout.widths).every(([key, width]) => key.length <= 2010 && typeof width === 'number' && Number.isFinite(width) && width > 0 && width <= 1));
}
/** Water-fill preferences around intrinsic word widths. */
export function fitColumns(preferences: number[], minimums: number[], available: number): number[] {
  const widths = minimums.slice();
  const remaining = Math.max(0, available - widths.reduce((a, b) => a + b, 0));
  const total = preferences.reduce((a, b) => a + b, 0) || 1;
  const desires = preferences.map((p, i) => Math.max(0, available * p / total - widths[i]!));
  const desired = desires.reduce((a, b) => a + b, 0) || 1;
  return widths.map((width, i) => width + remaining * desires[i]! / desired);
}
