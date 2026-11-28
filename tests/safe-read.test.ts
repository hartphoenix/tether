import { afterEach, expect, test } from "bun:test";
import { mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { directoryIdentity, readSafe } from "../src/documents/safe-files";

const directories: string[] = [];
afterEach(async () => { for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true }); });
async function folder() {
  const directory = await realpath(await mkdtemp(join("/tmp", "tether-safe-read-")));
  directories.push(directory);
  return directory;
}

test("a file an agent writes in place while it is read is read again, not refused", async () => {
  const path = join(await folder(), "plan.md"), size = 2_000_000;
  await writeFile(path, "x".repeat(size));
  const refused: number[] = [];
  for (let i = 0; i < 200; i++) {
    const writing = writeFile(path, `${i % 10}`.repeat(size));
    await readSafe(path).catch(error => { if ((error as { code?: string }).code === "path_changed") refused.push(i); else throw error; });
    await writing;
  }
  expect(refused).toEqual([]);
}, 60_000);

test("a path that leads somewhere else, or a folder other than the operation's, is still refused", async () => {
  const directory = await folder(), path = join(directory, "plan.md"), elsewhere = join(directory, "elsewhere.md");
  await writeFile(elsewhere, "Elsewhere\n");
  await symlink(elsewhere, path);
  await expect(readSafe(path)).rejects.toMatchObject({ code: "path_changed" });
  await rm(path);
  await writeFile(path, "Plan\n");
  const other = await folder();
  await expect(readSafe(path, await directoryIdentity(join(other, "x.md")))).rejects.toMatchObject({ code: "path_changed" });
  expect(await readSafe(path, await directoryIdentity(path))).toBe("Plan\n");
});
