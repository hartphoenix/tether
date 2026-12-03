import "./no-system-browser";
import { mkdtemp, readFile, writeFile, chmod, readdir, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { tmpdir } from "node:os";
import type { Nodes } from "mdast";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { resolveConfig } from "../src/server/config";
import { controlLaunch } from "../src/server/lifecycle";
import { waitForDaemonStop } from "./wait-for-daemon-stop";
import { publishedDocLinks } from "../src/onboarding";

const root = resolve(process.argv[2] ?? "");
if (!process.argv[2]) throw new Error("Usage: bun scripts/check-release.ts <candidate-directory>");

function* linkTargets(node: Nodes): Generator<string> {
  if (node.type === "link" || node.type === "image") yield node.url;
  if (node.type === "text") {
    for (const match of node.value.matchAll(/\[\[([^\]|]+)(?:\|[^\]]*)?\]\]/g)) yield match[1]!;
  }
  if ("children" in node) for (const child of node.children) yield* linkTargets(child);
}

async function checkDocLinks(docs: string, version: string) {
  const parser = unified().use(remarkParse);
  for await (const file of new Bun.Glob("**/*.md").scan({ cwd: docs, dot: true })) {
    const path = join(docs, file), text = await readFile(path, "utf8");
    // Release notes reach the user as seeded copies, whose links to docs point to this release on GitHub.
    for (const target of linkTargets(parser.parse(file.startsWith(`releases${sep}`) ? publishedDocLinks(text, version) : text))) {
      if (/^https?:/i.test(target)) continue;
      const localPath = decodeURIComponent(target.split(/[?#]/, 1)[0]!.trim());
      if (!localPath) continue;
      const resolved = await realpath(resolve(dirname(path), localPath)).catch(() => null);
      const fromDocs = resolved ? relative(docs, resolved) : "";
      if (!resolved || isAbsolute(fromDocs) || fromDocs === ".." || fromDocs.startsWith(`..${sep}`) || !(await stat(resolved)).isFile()) {
        throw new Error(`docs/${file}: ${target} does not resolve to a file inside the package's docs.`);
      }
    }
  }
}

await checkDocLinks(await realpath(join(root, "docs")), JSON.parse(await readFile(join(root, "release.json"), "utf8")).version);
const scratch = await mkdtemp(join(tmpdir(), "tether-release-check-"));
const config = resolveConfig({ configDir: join(scratch, "config"), runtimeDir: join(scratch, "runtime") });
const env = { HOME: join(scratch, "home"), PATH: "/usr/bin:/bin:/usr/sbin:/sbin", TMPDIR: tmpdir(), TETHER_CONFIG_DIR: config.configDir,
  TETHER_RUNTIME_DIR: config.runtimeDir, WAVETERM_CONFIG_DIR: join(scratch, "wave"), TETHER_SUPPRESS_BROWSER: "1",
  // Login items and Paseo live outside the fake home.
  TETHER_SETUP_SKIP: "login_item,paseo_plugin" };
async function command(...args: string[]) {
  const child = Bun.spawn([join(root, "tether"), ...args], { cwd: scratch, env, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  if (code !== 0) throw new Error(`${args[0]} failed: ${err} ${out}`);
  const result = JSON.parse(out);
  if (!result.ok) throw new Error(`${args[0]} returned failure.`);
  return result.data;
}
try {
  for (const id of ["tether-review", "tetherball"]) {
    if (!(await readFile(join(root, "integrations/agents", id, "SKILL.md"), "utf8")).includes(`name: ${id}`)) throw new Error(`Missing bundled ${id}`);
  }
  const { version } = JSON.parse(await readFile(join(root, "release.json"), "utf8"));
  if (!(await readFile(join(root, "docs/releases", `${version}.md`), "utf8")).startsWith(`# Tether ${version}`)) throw new Error("Missing bundled release notes");
  if (!(await readFile(join(root, "docs/guide/paseo.md"), "utf8")).startsWith("# Tether in Paseo")) throw new Error("Missing bundled Paseo guide");
  const plugin = join(root, "integrations/paseo");
  const files = (await readdir(plugin)).sort();
  if (JSON.stringify(files) !== JSON.stringify(["LICENSE", "NOTICE.md", "index.client.ts", "index.server.ts", "package.json", "paseo-plugin.json"].sort())) throw new Error("Unexpected plugin payload");
  const client = await readFile(join(plugin, "index.client.ts"), "utf8");
  if (client.includes("moved-from-workspace") || client.includes("workspace-browser-store")) throw new Error("Personal workspace migration leaked into the release");
  for (const theme of ["Tether Light", "Tether Dark", "Light Treason", "Dark Academia"]) if (!client.includes(theme)) throw new Error(`Missing theme ${theme}`);
  if (!(await readFile(join(plugin, "NOTICE.md"), "utf8")).includes("neunzig-zehn")) throw new Error("Missing Annotations attribution");
  await writeFile(join(scratch, ".env"), "TETHER_PROFILE=invalid/profile\n");
  await command("daemon", "status");
  await chmod(join(scratch, ".env"), 0o000);
  const setup = await command("setup", "--host", "browser");
  await checkDocLinks(await realpath(dirname(setup.path)), version);
  await command("setup", "--host", "browser");
  await command();
  const folio = await command("folio", "list");
  if (folio.files.length !== 1) throw new Error("Repeat setup duplicated the welcome document.");
  const launch = await controlLaunch(config, setup.path);
  let readerUrl = new URL(launch.url);
  const headers = new Headers();
  if (launch.ticket) {
    const exchange = await fetch(launch.url, { redirect: "manual" });
    const cookie = exchange.headers.get("set-cookie")?.split(";")[0];
    const location = exchange.headers.get("location");
    if (!cookie || !location) throw new Error("Launch did not create a reader session.");
    readerUrl = new URL(location, launch.url);
    headers.set("cookie", cookie);
  }
  const page = await fetch(readerUrl, { headers });
  const html = await page.text();
  const script = /src="(\/assets\/[^\"]+\.js)"/.exec(html)?.[1];
  if (!page.ok || !script) throw new Error("Packaged reader did not serve its HTML.");
  if (!(await fetch(new URL(script, readerUrl), { headers })).ok) throw new Error("Packaged JavaScript is missing.");
  const cssPath = /href="(\/assets\/[^\"]+\.css)"/.exec(html)?.[1];
  if (!cssPath) throw new Error("Packaged stylesheet link missing.");
  const css = await (await fetch(new URL(cssPath, readerUrl))).text();
  if (css.includes('data:font')) throw new Error("Packaged fonts were embedded.");
  const fonts = [...css.matchAll(/url\(["']?(\/assets\/[^)'" ]+\.(?:woff2?|ttf))/g)].map(match => match[1]);
  if (!fonts.length) throw new Error("Packaged font URLs missing.");
  for (const path of fonts) {
    const response = await fetch(new URL(path, readerUrl));
    if (!response.ok || !response.headers.get('content-type')?.startsWith('font/')) throw new Error("Packaged font missing.");
  }
  const text = await readFile(setup.path, "utf8");
  await command("note", setup.path, "--name", "human", "--quote", "Your Markdown stays in its original file.", "--body-file", setup.path, "--json");
  if (await readFile(setup.path, "utf8") !== text) throw new Error("A note changed Markdown.");
  const review = await command("review", setup.path, "--json");
  if (!review.threads.length) throw new Error("The agent cannot see the welcome note.");
  await command("daemon", "stop");
  await waitForDaemonStop([join(root, "tether")], { env, cwd: scratch });
  await command("backup", "--output", join(scratch, "backup"));
  await command("restore", "--source", join(scratch, "backup"), "--directory", join(scratch, "restored"));
  console.log(`Packaged startup, repeat setup, reader assets, review, and backup/restore passed. Evidence: ${scratch}`);
} finally {
  await command("daemon", "stop").catch(() => {});
}
