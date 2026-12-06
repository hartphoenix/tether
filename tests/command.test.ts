import { expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { pastableCommand, tetherCommand, tetherCommandPath } from "../src/server/command";

test("the CLI names tether by name only when its directory is on PATH, and in full otherwise", () => {
  const path = join(homedir(), ".local/bin/tether");
  expect(tetherCommand("daemon start", { PATH: "/usr/bin:/bin" }, path)).toBe("~/.local/bin/tether daemon start");
  // The name alone only once the command exists there.
  expect(tetherCommand("daemon start", { PATH: `/usr/bin:${join(homedir(), ".local/bin")}` }, tetherCommandPath())).toMatch(/daemon start$/);
});

test("a command for pages writes home as ~ only when the rest needs no quoting", () => {
  expect(pastableCommand("doctor", join(homedir(), ".local/bin/tether"))).toBe("~/.local/bin/tether doctor");
  expect(pastableCommand("doctor", "/opt/tether/bin/tether")).toBe("/opt/tether/bin/tether doctor");
  expect(pastableCommand("doctor", join(homedir(), "My Apps/tether"))).toBe(`'${join(homedir(), "My Apps/tether")}' doctor`);
  expect(pastableCommand("", "/opt/tether/bin/tether")).toBe("/opt/tether/bin/tether");
});

test("a packaged install names the link setup recorded, and the current launcher when that link leads elsewhere", async () => {
  const root = await mkdtemp("/tmp/tether-command-"), previous = process.env.TETHER_INSTALL_ROOT;
  try {
    const release = join(root, "releases", "abc"), bin = join(root, "bin");
    await mkdir(release, { recursive: true }); await mkdir(bin);
    await writeFile(join(release, "tether"), "#!/bin/sh\n");
    await symlink(release, join(root, "current"));
    await writeFile(join(root, "install.json"), JSON.stringify({ binDirectory: bin }));
    process.env.TETHER_INSTALL_ROOT = release;
    expect(tetherCommandPath()).toBe(join(root, "current", "tether"));
    await symlink(join(root, "current", "tether"), join(bin, "tether"));
    expect(tetherCommandPath()).toBe(join(bin, "tether"));
  } finally {
    if (previous === undefined) delete process.env.TETHER_INSTALL_ROOT; else process.env.TETHER_INSTALL_ROOT = previous;
    await rm(root, { recursive: true, force: true });
  }
});
