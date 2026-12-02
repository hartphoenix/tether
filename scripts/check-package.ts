import "./no-system-browser";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const scratch = await mkdtemp(join(tmpdir(), "tether-package-check-"));
const app = join(scratch, "app");
const archive = join(scratch, `tether-darwin-${process.arch}.tar.gz`);

try {
  for (const [script, target] of [
    ["scripts/build-release.ts", app],
    ["scripts/check-release.ts", app],
    ["scripts/check-install.ts", archive],
  ]) {
    const child = Bun.spawn([process.execPath, script, target], {
      env: { ...process.env, TMPDIR: scratch },
      stdout: "inherit",
      stderr: "inherit",
    });
    const code = await child.exited;
    if (code !== 0) throw new Error(`${script} exited with status ${code}.`);
  }
} finally {
  await rm(scratch, { recursive: true, force: true });
}
