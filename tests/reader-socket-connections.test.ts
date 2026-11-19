import { expect, test } from "bun:test";
import { chromium } from "playwright";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { createDaemon } from "../src/server/server";
import { resolveConfig } from "../src/server/config";

test("twelve reader event sockets leave browser connections available for Folio and reader requests", async () => {
  const directory = await mkdtemp("/tmp/tether-turn-connections-");
  const path = join(directory, "document.md");
  await writeFile(path, "# Connection test\n");
  const daemon = createDaemon({ config: resolveConfig({ profile: "test", configDir: join(directory, "config"), runtimeDir: join(directory, "runtime") }), web: () => new Response("<!doctype html><title>Connection test</title>", { headers: { "content-type": "text/html" } }) });
  const browser = await chromium.launch({ headless: true });
  try {
    await daemon.ready;
    const page = await browser.newPage();
    await page.goto((await daemon.launchView((await daemon.service.open(path)).documentId)).url);
    const result = await page.evaluate(async () => {
      const sockets: WebSocket[] = [];
      try {
        // Each reader panel holds one socket; the browser's six-connection limit for HTTP does not count them.
        await Promise.all(Array.from({ length: 12 }, () => new Promise<void>((resolve, reject) => {
          const socket = new WebSocket(new URL("api/events", location.href).href.replace(/^http/, "ws")); sockets.push(socket);
          const timer = setTimeout(() => reject(new Error("Turn snapshot timed out")), 4000);
          socket.addEventListener("message", event => { if (JSON.parse(event.data).type === "turns") { clearTimeout(timer); resolve(); } });
        })));
        const response = await fetch("api/bootstrap", { signal: AbortSignal.timeout(4000) });
        return response.status;
      } finally { sockets.forEach(socket => socket.close()); }
    });
    expect(result).toBe(200);
  } finally { await browser.close(); await daemon.stop(); await rm(directory, { recursive: true, force: true }); }
}, 15000);
