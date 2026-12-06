import "./no-system-browser";
/**
 * Idle measurement (spec, phase E, "Every surface"): a reader, the Folio and the Folio's settings page with its
 * dialog open and a scale previewed, left alone in a temporary profile, make no request. Counts every HTTP
 * request, new socket and frame each page sends after the pages have settled.
 * Usage: bun scripts/measure-idle-pages.ts [--minutes 10] [--engine chromium|webkit]
 */
import { chromium, webkit, type Page } from "playwright";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createDaemon } from "../src/server/server";
import { resolveConfig } from "../src/server/config";
import { controlRecentsLaunch } from "../src/server/lifecycle";
import { createWebBundleResponder } from "../src/web/bundle";

const argument = (name: string) => process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : undefined;
const minutes = Number(argument("--minutes") ?? 10);
const engine = argument("--engine") === "webkit" ? webkit : chromium;
const root = await mkdtemp(join(tmpdir(), "tether-idle-pages-"));
const config = resolveConfig({ profile: "idle-pages", configDir: join(root, "config"), runtimeDir: join(root, "runtime") });
const daemon = createDaemon({ config, web: await createWebBundleResponder(), opener: async () => {} });
const browser = await engine.launch({ headless: true });
try {
  await daemon.ready;
  const path = join(root, "idle.md");
  await writeFile(path, "# Idle\n\nNothing changes here.\n");
  const context = await browser.newContext({ viewport: { width: 1200, height: 800 } });
  const activity: Record<string, string[]> = {};
  let measuring = false;
  const watch = (name: string, page: Page) => {
    activity[name] = [];
    const record = (what: string) => { if (measuring) activity[name]!.push(`${new Date().toISOString()} ${what}`); };
    page.on("request", request => record(`request ${request.method()} ${new URL(request.url()).pathname}`));
    page.on("websocket", socket => {
      record(`socket ${new URL(socket.url()).pathname}`);
      socket.on("framesent", frame => record(`frame sent ${String(frame.payload).slice(0, 80)}`));
    });
  };
  const reader = await context.newPage(), folio = await context.newPage(), settings = await context.newPage();
  watch("reader", reader); watch("folio", folio); watch("settings", settings);
  await reader.goto((await daemon.launchView((await daemon.service.open(path)).documentId)).url);
  await reader.locator(".ProseMirror").waitFor();
  await folio.goto((await controlRecentsLaunch(config)).url);
  await folio.locator(".file").first().waitFor();
  await settings.goto((await controlRecentsLaunch(config)).url);
  await settings.goto(new URL("settings", settings.url()).href);
  await settings.locator("#ui-scale:enabled").waitFor();
  await settings.locator("#ui-scale").evaluate(element => { (element as HTMLInputElement).value = "110"; element.dispatchEvent(new Event("input")); });
  await settings.waitForResponse(response => response.url().endsWith("/api/preferences-preview"));
  // Headless pages count as visible and focused, so nothing is paused for being hidden.
  await Bun.sleep(3_000);
  measuring = true;
  const started = new Date();
  await Bun.sleep(minutes * 60_000);
  measuring = false;
  const previewHeld = await reader.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--wm-ui-scale"));
  const result = { engine: engine.name(), started: started.toISOString(), minutes, activity, readerScaleWhilePreviewing: previewHeld };
  console.log(JSON.stringify(result, null, 2));
  const total = Object.values(activity).reduce((sum, items) => sum + items.length, 0);
  if (total) { console.error(`FAIL: ${total} requests, sockets or frames while idle`); process.exitCode = 1; }
  else console.log(`PASS ${engine.name()}: reader, Folio and settings made no request, socket or frame in ${minutes} minutes`);
} finally {
  await browser.close();
  await daemon.stop();
  await rm(root, { recursive: true, force: true });
}
