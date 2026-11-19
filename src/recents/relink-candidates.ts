import { readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, extname, join, sep } from "node:path";

/**
 * A file a lost document might now be. `match` is how much of the document's last known body the
 * file shares (1 only for identical text); null when Tether never read the document's body.
 */
export type RelinkCandidate = { path: string; match: number | null; sameName: boolean };

export type RelinkSearch = {
  /** The record's saved path, now gone. */
  path: string;
  /** The body Tether last read from it, if any. */
  body: string | null;
  /** Paths that already belong to a Tether record: a relink to them is refused. */
  registered(path: string): boolean;
  home?: string;
};

const LIMITS = { results: 5, depth: 6, entries: 5_000, reads: 300, bytes: 2 * 1024 * 1024, totalBytes: 32 * 1024 * 1024, threshold: 0.3 };
const markdown = (name: string) => [".md", ".markdown"].includes(extname(name).toLowerCase());
const skipped = (name: string) => name.startsWith(".") || name === "node_modules";

/** Lines long enough to say something about a document; blank lines and fences say nothing. */
function lines(text: string): Set<string> {
  const result = new Set<string>();
  for (const line of text.split(/\r?\n/)) { const trimmed = line.trim(); if (trimmed.length >= 3) result.add(trimmed); }
  return result;
}

/** Dice coefficient over distinct lines; identical text is the only 1. */
function similarity(known: string, knownLines: Set<string>, text: string): number {
  if (text === known) return 1;
  const other = lines(text);
  if (!knownLines.size || !other.size) return 0;
  let shared = 0;
  for (const line of other) if (knownLines.has(line)) shared++;
  return Math.min(0.99, (2 * shared) / (knownLines.size + other.size));
}

async function isDirectory(path: string): Promise<boolean> {
  return stat(path).then(info => info.isDirectory(), () => false);
}

async function nearestDirectory(path: string): Promise<string> {
  let directory = dirname(path);
  while (!(await isDirectory(directory)) && dirname(directory) !== directory) directory = dirname(directory);
  return directory;
}

async function repositoryRoot(start: string): Promise<string | null> {
  for (let directory = start; ; directory = dirname(directory)) {
    if (await stat(join(directory, ".git")).then(() => true, () => false)) return directory;
    if (dirname(directory) === directory) return null;
  }
}

const within = (path: string, ancestor: string) => path === ancestor || path.startsWith(ancestor.endsWith(sep) ? ancestor : ancestor + sep);

/** Shared leading path segments: a file near the old location ranks above an equal match far away. */
function closeness(a: string, b: string): number {
  const left = a.split(sep), right = b.split(sep);
  let shared = 0;
  while (shared < left.length && shared < right.length && left[shared] === right[shared]) shared++;
  return shared;
}

/**
 * Markdown files near a lost document's saved path, most likely first. It searches the saved folder
 * (or its nearest surviving ancestor) and, inside the home folder, the enclosing repository or else
 * the folder above, never the home folder itself. Outside home it searches only the surviving folder.
 * All within fixed bounds. It reads files; it changes nothing.
 */
export async function relinkCandidates(search: RelinkSearch): Promise<RelinkCandidate[]> {
  const home = search.home ?? homedir(), wanted = basename(search.path).toLowerCase();
  const nearest = await nearestDirectory(search.path);
  let root = (await repositoryRoot(nearest)) ?? dirname(nearest);
  if (within(home, root) || !within(nearest, home)) root = nearest;

  const files = new Set<string>();
  let entries = 0;
  const list = async (directory: string, descend: (path: string) => void) => {
    for (const entry of await readdir(directory, { withFileTypes: true }).catch(() => [])) {
      if (++entries > LIMITS.entries) return;
      if (skipped(entry.name)) continue;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) descend(path);
      else if (entry.isFile() && markdown(entry.name) && path !== search.path && !search.registered(path)) files.add(path);
    }
  };
  // The saved folder first, so a rename in place is always found; then breadth-first from the root.
  await list(nearest, () => {});
  const queue = [{ directory: root, depth: 0 }];
  while (queue.length && entries < LIMITS.entries) {
    const { directory, depth } = queue.shift()!;
    await list(directory, path => { if (depth < LIMITS.depth) queue.push({ directory: path, depth: depth + 1 }); });
  }

  const known = search.body, knownLines = known === null ? new Set<string>() : lines(known);
  const found: Array<RelinkCandidate & { near: number }> = [];
  let reads = 0, readBytes = 0;
  for (const path of files) {
    const sameName = basename(path).toLowerCase() === wanted;
    let match: number | null = null;
    if (known !== null) {
      if (reads >= LIMITS.reads || readBytes >= LIMITS.totalBytes) { if (!sameName) continue; }
      else {
        reads++;
        const info = await stat(path).catch(() => null);
        if (!info || info.size > LIMITS.bytes) { if (!sameName) continue; }
        else {
          readBytes += info.size;
          match = similarity(known, knownLines, await readFile(path, "utf8").catch(() => ""));
        }
      }
    }
    if (!sameName && (match ?? 0) < LIMITS.threshold) continue;
    found.push({ path, match: match === null ? null : Math.floor(match * 100) / 100, sameName, near: closeness(path, search.path) });
  }
  found.sort((a, b) => (b.match ?? -1) - (a.match ?? -1) || Number(b.sameName) - Number(a.sameName) || b.near - a.near || a.path.localeCompare(b.path));
  return found.slice(0, LIMITS.results).map(({ near: _near, ...candidate }) => candidate);
}
