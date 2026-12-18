import "./no-system-browser";
/** Real browser check: the Go button's «+» is drawn centered in its circle, at rest, hovered, focused and pressed, light and dark, 1x and 2x. */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { chromium, webkit, type Locator, type Page } from "playwright";
import { startDaemon } from "../src/server/server";
import { resolveConfig } from "../src/server/config";
import { controlRequest } from "../src/server/lifecycle";

// Isolate engines so Bun cannot strand WebKit's launch after Chromium exits in the same runtime.
if (!process.env.TETHER_CHECK_ENGINE) {
  for (const engine of ["chromium", "webkit"]) {
    const child = Bun.spawn([process.execPath, import.meta.path], {
      env: { ...process.env, TETHER_CHECK_ENGINE: engine }, stdout: "inherit", stderr: "inherit", timeout: 180_000, killSignal: "SIGKILL",
    });
    assert.equal(await child.exited, 0, `${engine}: Go «+» checks failed`);
  }
  process.exit(0);
}
const engine = process.env.TETHER_CHECK_ENGINE;
assert(engine === "chromium" || engine === "webkit", "Unknown Go «+» check engine");
const TOLERANCE = 0.5;
const screenshots = process.env.TETHER_GO_PLUS_SCREENSHOTS;
if (screenshots) await mkdir(screenshots, { recursive: true });

/**
 * The cross's ink centre, found as the pixels that change when only its colour is made transparent,
 * against the circle's border box. Returns both centres in CSS px.
 */
async function measure(page: Page, plus: Locator, scale: number, shot?: string) {
  const circle = (await plus.boundingBox())!;
  const pad = 4;
  const clip = { x: Math.floor(circle.x - pad), y: Math.floor(circle.y - pad), width: Math.ceil(circle.width + 2 * pad), height: Math.ceil(circle.height + 2 * pad) };
  const drawn = await page.screenshot({ clip, animations: "disabled", caret: "initial" });
  if (shot) await writeFile(shot, drawn);
  // Only the cross: the tooltip pill is the button's child too.
  const cross = plus.locator("svg");
  await cross.evaluate(element => { (element as SVGElement).style.setProperty("color", "transparent", "important"); });
  const blank = await page.screenshot({ clip, animations: "disabled", caret: "initial" });
  await cross.evaluate(element => { (element as SVGElement).style.removeProperty("color"); });
  const ink = await page.evaluate(async ([a, b]) => {
    const pixels = async (data: string) => {
      const image = new Image(); image.src = `data:image/png;base64,${data}`; await image.decode();
      const canvas = document.createElement("canvas"); canvas.width = image.width; canvas.height = image.height;
      const context = canvas.getContext("2d")!; context.drawImage(image, 0, 0);
      return { width: image.width, height: image.height, data: context.getImageData(0, 0, image.width, image.height).data };
    };
    const [x, y] = [await pixels(a!), await pixels(b!)];
    // Weight each pixel by how far the glyph moved it, so antialiased edges count in proportion.
    let total = 0, sx = 0, sy = 0, left = Infinity, right = -Infinity, top = Infinity, bottom = -Infinity;
    for (let row = 0; row < x.height; row++) for (let column = 0; column < x.width; column++) {
      const i = (row * x.width + column) * 4;
      const weight = Math.max(Math.abs(x.data[i]! - y.data[i]!), Math.abs(x.data[i + 1]! - y.data[i + 1]!), Math.abs(x.data[i + 2]! - y.data[i + 2]!)) / 255;
      if (weight < 0.02) continue;
      total += weight; sx += weight * (column + 0.5); sy += weight * (row + 0.5);
      left = Math.min(left, column); right = Math.max(right, column + 1); top = Math.min(top, row); bottom = Math.max(bottom, row + 1);
    }
    return { total, cx: sx / total, cy: sy / total, left, right, top, bottom };
  }, [drawn.toString("base64"), blank.toString("base64")]);
  assert(ink.total > 0, "the «+» draws something");
  const glyph = { x: clip.x + ink.cx / scale, y: clip.y + ink.cy / scale, width: (ink.right - ink.left) / scale, height: (ink.bottom - ink.top) / scale };
  const centre = { x: circle.x + circle.width / 2, y: circle.y + circle.height / 2 };
  return { dx: glyph.x - centre.x, dy: glyph.y - centre.y, glyph, circle };
}

