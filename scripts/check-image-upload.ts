import { chromium, webkit } from "playwright";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { encodePng } from "../src/documents/visual-png";
import { createDaemon } from "../src/server/server";
import { resolveConfig } from "../src/server/config";
import { createWebBundleResponder } from "../src/web/bundle";

// Match the viewer check: macOS WebKit can fail after Chromium closes in the
// same Bun process. Each engine also gets independent daemon/profile state.
if (!process.env.ENGINE) {
  for (const engine of ["chromium", "webkit"]) {
    const child = Bun.spawn([process.execPath, import.meta.path], {
      env: { ...process.env, ENGINE: engine }, stdout: "inherit", stderr: "inherit",
    });
    const code = await child.exited;
    if (code) process.exit(code);
  }
  process.exit(0);
}

const root = await mkdtemp("/tmp/tether-image-upload-");
const daemon = createDaemon({ config: resolveConfig({ runtimeDir: join(root, "runtime"), configDir: join(root, "config") }), web: await createWebBundleResponder() });
const png = await readFile("src/web/favicon.png");
const check = (value: unknown, message: string) => { if (!value) throw new Error(message); };
try {
  await daemon.ready;
  for (const [name, engine] of [["chromium", chromium], ["webkit", webkit]] as const) {
    if (process.env.ENGINE !== name) continue;
    console.log(`${name}: starting image upload checks`);
    const directory = join(root, name); await mkdir(directory);
    const path = join(directory, "document.md"); await writeFile(path, "# Uploads\n\nDrop here.\n\nPaste here.\n");
    const browser = await engine.launch();
    try {
      const page = await browser.newPage();
      page.setDefaultTimeout(30_000);
      const errors: string[] = [];
      page.on("pageerror", error => {
        // WebKit reports requests cancelled by navigation as access-control errors.
        if (!/api\/(?:draft|changes) due to access control checks/.test(error.message)) errors.push(error.message);
      });
      const grant = await daemon.service.open(path);
      await page.goto((await daemon.launchView(grant.documentId)).url);
      await page.waitForSelector(".ProseMirror[contenteditable=true]");
      const transfer = async (event: "drop" | "paste", bytes = png, includeRejected = false, atEnd = false) => {
        const paragraphs = page.locator(".ProseMirror p");
        await (atEnd ? paragraphs.last() : paragraphs.filter({hasText:"Paste here."})).click();
        await page.evaluate(({ event, bytes, includeRejected }) => {
          const target = document.querySelector(".ProseMirror")!;
          const data = new DataTransfer();
          if (event === "paste") data.setData("text/html", '<img src="file:///clipboard.png">');
          data.items.add(new File([new Uint8Array(bytes)], "diagram:overview photo.png", {type:"image/png"}));
          if (includeRejected) data.items.add(new File(["not an image"], "broken.png", {type:"image/png"}));
          const box = target.getBoundingClientRect();
          target.dispatchEvent(event === "drop"
            ? new DragEvent("drop", {bubbles:true,cancelable:true,dataTransfer:data,clientX:box.x + 40,clientY:box.bottom - 10})
            : new ClipboardEvent("paste", {bubbles:true,cancelable:true,clipboardData:data}));
        }, {event, bytes:Array.from(bytes), includeRejected});
      };
      const viewer = page.locator("dialog.wm-diagram-viewer");
      const composer = viewer.locator(".wm-region-composer");
      const comment = async (body: string) => {
        await viewer.locator(".wm-diagram-controls").getByRole("button", {name:"Add note",exact:true}).click();
        await page.locator("dialog.is-selecting-region").waitFor();
        const bounds = (await viewer.locator(".wm-region-overlay").boundingBox())!;
        await page.mouse.move(bounds.x + bounds.width * .1, bounds.y + bounds.height * .1);
        await page.mouse.down();
        await page.mouse.move(bounds.x + bounds.width * .6, bounds.y + bounds.height * .6);
        await page.mouse.up();
        await composer.getByRole("textbox").fill(body);
        const saved = page.waitForResponse(response => response.url().endsWith("/api/annotations") && response.request().method() === "POST");
        await composer.getByRole("button", {name:"Add note",exact:true}).click();
        return saved;
      };
      for (const event of ["drop", "paste"] as const) {
        await transfer(event, png, true);
        const count = event === "drop" ? 1 : 2;
        await page.waitForFunction(count => {
          const images = [...document.querySelectorAll<HTMLImageElement>(".milkdown-image-block img")];
          return images.length === count && images.every(image => image.complete && image.naturalWidth > 0);
        }, count);
        // Comment on the uploaded preview before any reload or image endpoint load.
        await page.locator('.milkdown-image-block img[src^="blob:"]').click({position:{x:3,y:3}});
        const response = await comment(`Fresh ${event} region`);
        check(response.ok(), `Fresh ${event} comment failed: ${await response.text()}`);
        await viewer.getByText("Saved", {exact:true}).waitFor();
        check((await daemon.service.read(grant.documentId)).annotations.threads.length === count, "Fresh region was not persisted");
        const source = count === 1 ? "./diagram%3Aoverview%20photo.png" : "./diagram%3Aoverview%20photo-1.png";
        const filename = count === 1 ? "diagram:overview photo.png" : "diagram:overview photo-1.png";
        const visual = response.request().postDataJSON().anchor.visual;
        check(visual.source === source, "Comment targeted the wrong image");
        check(visual.sourceRevision === `sha256:${createHash("sha256").update(png).digest("hex")}`, "Comment did not retain the uploaded bytes' revision");
        // A later server load must not relabel the still-displayed upload preview.
        await writeFile(join(directory, filename), encodePng({width:32,height:32,data:new Uint8Array(32 * 32 * 4).fill(100)}));
        check(await page.evaluate(async source => (await fetch(`api/image?src=${encodeURIComponent(source)}`)).ok, source), "Replacement image did not load");
        const stale = await comment("Reject this stale preview");
        check(stale.status() === 409 && (await stale.text()).includes("The image changed since it was loaded"), "Changed upload bytes accepted a stale comment");
        check((await daemon.service.read(grant.documentId)).annotations.threads.length === count, "Stale comment was persisted");
        await writeFile(join(directory, filename), png);
        await composer.getByRole("button", {name:"Cancel",exact:true}).click();
        await viewer.getByRole("button", {name:"Close",exact:true}).click();
        await page.waitForFunction(() => document.querySelector("#notice")?.textContent?.includes("MIME type"));
        await page.waitForFunction(() => !document.querySelector(".ProseMirror")?.textContent?.includes("Upload in progress"));
        const deadline = Date.now() + 10_000;
        while ((await readFile(path, "utf8")).split("![").length - 1 !== count) {
          if (Date.now() > deadline) throw new Error("Upload Markdown was not autosaved");
          await new Promise(resolve => setTimeout(resolve, 50));
        }
        const markdown = await readFile(path,"utf8");
        check(!markdown.includes("blob:") && !markdown.includes("data:image"), "Markdown contains an ephemeral URL");
        check(markdown.includes(source), "Markdown does not use the relative filename");
        check((await readFile(join(directory,filename))).equals(png), "Uploaded bytes did not reach the document directory");
        await page.waitForLoadState("networkidle");
        await page.reload();
        await page.waitForFunction(count => {
          const images = [...document.querySelectorAll<HTMLImageElement>(".milkdown-image-block img")];
          return images.length === count && images.every(image => image.complete && image.naturalWidth > 0 && image.src.includes("api/image?"));
        }, count);
      }
      // A rejected upload leaves neither a broken image nor an upload placeholder.
      await transfer("paste", Buffer.from("not an image"));
      await page.waitForFunction(() => document.querySelector("#notice")?.textContent?.includes("MIME type"));
      await page.waitForFunction(() => !document.querySelector(".ProseMirror")?.textContent?.includes("Upload in progress"));
      check(await page.locator(".milkdown-image-block img").count() === 2, "Failed upload inserted a broken image");
      // Consecutive uploads leave an interior empty paragraph. Its projection must
      // agree with the saved <br /> both before and after the editor parses it again.
      for (const event of ["drop", "paste"] as const) {
        await transfer(event, png, false, true);
        await page.waitForFunction(count => {
          const images = [...document.querySelectorAll<HTMLImageElement>(".milkdown-image-block img")];
          return images.length === count && images.every(image => image.complete && image.naturalWidth > 0);
        }, event === "drop" ? 3 : 4);
      }
      for (const phase of ["fresh", "reloaded"] as const) {
        console.log(`${name}: checking ${phase} consecutive image comments`);
        for (let index = 2; index < 4; index++) {
          await page.locator(".milkdown-image-block img").nth(index).click({position:{x:3,y:3}});
          const response = await comment(`${phase} consecutive image ${index + 1}`);
          check(response.ok(), `Consecutive ${phase} image ${index + 1} failed: ${await response.text()}`);
          await viewer.getByText("Saved", {exact:true}).waitFor();
          const threads = (await daemon.service.read(grant.documentId)).annotations.threads;
          check(threads.length === (phase === "fresh" ? 0 : 2) + index + 1, "Consecutive region was not persisted");
          await viewer.getByRole("button", {name:"Close",exact:true}).click();
        }
        check((await readFile(path, "utf8")).includes("<br />"), "Fixture lost its interior empty paragraph");
        if (phase === "fresh") {
          const paragraphs = await page.locator(".ProseMirror p").count();
          await page.waitForLoadState("networkidle");
          await page.reload();
          await page.waitForFunction(() => {
            const images = [...document.querySelectorAll<HTMLImageElement>(".milkdown-image-block img")];
            return images.length === 4 && images.every(image => image.complete && image.naturalWidth > 0);
          });
          check(await page.locator(".ProseMirror p").count() === paragraphs, "Reload discarded an empty paragraph");
        }
      }
      let uploads = 0;
      page.on("request", request => { if (request.method() === "POST" && new URL(request.url()).pathname.endsWith("/api/image")) uploads++; });
      const bootstrap = await page.evaluate(async () => (await fetch("api/bootstrap")).json());
      bootstrap.document.bodyEditable = false;
      await page.route("**/api/bootstrap", route => route.fulfill({contentType:"application/json",body:JSON.stringify(bootstrap)}));
      await page.waitForLoadState("networkidle");
      await page.reload();
      await page.waitForSelector('.ProseMirror[contenteditable="false"]');
      await transfer("drop"); await transfer("paste");
      await page.waitForFunction(() => !document.querySelector(".ProseMirror")?.textContent?.includes("Upload in progress"));
      check(uploads === 0, "Read-only reader sent an upload");
      check((await readdir(directory)).length === 5, "Unexpected upload files");

      check(errors.length === 0, errors.join("\n"));
      console.log(`${name}: mixed image drop/paste, fresh and consecutive comments, empty-paragraph reload, stale preview rejection, colon filenames, collision, autosave, failure and read-only checks passed`);
    } catch (error) {
      console.error(`${name}: ${String(error).replace(/https?:\/\/\S+/g, "<test URL>")}`);
      throw error;
    } finally { await browser.close(); }
  }
} finally { await daemon.stop(); await rm(root, {recursive:true,force:true}); }
