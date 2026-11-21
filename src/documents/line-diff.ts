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
 * Who made one write, as the reader of the changes sees it: `other` is anyone else, whose changes
 * show; `own` is the reader itself, whose lines it knows; `respelling` is a reader save's
 * respelling of text, which shows only where it touches a line someone else changed.
 */
export type Writer = "other" | "own" | "respelling";

/**
 * The current text's lines as the reader knows them, across a chain of writes from a version it
 * knew. `known[j]` is the text the reader knows for line j, or null when someone else wrote it.
 * `removed[j]` holds known lines someone else removed just before line j; `removed` has one
 * more entry than `known`, for the end.
 */
export type Trace = { known: Array<string | null>; removed: string[][] };

export function trace(lines: readonly string[]): Trace {
  return { known: [...lines], removed: Array.from({ length: lines.length + 1 }, () => []) };
}

/** Follows one write from `before` to `after`. */
export function follow(before: readonly string[], after: readonly string[], from: Trace, writer: Writer): Trace {
  const known: Array<string | null> = [], removed: string[][] = [[]];
  let i = 0;
  const gap = () => removed[removed.length - 1]!;
  const copy = (until: number) => { for (; i < until; i++) { gap().push(...from.removed[i]!); known.push(from.known[i]!); removed.push([]); } };
  for (const hunk of lineHunks(before, after)) {
    copy(hunk.oldStart);
    const old = from.known.slice(hunk.oldStart, hunk.oldEnd), added = after.slice(hunk.newStart, hunk.newEnd);
    // A respelling of a line someone else changed is a change like theirs.
    const by = writer === "respelling" && old.includes(null) ? "other" : writer;
    for (let k = 0; k < old.length; k++) {
      // Lines others removed earlier stay removed; what this write removes shows only when someone else removed a known line.
      gap().push(...from.removed[hunk.oldStart + k]!);
      if (by === "other" && old[k] !== null) gap().push(old[k]!);
    }
    added.forEach((line, k) => {
      known.push(by === "other" ? null : by === "respelling" && k < old.length ? old[k]! : line);
      removed.push([]);
    });
    i = hunk.oldEnd;
  }
  copy(before.length);
  gap().push(...from.removed[before.length]!);
  return { known, removed };
}

type Line = { kind: " " | "-" | "+"; text: string; old: number; new: number };

/**
 * Unified-diff blocks of what others changed, given the trace of the current text `to`: a line
 * someone else wrote is added, a known line someone else removed is removed, and every other
 * line is context, in its current text. Old line numbers count the text the reader knows.
 * `context` counts lines with text on each side of a change; blank lines between them are included.
 */
export function unifiedBlocks(to: readonly string[], lines: Trace, context: number): string[] {
  const ops: Line[] = [];
  let old = 0;
  const remove = (j: number) => { for (const text of lines.removed[j]!) ops.push({ kind: "-", text, old: old++, new: j }); };
  for (let j = 0; j < to.length; j++) {
    remove(j);
    if (lines.known[j] === null) ops.push({ kind: "+", text: to[j]!, old, new: j });
    else ops.push({ kind: " ", text: to[j]!, old: old++, new: j });
  }
  remove(to.length);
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