const directory = await mkdtemp("/tmp/tether-go-plus-");
const path = join(directory, "document.md");
await writeFile(path, "# Go «+»\n\nA disposable document.\n");
const daemon = await startDaemon({ config: resolveConfig({ profile: `go-plus-${engine}`, runtimeDir: join(directory, "runtime"), configDir: join(directory, "config") }), keepAlive: true });
const browser = await (engine === "webkit" ? webkit : chromium).launch();
const results: string[] = [], failures: string[] = [];
try {
  const grant = await daemon.service.open(path);
  daemon.hostTurns.lease("local", "fixture-host", "go-plus-check");
  await controlRequest(daemon.config, "/control/add", { doc: path, agent: "paseo:fixture", hostId: "fixture-host", name: "Builder" }, { start: false });
  for (const scale of [1, 2]) for (const scheme of ["light", "dark"] as const) {
    const context = await browser.newContext({ viewport: { width: 1100, height: 760 }, colorScheme: scheme, deviceScaleFactor: scale });
    const page = await context.newPage();
    await page.goto((await daemon.launchView(grant.documentId)).url);
    const theme = scheme === "light" ? "tether" : "tether-dark";
    await page.evaluate(async theme => { await fetch("api/preferences", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ theme }) }); }, theme);
    await page.waitForFunction(theme => document.documentElement.dataset.wmTheme === theme, theme);
    const go = page.locator('.wm-turn-button[aria-label="Take the next turn: Builder"]');
    await go.waitFor({ state: "attached" });
    if (!await go.isVisible()) await page.locator("#note").click();
    const plus = page.getByRole("button", { name: "Add note: Builder", exact: true });
    await plus.waitFor();
    await page.waitForTimeout(500); // The drawer's opening motion.
    const shot = (state: string) => screenshots && `${join(screenshots, `${engine}-${scale}x-${scheme}-${state}.png`)}`;
    // macOS WebKit tabs past buttons unless Keyboard navigation is on, as on a fresh CI runner; Option-Tab reaches them either way.
    const tab = engine === "webkit" ? "Alt+Tab" : "Tab";
    const states: [string, () => Promise<void>, () => Promise<void>][] = [
      ["rest", async () => {}, async () => {}],
      ["hover", async () => { await plus.hover(); await page.waitForTimeout(250); }, async () => { await page.mouse.move(5, 5); await page.waitForTimeout(250); }],
      ["focus", async () => { await go.focus(); await page.keyboard.press(tab); await page.waitForTimeout(250); assert(await plus.evaluate(element => element.matches(":focus-visible")), "the «+» shows its focus ring"); }, async () => { await plus.blur(); }],
      ["pressed", async () => { await plus.hover(); await page.mouse.down(); await page.waitForTimeout(250); }, async () => { await page.mouse.move(5, 5); await page.mouse.up(); await page.keyboard.press("Escape"); await page.waitForTimeout(250); }],
    ];
    // The circle sits on the Go button's bottom-right corner, as far in from its right edge as from its bottom.
    const [g, c] = [(await go.boundingBox())!, (await plus.boundingBox())!];
    const inset = { right: g.x + g.width - (c.x + c.width / 2), bottom: g.y + g.height - (c.y + c.height / 2) };
    results.push(`${engine} ${scale}x ${scheme} corner: circle centre ${inset.right.toFixed(2)} px in from the Go button's right edge, ${inset.bottom.toFixed(2)} px up from its bottom`);
    if (Math.abs(inset.right - inset.bottom) > TOLERANCE) failures.push(`${engine} ${scale}x ${scheme} corner`);
    for (const [state, enter, leave] of states) {
      await enter();
      const { dx, dy, glyph, circle } = await measure(page, plus, scale, shot(state) || undefined);
      results.push(`${engine} ${scale}x ${scheme} ${state}: offset (${dx.toFixed(2)}, ${dy.toFixed(2)}) px; glyph ${glyph.width.toFixed(1)}×${glyph.height.toFixed(1)} in circle ${circle.width.toFixed(1)}×${circle.height.toFixed(1)}`);
      if (Math.abs(dx) > TOLERANCE || Math.abs(dy) > TOLERANCE) failures.push(`${engine} ${scale}x ${scheme} ${state}`);
      await leave();
    }
    await context.close();
  }
  if (failures.length || process.env.TETHER_GO_PLUS_SCREENSHOTS) console.log(results.join("\n"));
  assert.deepEqual(failures, [], `the «+» is more than ${TOLERANCE} px off centre`);
  console.log(`Go «+» passed in ${engine}: its circle square on the Go button's corner, the cross centred in it within ${TOLERANCE} px at rest, hovered, focused and pressed, light and dark, 1x and 2x.`);
} finally {
  await browser.close();
  await daemon.stop();
  await rm(directory, { recursive: true, force: true });
}
