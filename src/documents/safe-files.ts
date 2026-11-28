import { constants } from "node:fs";
import { open, realpath, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { INPUT_LIMITS } from "../shared/control-input";

export type DirectoryIdentity = { dev: number; ino: number };

export async function resolveDestination(path: string): Promise<string> {
  try {
    return join(await realpath(dirname(path)), basename(path));
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== "ENOENT") throw cause;
    throw Object.assign(new Error("The destination folder doesn't exist."), {
      code: "path_not_found", status: 404, details: { outcome: "not_applied", retrySafe: true },
    });
  }
}

export async function directoryIdentity(path: string): Promise<DirectoryIdentity> {
  const info = await stat(dirname(path));
  return { dev: info.dev, ino: info.ino };
}
export function pathChanged(): Error {
  return Object.assign(new Error("The document path changed. Reopen the intended file."), { code: "path_changed", status: 409 });
}

/** How many times a read starts over when a writer changed the file under it. */
const READ_ATTEMPTS = 3;

/**
 * Pin the opened file, reject symlinks, and check that the folder did not change during this operation. `parent` is an identity observed earlier in the same operation, never kept between operations.
 * A file written in place or replaced while it was read is read again at once, a few times; a changed path or folder fails at once.
 */
export async function readSafe(path: string, parent?: DirectoryIdentity): Promise<string> {
  for (let attempt = 1; ; attempt++) {
    const value = await readPinned(path, parent);
    if (value !== undefined) return value;
    if (attempt === READ_ATTEMPTS) throw pathChanged();
  }
}

/** The file's text, or undefined when a writer changed or replaced the file during the read. */
async function readPinned(path: string, parent?: DirectoryIdentity): Promise<string | undefined> {
  if (await realpath(path) !== path) throw pathChanged();
  const directory = await directoryIdentity(path);
  if (parent && (parent.dev !== directory.dev || parent.ino !== directory.ino)) throw pathChanged();
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const before = await handle.stat();
    if (!before.isFile()) throw pathChanged();
    if (before.size > INPUT_LIMITS.markdown) throw Object.assign(new Error("Markdown exceeds the 16 MiB read limit."), { code: "file_too_large", status: 413 });
    const value = await handle.readFile("utf8");
    const after = await handle.stat();
    const current = await stat(path);
    const finalDirectory = await directoryIdentity(path);
    if (await realpath(path) !== path || directory.dev !== finalDirectory.dev || directory.ino !== finalDirectory.ino) throw pathChanged();
    if (before.dev !== current.dev || before.ino !== current.ino || before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) return undefined;
    return value;
  } finally { await handle.close(); }
}

export async function syncDirectory(path: string): Promise<void> {
  const handle = await open(path, constants.O_RDONLY);
  try { await handle.sync(); } finally { await handle.close(); }
}
