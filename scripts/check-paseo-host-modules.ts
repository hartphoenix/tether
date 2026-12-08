import "./no-system-browser";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

// Fails when the Go adapter's host modules don't resolve in the installed Paseo app.
// Runs Paseo's own Node, which reads app.asar and strips TypeScript types, on the adapter's real loader.
const app = process.argv[2] ?? "/Applications/Paseo.app";
const helper = join(app, "Contents/Frameworks/Paseo Helper.app/Contents/MacOS/Paseo Helper");
if (!existsSync(helper)) {
  console.log(`Skipped Paseo host module check: no Paseo app at ${app}.`);
  process.exit(0);
}
// The plugin process runs from inside @getpaseo/server, so it resolves modules as this file does.
const runtime = join(app, "Contents/Resources/app.asar/node_modules/@getpaseo/server/package.json");
const scratch = await mkdtemp("/tmp/tether-paseo-modules-");
try {
  const probe = join(scratch, "probe.mjs");
  await writeFile(probe, `
const { loadHostModules } = await import(${JSON.stringify(pathToFileURL(resolve("integrations/paseo/server/turn-sdk.ts")).href)});
const modules = await loadHostModules(${JSON.stringify(runtime)});
console.log(typeof modules.node.createHostClient === "function" ? "public Node host client" : "missing host client");
`);
  const child = Bun.spawn([helper, "--no-warnings", probe], { env: { PATH: process.env.PATH ?? "/usr/bin:/bin", ELECTRON_RUN_AS_NODE: "1" }, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  if (code !== 0) throw new Error(`The Go adapter's Paseo modules don't resolve in ${app}:\n${err.trim()}`);
  console.log(`Paseo host modules resolve in ${app} (${out.trim()}).`);
} finally {
  await rm(scratch, { recursive: true, force: true });
}
