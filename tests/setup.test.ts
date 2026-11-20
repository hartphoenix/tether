import { afterEach, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { resolveConfig } from "../src/server/config";
import { seedWelcome, readHostPreference, saveHostPreference } from "../src/cli/setup";

const directories: string[] = [];
afterEach(async () => { for (const path of directories.splice(0)) await rm(path, { recursive: true, force: true }); });
test("onboarding preserves edits and host preference round-trips", async () => {
  const directory = await mkdtemp("/tmp/tether-setup-"); directories.push(directory);
  const config = resolveConfig({ configDir: join(directory, "config"), runtimeDir: join(directory, "runtime") });
  const path = await seedWelcome(config);
  expect(await readFile(path, "utf8")).toContain(path);
  expect(await readFile(path, "utf8")).not.toContain("{{DOCUMENT_PATH}}");
  for (const name of ["tether-banner-dark.webp", "tether-banner-light.webp"]) {
    expect(await readFile(join(config.configDir, "documents/assets", name))).toEqual(await readFile(`docs/assets/${name}`));
  }
  const banner = join(config.configDir, "documents/assets/tether-banner-dark.webp");
  await writeFile(banner, "User artwork");
  await writeFile(path, "My edited welcome\n");
  expect(await seedWelcome(config)).toBe(path);
  expect(await readFile(path, "utf8")).toBe("My edited welcome\n");
  expect(await readFile(banner, "utf8")).toBe("User artwork");
  expect(await readHostPreference(config)).toBe("auto");
  await saveHostPreference(config, "browser");
  expect(await readHostPreference(config)).toBe("browser");
});
