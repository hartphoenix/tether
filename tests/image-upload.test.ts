import { afterEach, expect, test } from "bun:test";
import { mkdtemp, mkdir, readFile, readdir, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { readImageUpload, writeImageUpload } from "../src/documents/image-upload";
import { directoryIdentity, readSafe } from "../src/documents/safe-files";
import { INPUT_LIMITS } from "../src/shared/control-input";

const roots: string[] = [];
const png = Buffer.from("89504e470d0a1a0a00000000", "hex");
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, {recursive:true,force:true}); });

test("an upload with no content length is bounded while streaming", async () => {
  let cancelled = false;
  const body = new ReadableStream({
    pull(controller) { controller.enqueue(new Uint8Array(1024 * 1024)); },
    cancel() { cancelled = true; },
  });
  await expect(readImageUpload(new Request("http://localhost/api/image", {method:"POST",headers:{"content-type":"image/png"},body}))).rejects.toMatchObject({status:413});
  expect(cancelled).toBe(true);
});

test("the upload cap also applies to connector input before filesystem access", async () => {
  await expect(writeImageUpload("/does/not/exist.md", {dev:0,ino:0}, {name:"image.png",contentType:"image/png",bytes:new Uint8Array(INPUT_LIMITS.imageUpload + 1)}, async () => {})).rejects.toMatchObject({status:413});
});

test("a parent swapped after validation cannot redirect creation; the failed upload is removed", async () => {
  const root = await realpath(await mkdtemp("/tmp/tether-image-race-")); roots.push(root);
  const docs = join(root,"docs"), outside = join(root,"outside"), moved = join(root,"moved");
  await mkdir(docs); await mkdir(outside);
  const path = join(docs,"document.md"); await writeFile(path,"Original");
  const parent = await directoryIdentity(path);
  let checks = 0;
  await expect(writeImageUpload(path, parent, {name:"image.png",contentType:"image/png",bytes:png}, async () => {
    await readSafe(path,parent);
    if (++checks === 1) { await rename(docs,moved); await symlink(outside,docs); }
  })).rejects.toBeDefined();
  expect(await readdir(outside)).toEqual([]);
  expect(await readdir(moved)).toEqual(["document.md"]);
});

test("exclusive creation has ordinary file permissions and preserves image bytes", async () => {
  const root = await realpath(await mkdtemp("/tmp/tether-image-mode-")); roots.push(root);
  const path = join(root,"document.md"); await writeFile(path,"Original");
  const parent = await directoryIdentity(path);
  const source = await writeImageUpload(path,parent,{name:"image.png",contentType:"image/png",bytes:png},async () => { await readSafe(path,parent); });
  expect(await readFile(join(root,source))).toEqual(png);
  expect((await stat(join(root,source))).mode & 0o777).toBe(0o644 & ~process.umask());
});
