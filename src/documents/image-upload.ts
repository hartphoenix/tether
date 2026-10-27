import { dlopen, FFIType, toArrayBuffer } from "bun:ffi";
import { constants, closeSync, fsyncSync, writeSync } from "node:fs";
import { open } from "node:fs/promises";
import { basename, dirname, extname } from "node:path";
import { imageType } from "./image-assets";
import { pathChanged, type DirectoryIdentity } from "./safe-files";

import { INPUT_LIMITS } from "../shared/control-input";
export type ImageUpload = { name: string; contentType: string; bytes: Uint8Array };
const extensions: Record<string, string> = { "image/png": ".png", "image/jpeg": ".jpg", "image/gif": ".gif", "image/webp": ".webp", "image/avif": ".avif", "image/svg+xml": ".svg" };
const fail = (code: string, message: string, status: number): never => { throw Object.assign(new Error(message), { code, status }); };

export function validateImageUpload(input: ImageUpload): void {
  if (input.bytes.byteLength > INPUT_LIMITS.imageUpload) fail("input_too_large", "Image exceeds 10 MiB.", 413);
  if (Buffer.byteLength(input.name) > 200 || /[/\\\x00-\x1f\x7f]/.test(input.name) || input.name === "." || input.name === "..") fail("invalid_request", "Expected an image filename without a directory.", 400);
  if (!extensions[input.contentType] || imageType(Buffer.from(input.bytes), `image${extensions[input.contentType]}`) !== input.contentType) fail("unsupported_image", "The file must contain an image matching its MIME type.", 415);
}

export async function readImageUpload(request: Request): Promise<ImageUpload> {
  if (Number(request.headers.get("content-length")) > INPUT_LIMITS.imageUpload) fail("input_too_large", "Image exceeds 10 MiB.", 413);
  const contentType = request.headers.get("content-type") ?? "";
  if (!extensions[contentType]) fail("unsupported_image", "Unsupported image MIME type.", 415);
  const reader = request.body?.getReader(), chunks: Uint8Array[] = [];
  let size = 0;
  if (reader) try {
    for (;;) {
      const next = await reader.read(); if (next.done) break;
      size += next.value.byteLength;
      if (size > INPUT_LIMITS.imageUpload) { await reader.cancel(); fail("input_too_large", "Image exceeds 10 MiB.", 413); }
      chunks.push(next.value);
    }
  } finally { reader.releaseLock(); }
  const input = { name: new URL(request.url).searchParams.get("name") ?? "", contentType, bytes: Buffer.concat(chunks) };
  validateImageUpload(input);
  return input;
}

// Anchor creation to an open directory descriptor: replacing an ancestor with a
// symlink during the upload cannot redirect the write. O_EXCL also rejects links.
let native: ReturnType<typeof loadNative> | undefined;
function loadNative() {
  if (process.platform !== "darwin" && process.platform !== "linux") throw new Error("Image uploads require macOS or Linux.");
  return dlopen(process.platform === "darwin" ? "/usr/lib/libSystem.B.dylib" : "libc.so.6", {
    // Darwin’s public openat is variadic; its syscall entry has a fixed mode argument.
    // https://github.com/apple-oss-distributions/xnu/blob/main/libsyscall/wrappers/open-base.c
    [process.platform === "darwin" ? "__openat" : "openat"]: { args: [FFIType.i32, FFIType.ptr, FFIType.i32, FFIType.i32], returns: FFIType.i32 },
    unlinkat: { args: [FFIType.i32, FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
    [process.platform === "darwin" ? "__error" : "__errno_location"]: { args: [], returns: FFIType.ptr },
  });
}

export async function writeImageUpload(documentPath: string, parent: DirectoryIdentity, input: ImageUpload, assertCurrent: () => Promise<void>): Promise<string> {
  validateImageUpload(input);
  const extension = extensions[input.contentType]!;
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
  // Clipboard files normally have no meaningful name. Preserve supplied names,
  // adding the detected extension if needed so ordinary editors recognize them.
  const supplied = input.name || `${Array.from(basename(documentPath, extname(documentPath))).slice(0, 50).join("")}-${stamp}${extension}`;
  const filename = extname(supplied) && (input.contentType !== "image/svg+xml" || extname(supplied).toLowerCase() === ".svg") ? supplied : `${supplied}${extension}`;
  const stem = basename(filename, extname(filename));
  const directory = await open(dirname(documentPath), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const info = await directory.stat();
    if (info.dev !== parent.dev || info.ino !== parent.ino) throw pathChanged();
    await assertCurrent();
    const libc = native ??= loadNative();
    for (let index = 0; index < 1000; index++) {
      const name = index ? `${stem}-${index}${extname(filename)}` : filename;
      const encoded = Buffer.from(`${name}\0`);
      const fd = Number(libc.symbols[process.platform === "darwin" ? "__openat" : "openat"]!(directory.fd, encoded, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o644));
      if (fd < 0) {
        const errno = new Int32Array(toArrayBuffer(libc.symbols[process.platform === "darwin" ? "__error" : "__errno_location"]!()!, 0, 4))[0];
        if (errno === 17) continue; // EEXIST, including dangling symlinks.
        return fail("image_write_failed", "Could not create the image beside this document.", 500);
      }
      try {
        for (let offset = 0; offset < input.bytes.byteLength;) offset += writeSync(fd, input.bytes, offset);
        fsyncSync(fd);
        await assertCurrent();
        await directory.sync();
        const source = encodeURIComponent(name).replace(/[!'()*]/g, character => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
        // A colon in the first path segment needs an explicitly relative URL,
        // including after the image reader decodes percent-encoded characters.
        return name.includes(":") ? `./${source}` : source;
      } catch (error) { libc.symbols.unlinkat(directory.fd, encoded, 0); throw error; }
      finally { closeSync(fd); }
    }
    return fail("image_name_conflict", "Too many images have this filename.", 409);
  } finally { await directory.close(); }
}
