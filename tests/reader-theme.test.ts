import { expect, test } from "bun:test";
import { themedReaderHtml } from "../src/server/reader-theme";
import { builtInDesign } from "../src/shared/themes";

const page = () => new Response('<!doctype html><html lang="en"><head></head><body></body></html>', { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });

test("the reader's first frame uses its light theme instead of the stylesheet's dark default", async () => {
  const themed = themedReaderHtml(page(), { theme: "tether", customThemes: [] });
  const html = await themed.text();
  const light = builtInDesign("tether")!;
  expect(html).toContain('data-wm-theme="tether"');
  expect(html).toContain(`color-scheme:light;--wm-page-background:${light.colors.background};--wm-page-color:${light.colors["on-background"]}`);
  expect(themed.headers.get("cache-control")).toBe("no-store");
});

test("custom themes paint their own colors on their base; unsafe values are left out", async () => {
  const design = { ...builtInDesign("tether-dark")!, id: "custom-mine" as const, name: "Mine", colors: { ...builtInDesign("tether-dark")!.colors, background: "#102030", "on-background": "red;}" } };
  const html = await themedReaderHtml(page(), { theme: "custom-mine", customThemes: [design] }).text();
  expect(html).toContain('data-wm-theme="tether-dark"');
  expect(html).toContain('style="color-scheme:dark;--wm-page-background:#102030"');
});

test("the daemon serves a view's shell in the theme its reader will show; other requests get the plain shell", async () => {
  const { mkdtemp, mkdir, realpath, rm, writeFile } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const { startDaemon } = await import("../src/server/server");
  const { resolveConfig } = await import("../src/server/config");
  const { macAccountCheck } = await import("./mac-account");
  const directory = await realpath(await mkdtemp("/tmp/tether-reader-theme-"));
  const config = resolveConfig({ configDir: join(directory, "config"), runtimeDir: join(directory, "runtime") });
  const client = "12345678-1234-1234-1234-123456789abc";
  await mkdir(config.configDir, { recursive: true });
  await writeFile(config.preferencesPath, JSON.stringify({ theme: "tether" }));
  await writeFile(join(config.configDir, "host-themes.json"), JSON.stringify({ [client]: { enabled: true, mode: "inherit", theme: "paseo-midnight", detected: "paseo-midnight" } }));
  await writeFile(join(directory, "doc.md"), "# Theme\n");
  const webAssets = () => page();
  const daemon = await startDaemon({ config, ...macAccountCheck, webAssets, web: Object.assign(() => page(), { assets: webAssets }) });
  try {
    const documentId = (await daemon.service.open(join(directory, "doc.md"))).documentId;
    const shell = async (url: string, cookie?: string) => (await fetch(url, cookie ? { headers: { cookie } } : {})).text();
    const browser = await shell((await daemon.launchView(documentId)).url);
    expect(browser).toContain(`data-wm-theme="tether" style="color-scheme:light;--wm-page-background:${builtInDesign("tether")!.colors.background}`);
    const paseo = await shell((await daemon.launchView(documentId, { host: "paseo", workspaceId: "workspace" })).url, `tether_paseo_theme=${client}`);
    expect(paseo).toContain(`data-wm-theme="tether-dark" style="color-scheme:dark;--wm-page-background:${builtInDesign("paseo-midnight")!.colors.background}`);
    expect(await shell(`${daemon.origin}/s/unknown-view/`)).not.toContain("data-wm-theme");
  } finally { await daemon.stop(); await rm(directory, { recursive: true, force: true }); }
});
