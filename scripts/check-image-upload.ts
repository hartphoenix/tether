import { chromium, webkit } from "playwright";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createDaemon } from "../src/server/server";
import { resolveConfig } from "../src/server/config";
import { createWebBundleResponder } from "../src/web/bundle";

const root = await mkdtemp("/tmp/tether-image-upload-");
const daemon = createDaemon({ config: resolveConfig({ runtimeDir: join(root, "runtime"), configDir: join(root, "config") }), web: await createWebBundleResponder() });
const png = await readFile("src/web/favicon.png");
const check = (value: unknown, message: string) => { if (!value) throw new Error(message); };
try {
  await daemon.ready;
  for (const [name, engine] of [["chromium", chromium], ["webkit", webkit]] as const) {
    const directory = join(root, name); await mkdir(directory);
    const path = join(directory, "document.md"); await writeFile(path, "# Uploads\n\nDrop here.\n\nPaste here.\n");
    const browser = await engine.launch();
    try {
      const page = await browser.newPage();
      const errors: string[] = [];
      page.on("pageerror", error => {
        // WebKit reports requests cancelled by navigation as access-control errors.
        if (!error.message.includes("api/draft due to access control checks")) errors.push(error.message);
      });
      await page.goto(daemon.mintTicket(await daemon.service.open(path)).url);
      await page.waitForSelector(".ProseMirror[contenteditable=true]");
      const transfer = async (event: "drop" | "paste", bytes = png, includeRejected = false) => {
        await page.locator(".ProseMirror p").last().click();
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
      for (const event of ["drop", "paste"] as const) {
        await transfer(event, png, true);
        const count = event === "drop" ? 1 : 2;
        await page.waitForFunction(count => {
          const images = [...document.querySelectorAll<HTMLImageElement>(".milkdown-image-block img")];
          return images.length === count && images.every(image => image.complete && image.naturalWidth > 0);
        }, count);
        await page.waitForFunction(() => document.querySelector("#notice")?.textContent?.includes("MIME type"));
        await page.waitForFunction(() => !document.querySelector(".ProseMirror")?.textContent?.includes("Upload in progress"));
        const deadline = Date.now() + 10_000;
        while ((await readFile(path, "utf8")).split("![").length - 1 !== count) {
          if (Date.now() > deadline) throw new Error("Upload Markdown was not autosaved");
          await new Promise(resolve => setTimeout(resolve, 50));
        }
        const markdown = await readFile(path,"utf8");
        check(!markdown.includes("blob:") && !markdown.includes("data:image"), "Markdown contains an ephemeral URL");
        check(markdown.includes(count === 1 ? "./diagram%3Aoverview%20photo.png" : "./diagram%3Aoverview%20photo-1.png"), "Markdown does not use the relative filename");
        const filename = count === 1 ? "diagram:overview photo.png" : "diagram:overview photo-1.png";
        check((await readFile(join(directory,filename))).equals(png), "Uploaded bytes did not reach the document directory");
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
      let uploads = 0;
      page.on("request", request => { if (request.method() === "POST" && new URL(request.url()).pathname.endsWith("/api/image")) uploads++; });
      const bootstrap = await page.evaluate(async () => (await fetch("api/bootstrap")).json());
      bootstrap.document.bodyEditable = false;
      await page.route("**/api/bootstrap", route => route.fulfill({contentType:"application/json",body:JSON.stringify(bootstrap)}));
      await page.reload();
      await page.waitForSelector('.ProseMirror[contenteditable="false"]');
      await transfer("drop"); await transfer("paste");
      await page.waitForFunction(() => !document.querySelector(".ProseMirror")?.textContent?.includes("Upload in progress"));
      check(uploads === 0, "Read-only reader sent an upload");
      check((await readdir(directory)).length === 3, "Unexpected upload files");
      check(errors.length === 0, errors.join("\n"));
      console.log(`${name}: mixed image drop/paste, colon filenames, collision, autosave, reload, failure and read-only checks passed`);
    } finally { await browser.close(); }
  }
} finally { await daemon.stop(); await rm(root, {recursive:true,force:true}); }
