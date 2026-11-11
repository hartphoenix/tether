/** Cookie-free desktop reader recovery against disposable daemons. */
import assert from "node:assert/strict";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { chromium, webkit } from "playwright";
import { startDaemon } from "../src/server/server";
import { resolveConfig } from "../src/server/config";
import { controlLaunch } from "../src/server/lifecycle";

assert(process.argv.includes("--desktop"), "Run with --desktop.");
if (!process.env.TETHER_CHECK_ENGINE) {
  for (const engine of ["chromium", "webkit"]) {
    const child = Bun.spawn([process.execPath, import.meta.path, "--desktop"], {
      env: { ...process.env, TETHER_CHECK_ENGINE: engine }, stdout: "inherit", stderr: "inherit", timeout: 120_000,
    });
    assert.equal(await child.exited, 0, `${engine}: reader view check failed`);
  }
  process.exit(0);
}
const engine = process.env.TETHER_CHECK_ENGINE === "webkit" ? webkit : chromium;
const directory = await realpath(await mkdtemp("/tmp/tether-reader-views-"));
const path = join(directory, "document.md");
await writeFile(path, "# Durable reader\n\nA disposable document.\n");
const config = resolveConfig({ configDir: join(directory, "config"), runtimeDir: join(directory, "runtime") });
let daemon = await startDaemon({ config, keepAlive: true });
const browser = await engine.launch();
try {
  const context = await browser.newContext();
  const page = await context.newPage();
  const view = await controlLaunch(config, path);
  assert.equal(new URL(view.url).search, "");
  await page.goto(view.url);
  await page.locator(".ProseMirror").waitFor();
  assert.deepEqual(await context.cookies(), []);
  await page.locator(".ProseMirror").evaluate(element => element.setAttribute("data-restart-check", "mounted"));
  await daemon.stop();
  daemon = await startDaemon({ config, keepAlive: true });
  assert.equal(await page.evaluate(async () => (await fetch("api/bootstrap")).status), 200);
  assert.equal(await page.locator(".ProseMirror").getAttribute("data-restart-check"), "mounted");
  await page.reload();
  await page.locator(".ProseMirror").waitFor();
  assert.match(await page.locator(".ProseMirror").innerText(), /Durable reader/);
  assert.equal(await page.locator("dialog[open]").count(), 0);
  assert.deepEqual(await context.cookies(), []);
  console.log(`${process.env.TETHER_CHECK_ENGINE}: cookie-free view survives daemon restart and reload`);
} finally {
  await browser.close(); await daemon.stop(); await rm(directory, { recursive: true, force: true });
}
