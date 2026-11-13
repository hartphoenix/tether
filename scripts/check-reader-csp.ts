import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { chromium, webkit } from "playwright";
import { createDaemon } from "../src/server/server";
import { resolveConfig } from "../src/server/config";
import { createWebBundleResponder } from "../src/web/bundle";
import { builtInDesign, builtInThemes, type CustomTheme } from "../src/shared/themes";

assert(process.argv.includes("--desktop"), "Run this check with --desktop.");
// WebKit may stall after Chromium closes in the same Bun process on macOS.
if (!process.env.ENGINE) {
  for (const engine of ["chromium", "webkit"]) for (const renderer of ["pele", "mermaid"]) {
    const child = Bun.spawn([process.execPath, import.meta.path, "--desktop"], {
      env: { ...process.env, ENGINE: engine, RENDERER: renderer }, stdout: "inherit", stderr: "inherit",
    });
    const code = await child.exited;
    if (code) process.exit(code);
  }
  process.exit(0);
}
const root = await mkdtemp("/tmp/tether-reader-csp-");
const path = join(root, "document.md");
await writeFile(path, (process.env.RENDERER === 'mermaid' ? '---\ndiagrams: mermaid\n---\n' : '') + '# CSP\n\n![Image](image.png)\n\n```mermaid\nflowchart LR\n A[Start] --> B[Finish]\n```\n');
await writeFile(join(root, "image.png"), await readFile("src/web/favicon.png"));
const daemon = createDaemon({ config: resolveConfig({ runtimeDir: join(root, "runtime"), configDir: join(root, "config") }), web: await createWebBundleResponder() });
try {
  await daemon.ready;
  for (const [name, engine] of [["chromium", chromium], ["webkit", webkit]] as const) {
    if (process.env.ENGINE !== name) continue;
    const browser = await engine.launch();
    try {
      for (const theme of builtInThemes) {
        const page = await browser.newPage({ viewport: { width: 1100, height: 900 } });
        await page.addInitScript(() => {
          (window as any).cspViolations = [];
          document.addEventListener("securitypolicyviolation", event => {
            (window as any).cspViolations.push(`${event.effectiveDirective}: ${event.blockedURI}`);
          });
        });
        // Serve real font bytes at the Google origins, independent of network availability.
        let styles = 0, fonts = 0;
        await page.route("https://fonts.googleapis.com/**", async route => {
          styles++;
          await route.fulfill({ contentType: "text/css", headers: { "access-control-allow-origin": "*" }, body: '@font-face { font-family: "CSP Test"; src: url("https://fonts.gstatic.com/csp-test.woff2") format("woff2"); }' });
        });
        await page.route("https://fonts.gstatic.com/**", async route => {
          fonts++;
          await route.fulfill({ contentType: "font/woff2", headers: { "access-control-allow-origin": "*" }, body: await readFile("src/web/fonts/cabin-0.woff2") });
        });
        const response = await page.goto(daemon.mintTicket(await daemon.service.open(path)).url);
        assert(response?.headers()["content-security-policy"], "Reader shell lacks CSP");
        await page.locator(".wm-mermaid svg").waitFor();
        assert.deepEqual(await page.evaluate(() => (window as any).cspViolations), [], `${name}: initial CSP violations`);
        for (const custom of [false, true]) {
          const saveTheme: CustomTheme = { ...builtInDesign(theme.value)!, id: "custom-csp-test", name: "CSP test", fonts: {
            ...builtInDesign(theme.value)!.fonts,
            body: { family: "CSP Test", fallback: "sans-serif", url: "https://fonts.googleapis.com/css2?family=CSP+Test&display=swap" },
          } };
          const selected = custom ? saveTheme.id : theme.value;
          await page.evaluate(async ({ theme, saveTheme }) => {
            const response = await fetch("api/preferences", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ theme, ...(saveTheme ? { saveTheme } : {}) }) });
            if (!response.ok) throw new Error(await response.text());
          }, { theme: selected, saveTheme: custom ? saveTheme : null });
          await page.reload();
          await page.locator(".wm-mermaid svg").waitFor();
          await page.waitForFunction(base => document.documentElement.dataset.wmTheme === base, builtInDesign(theme.value)!.base);
          await page.waitForFunction(() => [...document.querySelectorAll<HTMLImageElement>(".milkdown-image-block img")].some(image => image.naturalWidth > 0 && image.src.includes("api/image?")));
          if (custom) {
            await page.waitForFunction(() => [...document.fonts].some(face => face.family.replaceAll('"', '') === "CSP Test" && face.status === "loaded"));
            assert(styles > 0 && fonts > 0, "Google stylesheet and font were not loaded");
          }
          await page.evaluate(() => document.fonts.ready);
          assert.deepEqual(await page.evaluate(() => (window as any).cspViolations), [], `${name} ${selected}: CSP violations`);
        }
        await page.close();
      }
      console.log(`${name}: all ${builtInThemes.length} built-in themes and Google-font variants render ${process.env.RENDERER} and images without CSP violations`);
    } finally { await browser.close(); }
  }
} finally { await daemon.stop(); await rm(root, { recursive: true, force: true }); }
