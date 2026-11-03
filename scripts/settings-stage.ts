import { createWebBundleResponder } from "../src/web/bundle";
/** Local-only Settings preview. All API mutations affect disposable simulation state. */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { folioHtml, folioTheme } from "../src/web/folio-page";
import { stageTheme, updateScenario } from "./settings-stage/surfaces";
import { createSimulation, simulate } from "./settings-stage/model";

export async function startSettingsStage(options: { port?: number; proxyOrigin?: string; feedbackFile?: string } = {}) {
  const folioAssets = await createWebBundleResponder();
  const feedbackFile = options.feedbackFile ?? join(import.meta.dir, "../.local/settings-stage/feedback.json");
  // A reset marker invalidates saved browser notes as well as already-open tabs.
  const feedbackGeneration = await readFile(feedbackFile + ".reset", "utf8").catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return ""; throw error; });
  const build = await Bun.build({ entrypoints: [join(import.meta.dir, "settings-stage/client.ts")], target: "browser", minify: true, define: { "process.env.NODE_ENV": JSON.stringify("production"), SETTINGS_FEEDBACK_GENERATION: JSON.stringify(feedbackGeneration) } });
  if (!build.success) throw new AggregateError(build.logs, "Settings staging build failed");
  const javascript = await build.outputs.find(output => output.path.endsWith(".js"))!.text();
  const stylesheet = await build.outputs.find(output => output.path.endsWith(".css"))!.text();
  const readerHtml = await Bun.file(join(import.meta.dir, "../src/web/index.html")).text();
  const readerBanners = readerHtml.match(/<span id="notice"[^>]*>.*?<\/span>/s)![0] + readerHtml.match(/<aside[^>]*id="conflict".*?<\/aside>/s)![0];
  const proxy = options.proxyOrigin && new URL(options.proxyOrigin);
  if (proxy && (proxy.protocol !== "http:" || !proxy.hostname.endsWith(".localhost") || proxy.origin !== options.proxyOrigin)) throw new Error("Expected a local Paseo service origin.");
  const updatePreviews = new Map<string, ReturnType<typeof updateScenario>>();
  const sessions = new Map<string, { mode: string; modes: Map<string, ReturnType<typeof fresh>> }>();
  function fresh(mode: string) { return { state: createSimulation(mode === "existing"), preferences: { ...folioTheme({ theme: "tether" }), uiScale: 1, committedUiScale: 1, defaultDocumentZoom: 100, commentTextSize: 16 }, retention: { mode: "days", days: 30 }, sequence: 1 }; }
  let feedbackWrites = Promise.resolve();
  const server = Bun.serve({ hostname: "127.0.0.1", port: options.port ?? 8416, maxRequestBodySize: 1024 * 1024, async fetch(request): Promise<Response> {
    const url = new URL(request.url);
    const allowed = [`http://127.0.0.1:${server.port}`, `http://localhost:${server.port}`, options.proxyOrigin];
    if (!allowed.includes(url.origin) || request.headers.get("host") !== url.host) return new Response("Invalid staging host", { status: 403 });
    if (!["GET", "POST"].includes(request.method)) return new Response("Method not allowed", { status: 405 });
    if (request.method === "POST" && request.headers.get("origin") !== url.origin) return new Response("Invalid staging origin", { status: 403 });
    if (url.pathname.startsWith("/assets/")) return folioAssets(request);
    const headers = new Headers({ "cache-control": "no-store", "x-content-type-options": "nosniff" });
    const json = (body: unknown, status = 200) => Response.json(body, { status, headers });
    if (url.pathname === "/health") return json({ service: "tether-settings-stage" });
    if (url.pathname === "/stage.css") { headers.set("content-type", "text/css"); return new Response(stylesheet, { headers }); }
    const updatePreview = url.pathname.match(/^\/stage\/updates\/(update|installing|failed)\/([a-f0-9-]+)\/updates(?:\/(install|dismiss))?$/);
    if (updatePreview) {
      const [, scenario, id, action] = updatePreview;
      if (request.method === "POST" && action) updatePreviews.set(id!, action === "install" ? updateScenario("installing") : { managed: true, version: "0.1.6" });
      if (!updatePreviews.has(id!)) updatePreviews.set(id!, updateScenario(scenario!));
      return json(updatePreviews.get(id!));
    }
    if (url.pathname === "/stage.js") { headers.set("content-type", "text/javascript"); return new Response(javascript, { headers }); }
    if (url.pathname === "/") return Response.redirect(url.origin + "/fresh/settings/", 302);
    try {
      if (url.pathname === "/feedback" && request.method === "POST") {
        const body = await request.json();
        if ((body.generation ?? "") !== feedbackGeneration) return json({ error: { message: "Feedback was reset. Reload this page before adding new notes." } }, 409);
        // Accept the former single-page payload from already-open staging tabs.
        const pages = body.pages ?? [body];
        if (!Array.isArray(pages)) throw new Error("Invalid feedback");
        const feedback = pages.map(page => {
          const target = new URL(page.url);
          if (target.origin !== url.origin || !/^\/(fresh|existing)\//.test(target.pathname) || !Array.isArray(page.annotations)) throw new Error("Invalid feedback");
          const key = target.pathname + target.hash;
          return [key, { ...page, output: page.output ?? `## Page Feedback: ${key}\n\n` + page.annotations.map((note: any, index: number) => `### ${index + 1}. ${note.element}\n**Location:** ${note.elementPath}\n**Feedback:** ${note.comment}`).join("\n\n") }] as const;
        });
        feedbackWrites = feedbackWrites.catch(() => {}).then(async () => {
          const saved = JSON.parse(await readFile(feedbackFile, "utf8").catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return "{}"; throw error; }));
          for (const [key, page] of feedback) saved[key] = page;
          await mkdir(join(feedbackFile, ".."), { recursive: true });
          await writeFile(feedbackFile, JSON.stringify(saved, null, 2) + "\n");
        });
        await feedbackWrites; return json({ saved: true });
      }
      let sessionId = request.headers.get("cookie")?.match(/(?:^|; )tether-settings-stage=([a-f0-9-]+)/)?.[1];
      if (!sessionId || !sessions.has(sessionId)) {
        sessionId = crypto.randomUUID(); sessions.set(sessionId, { mode: "fresh", modes: new Map() });
        headers.set("set-cookie", `tether-settings-stage=${sessionId}; HttpOnly; SameSite=Strict; Path=/`);
      }
      const browser = sessions.get(sessionId)!;
      if (url.pathname === "/auth/logout" && request.method === "POST") return json({});
      if (url.pathname === "/auth/login" && request.method === "GET") return Response.redirect(url.origin + `/${browser.mode}/setup/sign-in/`, 302);
      const match = url.pathname.match(/^\/(fresh|existing)\/(.*)$/);
      if (!match) return new Response("Not found", { status: 404 });
      const [, mode, path] = match as [string, string, string];
      const session = browser.modes;
      if (!session.has(mode)) session.set(mode, fresh(mode));
      const current = session.get(mode)!;
      const { state } = current;
      const destination = (phase: string) => `/${mode}/${phase === "settings" ? "settings/" : `setup/${phase}/`}`;
      if (path.startsWith("api/")) {
        const action = path.slice(4);
        if (action === "snapshot") return json({ sequence: current.sequence, files: [], retention: current.retention, preferences: current.preferences });
        if (action === "preferences" && request.method === "GET") return json(current.preferences);
        if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
        const body = await request.json();
        if (action === "fly/status") return json({ ...state, origin: state.configured ? url.origin + `/${mode}` : undefined });
        if (action === "preferences-preview") return json({});
        if (action === "preferences") { Object.assign(current.preferences, { uiScale: body.uiScale, committedUiScale: body.uiScale, defaultDocumentZoom: body.defaultDocumentZoom, commentTextSize: body.commentTextSize }); current.sequence++; return json(current.preferences); }
        if (action === "settings") { current.retention = body.retention; current.sequence++; return json({}); }
        if (action === "stage/reset") { session.set(mode, fresh(mode)); headers.set("x-stage-navigate", `/${mode}/settings/`); return json({}); }
        if (action.startsWith("fly/") || action.startsWith("stage/")) {
          const next = simulate(state, action.split("/")[1]!, body);
          if (next) headers.set("x-stage-navigate", destination(next));
          return json({});
        }
        return new Response("Not found", { status: 404 });
      }
      if (request.method !== "GET") return new Response("Method not allowed", { status: 405 });
      if (!["settings/", "setup/agent/", "setup/sign-in/", "setup/verify/", "setup/complete/", "folio/"].includes(path)) return new Response("Not found", { status: 404 });
      browser.mode = mode;
      const theme = stageTheme(url.searchParams.get("theme"));
      Object.assign(current.preferences, folioTheme({ design: theme }));
      const signIn = path === "setup/sign-in/", flow = path.startsWith("setup/");
      const ribbon = `<aside id="stage-controls" class="tether-form" aria-label="Staging controls"><strong>Settings staging</strong><span>Simulation only · no installation or real credentials</span><nav><a href="/fresh/settings/" ${mode === "fresh" ? 'aria-current="page"' : ""}>Fresh install</a><a href="/existing/settings/" ${mode === "existing" ? 'aria-current="page"' : ""}>Existing setup</a><button data-stage-action="reset">${mode === "fresh" ? "Reset to fresh install" : "Reset existing setup"}</button></nav>${state.phase === "agent" ? '<button data-stage-action="install">Run simulated installation</button><span>Approve the agent below, then run the simulation.</span>' : ""}${state.phase === "verify" ? '<span>All checks below are simulated; select and confirm them to finish.</span>' : ""}<span id="stage-feedback" role="status">Use Agentation at bottom right; Send includes saved notes from every page. Reset keeps annotations.</span><button id="stage-send-feedback">Send all feedback</button></aside>`;
      let html = folioHtml({ settingsOnly: true, settingsStepUrls: true, apiBase: `/${mode}/api`, shared: true, serviceControls: false, theme: theme.base, design: theme });
      // Install the navigation bridge before the real Settings script issues requests.
      html = html.replace("<head>", `<head><script>const stageFetch=window.fetch.bind(window);window.fetch=async(...args)=>{const response=await stageFetch(...args);const next=response.headers.get('x-stage-navigate');if(next&&response.ok)setTimeout(()=>location.assign(next),0);return response};</script>`);
      html = html.replace("</head>", `<link rel="stylesheet" href="/stage.css"><style>#stage-controls{display:flex;flex-direction:column;gap:10px;border-bottom:1px solid var(--line);padding:0 0 20px;margin-bottom:28px;font:13px/1.4 var(--tether-ui-font)}#stage-controls nav{display:flex;flex-wrap:wrap;align-items:center;gap:14px}#stage-controls a{color:var(--accent)}#stage-controls [aria-current]{font-weight:700}#stage-controls span{color:var(--muted)}${flow ? "#general-settings,#settings-title{display:none}#fly-settings{margin:0;padding:0;border:0}" : ""}${signIn ? "#fly-settings{display:none}" : ""}</style></head>`);
      html = html.replace("<body>", `<body>${ribbon}<script id="stage-theme" type="application/json">${JSON.stringify(theme).replaceAll("<", "\\u003c")}</script><template id="stage-reader-banners">${readerBanners}</template>`);
      if (flow) html = html.replace("</body>", `<template id="stage-before-settings"><a class="setup-back" href="/${mode}/settings/">← Settings</a></template></body>`);
      if (signIn) html = html.replace("</body>", '<template id="stage-sign-in"><section class="settings-section tether-section"><h3>Sign in to your hub</h3><p>The simulated installation is ready. This stands in for owner passkey enrollment and browser sign-in.</p><button data-stage-action="sign-in">Simulate passkey sign-in</button></section></template></body>');
      html = html.replace("</body>", `<script type="module">
import "/assets/folio.js";
// Folio first awaits its authenticated snapshot; module evaluation is not a mount signal.
if (!document.getElementById("general-settings")) await new Promise(resolve => {
  const observer = new MutationObserver(() => {
    if (document.getElementById("general-settings")) { observer.disconnect(); resolve(); }
  });
  observer.observe(document.getElementById("folio-root"), { childList: true, subtree: true });
});
for (const id of ["stage-before-settings", "stage-sign-in"]) {
  const template = document.getElementById(id);
  if (template) document.getElementById("general-settings").before(template.content.cloneNode(true));
}
await import("/stage.js");
</script></body>`);
      headers.set("content-type", "text/html"); return new Response(html, { headers });
    } catch (error) { return json({ error: { message: (error as Error).message } }, 400); }
  } });
  return { url: `http://127.0.0.1:${server.port}`, close: () => server.stop(true) };
}

if (import.meta.main) {
  const stage = await startSettingsStage({ port: Number(process.env.PASEO_PORT ?? 8416), proxyOrigin: process.env.PASEO_URL });
  console.log(`Settings staging: ${process.env.PASEO_URL ?? stage.url}\nDisposable simulation. Agentation Send saves to .local/settings-stage/feedback.json.`);
  await new Promise<void>(resolve => { for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.once(signal, resolve); });
  await stage.close();
}
