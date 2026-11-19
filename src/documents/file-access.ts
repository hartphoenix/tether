import { bodyRevision, type Revision } from "../core/index";
import { chmod, open, realpath, rename, stat, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join, resolve } from "node:path";
import { directoryIdentity, readSafe, syncDirectory } from "./safe-files";
import { withPathLock } from "./path-lock";
import { RealPathMutationQueue } from "./mutation-queue";
import { INPUT_LIMITS } from "../shared/control-input";
import { writeImageUpload, type ImageUpload } from "./image-upload";
import { readReferencedImage } from "./image-assets";

export type FileLocation = Readonly<{ documentId: string; machineId: string; path: string; version: number }>;
export type FileInspection = { path: string; mtimeMs: number; createdAtMs: number | null; title?: string | null };
export type FileRead = { source: string; bodyRevision: Revision };
export type FileAsset = { bytes: Uint8Array; contentType: string; etag: string };
/** File operations on a location the caller read from the document's record. Nothing is remembered between calls. */
export interface FileAccess {
  inspect(path: string): Promise<FileInspection>;
  /** The file's metadata as one value: an equal stamp means nothing has written the file since. */
  stamp(location: FileLocation): Promise<string>;
  read(location: FileLocation): Promise<FileRead>;
  save(location: FileLocation, input: { body: string; expectedBodyRevision: string }): Promise<FileRead>;
  uploadImage(location: FileLocation, input: ImageUpload): Promise<string>;
  image(location: FileLocation, source: string): Promise<FileAsset>;
  resolveLink(location: FileLocation, target: string, format: "wikilink" | "markdown"): Promise<FileInspection>;
}
export class FileAccessError extends Error {
  constructor(readonly code: string, message: string, readonly status = 503, readonly details?: unknown) { super(message); this.name = "FileAccessError"; }
}

export function linkCandidates(fromPath: string, rawTarget: string, format: "wikilink" | "markdown"): string[] {
  const target = rawTarget.trim();
  const withoutAlias = format === "wikilink" ? target.split("|", 1)[0]! : target;
  let path: string;
  try {
    path = format === "markdown" ? decodeURIComponent(withoutAlias.split(/[?#]/, 1)[0]!) : withoutAlias.split("#", 1)[0]!;
  } catch {
    throw new FileAccessError("invalid_request", "Invalid document link.", 400);
  }
  if (!path || path.includes("\0") || /^[a-z][a-z\d+.-]*:/i.test(path)) throw new FileAccessError("invalid_request", "Expected a file link.", 400);
  const candidate = resolve(dirname(fromPath), path);
  if (format === "markdown" || [".md", ".markdown"].includes(extname(candidate).toLowerCase())) return [candidate];
  return [`${candidate}.md`, `${candidate}.markdown`, candidate];
}

/** Filesystem operations only. Each call checks the file it opens within that call; writes to one path run one at a time. */
export class LocalFileAccess implements FileAccess {
  private readonly queue = new RealPathMutationQueue();
  constructor(private readonly options: { readText?: (path: string) => Promise<string>; beforeBodyReplace?: (path: string) => void | Promise<void> } = {}) {}

  async inspect(path: string): Promise<FileInspection> {
    if (typeof path !== "string" || !path.trim() || ![".md", ".markdown"].includes(extname(path).toLowerCase())) throw new FileAccessError("invalid_document_type", "A .md or .markdown path is required.", 400);
    try {
      const canonical = await realpath(resolve(path)), info = await stat(canonical);
      if (!info.isFile()) throw new FileAccessError("not_a_file", "The Markdown path is not a regular file.", 400);
      return { path: canonical, mtimeMs: info.mtimeMs, createdAtMs: info.birthtimeMs > 0 ? info.birthtimeMs : null };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new FileAccessError("file_missing", "The Markdown file does not exist.", 404);
      throw error;
    }
  }
  async stamp(location: FileLocation): Promise<string> {
    try {
      const info = await stat(location.path);
      return [location.path, info.dev, info.ino, info.size, info.mtimeMs, info.ctimeMs].join(":");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new FileAccessError("file_missing", "The Markdown file does not exist.", 404);
      throw error;
    }
  }
  private async source(location: FileLocation): Promise<string> {
    try { return await (this.options.readText?.(location.path) ?? readSafe(location.path)); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new FileAccessError("file_missing", "The Markdown file does not exist.", 404);
      throw error;
    }
  }
  async read(location: FileLocation): Promise<FileRead> {
    return this.queue.run(location.path, async () => {
      const source = await this.source(location);
      return { source, bodyRevision: bodyRevision(source) };
    });
  }
  async save(location: FileLocation, input: { body: string; expectedBodyRevision: string }): Promise<FileRead> {
    if (typeof input.body !== "string" || Buffer.byteLength(input.body) > INPUT_LIMITS.markdown) throw new FileAccessError("input_too_large", "Markdown exceeds its byte limit.", 413);
    return this.queue.run(location.path, () => withPathLock(location.path, async () => {
      const current = await this.source(location);
      const revision = bodyRevision(current);
      if (revision !== input.expectedBodyRevision) throw new FileAccessError("stale_revision", "The document body changed before this save was applied.", 409, { outcome: "not_applied", currentBodyRevision: revision });
      const info = await stat(location.path);
      const temporary = join(dirname(location.path), `.${basename(location.path)}.tether-${process.pid}-${crypto.randomUUID()}.tmp`);
      let replaced = false;
      try {
        await writeFile(temporary, input.body, { encoding: "utf8", mode: info.mode & 0o777 });
        await chmod(temporary, info.mode & 0o777);
        const handle = await open(temporary, "r");
        try { await handle.sync(); } finally { await handle.close(); }
        await this.options.beforeBodyReplace?.(location.path);
        if (await this.source(location) !== current) throw new FileAccessError("stale_revision", "The document changed before this save was applied.", 409, { outcome: "not_applied" });
        await rename(temporary, location.path);
        replaced = true;
        await syncDirectory(dirname(location.path));
        return { source: input.body, bodyRevision: bodyRevision(input.body) };
      } catch (error) {
        await unlink(temporary).catch(() => {});
        if (replaced) throw new FileAccessError("outcome_unknown", "Save not yet confirmed; read the current file before retrying.", 503);
        throw error;
      }
    }));
  }
  async uploadImage(location: FileLocation, input: ImageUpload): Promise<string> {
    return this.queue.run(location.path, () => withPathLock(location.path, async () => {
      const parent = await directoryIdentity(location.path);
      return writeImageUpload(location.path, parent, input, async () => { await readSafe(location.path, parent); });
    }));
  }
  async image(location: FileLocation, source: string): Promise<FileAsset> {
    const body = await this.read(location);
    return readReferencedImage(location.path, body.source, source);
  }
  async resolveLink(location: FileLocation, rawTarget: string, format: "wikilink" | "markdown"): Promise<FileInspection> {
    for (const value of linkCandidates(location.path, rawTarget, format)) {
      try { return await this.inspect(value); }
      catch (error) { if (!["file_missing", "invalid_document_type"].includes((error as FileAccessError).code)) throw error; }
    }
    throw new FileAccessError("file_missing", "Document link target does not exist.", 404);
  }
}
