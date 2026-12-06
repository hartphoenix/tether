import "./no-system-browser";
import { pastableCommand } from "../src/server/command";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser, type Page } from "playwright";
import { resolveConfig } from "../src/server/config";
import { controlRecentsLaunch } from "../src/server/lifecycle";
import { createDaemon, type TetherDaemon } from "../src/server/server";
import { setupNotice } from "../src/server/setup-notice";
import { readStoreUpgrade, writeStoreUpgrade, type StoreUpgrade } from "../src/storage/conversion";
import { createWebBundleResponder } from "../src/web/bundle";
import { openReader } from "../tests/reader-launch";
import { macAccountCheck } from "../tests/mac-account";

// After an update whose setup failed, the reader and the Folio show the notice, top right: it appears when the setup
// finishes, without a reload; Copy copies the prompt; × dismisses it everywhere, for good. After a clean update there
// is none. Set TETHER_SETUP_NOTICE_SCREENSHOTS to a folder to keep light and dark screenshots.
for (const key of Object.keys(process.env)) if (/^(PASEO_|CMUX_|TETHER_(?!SUPPRESS_BROWSER$))/.test(key) && key !== "TETHER_SETUP_NOTICE_SCREENSHOTS") delete process.env[key];
process.env.PLAYWRIGHT_BROWSERS_PATH ??= join(homedir(), process.platform === "darwin" ? "Library/Caches" : ".cache", "ms-playwright");
const screenshots = process.env.TETHER_SETUP_NOTICE_SCREENSHOTS;

const directory = await realpath(await mkdtemp("/tmp/tether-setup-notice-"));
let daemon: TetherDaemon | undefined, browser: Browser | undefined;
try {
  const config = resolveConfig({ profile: "setup-notice", runtimeDir: join(directory, "runtime"), configDir: join(directory, "config") });
  await mkdir(config.configDir, { recursive: true, mode: 0o700 });
  const backup = join(directory, "backup-before-conversion-config-1764714000000");
  const clean: StoreUpgrade = { state: "done", at: new Date().toISOString(), backup, report: ["Converted Tether's data from an earlier version."] };
  await writeStoreUpgrade(config, clean);
  daemon = createDaemon({ ...macAccountCheck, config, web: await createWebBundleResponder(), startupGraceMs: 600_000, opener: async () => {} });
  await daemon.ready;
  const path = join(directory, "plan.md");
  await writeFile(path, "# Plan\n\nThe first draft of the plan.\n");
  const { documentId } = await daemon.service.open(path);
  const view = await openReader(daemon, documentId);
  const api = (route: string, init: RequestInit = {}) => fetch(new URL(route, view.base), { ...init, headers: { cookie: view.cookie, origin: daemon!.origin, "content-type": "application/json", ...init.headers } });

  browser = await chromium.launch();
  const open = async (url: string) => {
    const page = await browser!.newPage({ viewport: { width: 1100, height: 640 } });
    await page.addInitScript(() => Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (text: string) => { document.documentElement.dataset.copied = text; } } }));
    await page.goto(url);
    return page;
  };
  const notice = (page: Page) => page.locator(".tether-setup-notice");
  /** The update status reaches a view on connect; give it time to arrive before judging an absence. */
  const settled = (page: Page) => page.waitForTimeout(1000);

  // A clean update: no notice.
  const reader = await open(view.base);
  await reader.locator(".ProseMirror").waitFor();
  await settled(reader);
  assert.equal(await notice(reader).count(), 0, "No notice after a clean update");

  // The setup finishes with a failure while the reader is open: the notice arrives without a reload.
  const failed: StoreUpgrade = { ...clean, failures: [
    { host: "codex", message: "Codex: codex plugin add tether@tether failed: simulated" },
    { host: "paseo", message: "Paseo: couldn't reload Tether's plugin. Host command failed; check the host's connection and plugin settings." },
  ] };
  await writeStoreUpgrade(config, failed);
  daemon.updatesChanged();
  await notice(reader).waitFor();
  const expected = setupNotice(failed, null)!;
  assert.equal(await notice(reader).locator(".tether-setup-notice-head p").textContent(), "Tether updated, but couldn't finish setting up Codex and Paseo.");
  assert.equal(await notice(reader).locator(".tether-setup-notice-safe code").textContent(), expected.backup);
  assert.equal(await notice(reader).locator(".tether-setup-notice-instruction").textContent(), "Copy this prompt and paste it to your coding agent.");
  assert.equal(await notice(reader).locator("pre").textContent(), expected.prompt);
  assert.match(expected.prompt, /codex plugin add tether@tether failed: simulated/);
  // The agent may run it where `tether` isn't on PATH, so the prompt names the command in full.
  assert(expected.prompt.includes(`, then run \`${pastableCommand("setup")}\`, then reload Tether's plugin in Paseo.`), expected.prompt);
  assert.match(expected.prompt, /docs\/guide\/agent-setup\.md and .*docs\/guide\/paseo\.md, then run/);
  await notice(reader).getByRole("button", { name: "Copy prompt" }).click();
  assert.equal(await reader.evaluate(() => document.documentElement.dataset.copied), expected.prompt);
  await notice(reader).getByRole("button", { name: "Copied" }).waitFor();

  if (screenshots) for (const theme of ["tether", "tether-dark"] as const) {
    assert((await api("api/preferences", { method: "PUT", body: JSON.stringify({ theme }) })).ok, "Theme save failed");
    await reader.waitForTimeout(500);
    await reader.screenshot({ path: join(screenshots, `reader-${theme === "tether" ? "light" : "dark"}.png`) });
  }

  // The Folio shows the same notice.
  const folio = await open((await controlRecentsLaunch(config)).url);
  await notice(folio).waitFor();
  if (screenshots) await folio.screenshot({ path: join(screenshots, "folio-dark.png") });

  // × dismisses it in every view, and it stays dismissed after a reload.
  await notice(reader).getByRole("button", { name: "Dismiss" }).click();
  await notice(reader).waitFor({ state: "detached" });
  await notice(folio).waitFor({ state: "detached" });
  assert.equal((await readStoreUpgrade(config) as { dismissed?: boolean }).dismissed, true);
  for (const page of [reader, folio]) {
    await page.reload();
    await settled(page);
    assert.equal(await notice(page).count(), 0, "Dismissed for good");
  }
  console.log("Setup notice passed: none after a clean update; appears live after a failed setup step in the reader and the Folio; copies the prompt; dismissed for good.");
} finally {
  await browser?.close();
  await daemon?.stop();
  await rm(directory, { recursive: true, force: true });
}
