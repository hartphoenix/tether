/** A changed region: old lines [oldStart, oldEnd) became new lines [newStart, newEnd). */
export type Hunk = { oldStart: number; oldEnd: number; newStart: number; newEnd: number };

/** Myers' shortest edit script over the lines between a common prefix and suffix. */
export function lineHunks(a: readonly string[], b: readonly string[], maxEdits = 4000): Hunk[] {
  let start = 0, endA = a.length, endB = b.length;
  while (start < endA && start < endB && a[start] === b[start]) start++;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB--; }
  if (start === endA && start === endB) return [];
  const n = endA - start, m = endB - start, offset = n + m, v = new Int32Array(2 * offset + 2), trace: Int32Array[] = [];
  let found = false;
  for (let d = 0; d <= Math.min(offset, maxEdits) && !found; d++) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || k !== d && v[offset + k - 1]! < v[offset + k + 1]! ? v[offset + k + 1]! : v[offset + k - 1]! + 1, y = x - k;
      while (x < n && y < m && a[start + x] === b[start + y]) { x++; y++; }
      v[offset + k] = x;
      if (x >= n && y >= m) { found = true; break; }
    }
  }
  // Too many edits to align cheaply: the whole middle is one change.
  if (!found) return [{ oldStart: start, oldEnd: endA, newStart: start, newEnd: endB }];
  const matches: Array<[number, number]> = [];
  let x = n, y = m;
  for (let d = trace.length - 1; d > 0; d--) {
    const previous = trace[d]!, k = x - y;
    const prevK = k === -d || k !== d && previous[offset + k - 1]! < previous[offset + k + 1]! ? k + 1 : k - 1;
    const prevX = previous[offset + prevK]!, prevY = prevX - prevK;
    while (x > prevX && y > prevY) matches.push([--x, --y]);
    x = prevX; y = prevY;
  }
  while (x > 0 && y > 0) matches.push([--x, --y]);
  matches.reverse();
  const hunks: Hunk[] = [];
  let i = 0, j = 0;
  for (const [mx, my] of [...matches, [n, m] as [number, number]]) {
    if (mx > i || my > j) hunks.push({ oldStart: start + i, oldEnd: start + mx, newStart: start + j, newEnd: start + my });
    i = mx + 1; j = my + 1;
  }
  return hunks;
}

/**
 * Where each line of a later version came from, relative to a starting version, across a chain
 * of writes. `origin[j]` is the starting line that line j continues, or -1; `touched[j]` marks a
 * line someone changed. `respelled` holds starting lines a respelling merged away.
 */
export type Lineage = { origin: number[]; touched: boolean[]; respelled: Set<number> };

export function lineage(lines: number): Lineage {
  return { origin: Array.from({ length: lines }, (_, index) => index), touched: Array(lines).fill(false), respelled: new Set() };
}

/**
 * Follows one write. A respelling pairs changed lines in order and keeps them unchanged, unless
 * an earlier write touched them; any other write marks its changed lines as touched.
 */
export function carry(before: readonly string[], after: readonly string[], from: Lineage, respelling: boolean): Lineage {
  const next: Lineage = { origin: Array(after.length).fill(-1), touched: Array(after.length).fill(false), respelled: new Set(from.respelled) };
  let i = 0, j = 0;
  const copy = (until: number) => { for (; i < until; i++, j++) { next.origin[j] = from.origin[i]!; next.touched[j] = from.touched[i]!; } };
  for (const hunk of lineHunks(before, after)) {
    copy(hunk.oldStart);
    const old = hunk.oldEnd - hunk.oldStart, added = hunk.newEnd - hunk.newStart;
    if (respelling && !from.touched.slice(hunk.oldStart, hunk.oldEnd).some(Boolean)) {
      for (let k = 0; k < added; k++) next.origin[hunk.newStart + k] = k < old ? from.origin[hunk.oldStart + k]! : -1;
      for (let k = added; k < old; k++) if (from.origin[hunk.oldStart + k]! >= 0) next.respelled.add(from.origin[hunk.oldStart + k]!);
    } else next.touched.fill(true, hunk.newStart, hunk.newEnd);
    i = hunk.oldEnd; j = hunk.newEnd;
  }
  copy(before.length);
  return next;
}

type Line = { kind: " " | "-" | "+"; text: string; old: number; new: number };

/**
 * Unified-diff blocks of what changed from `from` to `to`, given the lineage of `to`'s lines:
 * a starting line with no unchanged continuation was removed or edited, and a touched line was
 * added. Untouched lines that only a respelling produced do not appear.
 */
/** `context` counts lines with text on each side of a change; blank lines between them are included. */
export function unifiedBlocks(from: readonly string[], to: readonly string[], lines: Lineage, context: number): string[] {
  const ops: Line[] = [];
  let i = 0, added: Line[] = [];
  const removeUntil = (end: number, at: number) => {
    for (; i < end; i++) if (!lines.respelled.has(i)) ops.push({ kind: "-", text: from[i]!, old: i, new: at });
    ops.push(...added); added = [];
  };
  for (let j = 0; j < to.length; j++) {
    if (lines.touched[j]) { added.push({ kind: "+", text: to[j]!, old: i, new: j }); continue; }
    const origin = lines.origin[j]!;
    if (origin < 0) continue;
    removeUntil(origin, j);
    ops.push({ kind: " ", text: to[j]!, old: origin, new: j });
    i = origin + 1;
  }
  removeUntil(from.length, to.length);
  const ranges: Array<[number, number]> = [];
  ops.forEach((op, index) => {
    if (op.kind === " ") return;
    let start = index, end = index + 1;
    for (let lines = 0; start > 0 && ops[start - 1]!.kind === " " && lines < context; start--) if (ops[start - 1]!.text.trim()) lines++;
    for (let lines = 0; end < ops.length && ops[end]!.kind === " " && lines < context; end++) if (ops[end]!.text.trim()) lines++;
    const last = ranges.at(-1);
    if (last && start <= last[1]) last[1] = end;
    else ranges.push([start, end]);
  });
  return ranges.map(([start, end]) => {
    const body = ops.slice(start, end), first = body[0]!;
    const oldCount = body.filter(line => line.kind !== "+").length, newCount = body.filter(line => line.kind !== "-").length;
    return `@@ -${first.old + 1},${oldCount} +${first.new + 1},${newCount} @@\n${body.map(line => line.kind + line.text).join("\n")}\n`;
  });
}
