import { afterEach, expect, test } from "bun:test";
import { existsSync, readFileSync, statSync } from "node:fs";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { version } from "../package.json";
import { installLine } from "../scripts/build-bootstrap";
import { commandPrefix, commandSpecs } from "../src/cli/commands";
import { resolveConfig } from "../src/server/config";
import { createDaemon, type TetherDaemon } from "../src/server/server";
import { mcpInstructions, mcpTools } from "../src/server/mcp";
import { verbNamed } from "../src/shared/operations";
import { macAccountCheck } from "./mac-account";

// Removed by the rebuild; add a term when a build removes a feature from public text.
const removedTerms = [
  /\bFly\b/,
  /phone reader/i,
  /shared[- ]profile/i,
  /launch ticket/i,
  /control token/i,
  /(?<![\w-])--yes\b/i,
  /path-scoped/i,
  /Phosphor/i,
  /skills merge/i,
  /document save/i,
  /document create/i,
  /recents add/i,
  /review_start/,
  /set_status/,
  /operation_id/,
  /expected_sequence/,
  /\bactor\b/,
  /agent_id/,
  /\bpresence\b/i,
  /\blease\b/i,
  /`comment`/,
  /tether comment\b/,
];

const roots: string[] = [], daemons: TetherDaemon[] = [];
afterEach(async () => { for (const daemon of daemons.splice(0)) await daemon.stop(); for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });

const httpApi = () => readFile("docs/reference/http-api.md", "utf8");
const toolRows = (text: string) => text.split("\n").filter(line => /^\| `[a-z_]+` \| (yes|no) \|/.test(line)).map(line => line.split("|").slice(1, -1).map(cell => cell.trim()));

test("the HTTP API's tool table matches the operation table", async () => {
  const rows = toolRows(await httpApi());
  expect(rows).toHaveLength(8);
  expect(rows.map(([name]) => name!.slice(1, -1))).toEqual(mcpTools.map(tool => tool.name));
  for (const [name, readOnly] of rows) {
    const verb = verbNamed(name!.slice(1, -1))!;
    expect(readOnly).toBe(verb.readOnly ? "yes" : "no");
  }
});

test("the HTTP API's initialize example returns the documented result", async () => {
  const example = /An `initialize` request:\n\n```json\n(.+)\n```/.exec(await httpApi())![1]!;
  const root = await realpath(await mkdtemp("/tmp/tether-agent-docs-")); roots.push(root);
  const daemon = createDaemon({
    ...macAccountCheck,
    config: resolveConfig({ profile: "agent-docs-test", configDir: join(root, "config"), runtimeDir: join(root, "runtime") }),
    startupGraceMs: 600000,
  });
  daemons.push(daemon); await daemon.ready;
  const value = await (await fetch(`${daemon.origin}/mcp`, { method: "POST", headers: { "content-type": "application/json" }, body: example })).json() as any;
  expect(value.result.protocolVersion).toBe("2025-06-18");
  expect(Object.keys(value.result).sort()).toEqual(["capabilities", "instructions", "protocolVersion", "serverInfo"]);
  expect(value.result.instructions).toBe(mcpInstructions);
});

test("the review skill stays judgment-only and short", async () => {
  const skill = await readFile("integrations/agents/tether-review/SKILL.md", "utf8");
  expect(skill.trimEnd().split("\n").length).toBeLessThan(60);
  expect(skill).not.toMatch(/```sh|--(?!help`)[a-z]|`tether (?!--help`)/);
});

const markdownFiles = (cwd: string) =>
  [...new Bun.Glob("**/*.md").scanSync({ cwd, dot: true })].sort().map(file => join(cwd, file));
const readLines = (file: string) => readFileSync(file, "utf8").split(/\r?\n/);
const docs = ["README.md", ...markdownFiles("docs")];
const inlineCode = /(?<!`)(`+)(?!`)(.*?)(?<!`)\1(?!`)/g;
const inlineLink = /!?\[([^\[\]]*)\]\(\s*(?:<([^>\s]*)>|((?:[^\s()<>]|\([^\s()]*\))*))(?:\s+"[^"]*")?\s*\)/g;
const referenceLink = /^\[[^\]]+\]:\s*(?:<([^>\s]*)>|(\S+))/;
const wikiLink = /\[\[([^\]|]+)(?:\|[^\]]*)?\]\]/g;

function* markdownLines(file: string) {
  let fenced = false;
  for (const [index, text] of readLines(file).entries()) {
    if (text.startsWith("```")) {
      fenced = !fenced;
      continue;
    }
    yield { text, fenced, line: index + 1 };
  }
}

// Release notes name what their release removed under "What's gone". Only these exact mentions there are exempt.
const historicalMentions = ["tether skills", "document save", "recents add"];
function removalLines(file: string) {
  const lines = new Set<number>();
  if (!file.startsWith("docs/releases/")) return lines;
  let inside = false;
  for (const { text, fenced, line } of markdownLines(file)) {
    if (!fenced && /^#{1,6}\s/.test(text)) inside = /^##\s+What's gone\s*$/.test(text);
    else if (inside) lines.add(line);
  }
  return lines;
}
const historical = (removed: Set<number>, line: number, mention: string) =>
  removed.has(line) && historicalMentions.includes(mention.trim());

function* links(file: string) {
  for (const { text, fenced, line } of markdownLines(file)) {
    if (fenced) continue;
    const prose = text.replace(inlineCode, "");
    const targets = [
      ...Array.from(prose.matchAll(inlineLink), match => match[2] ?? match[3]!),
      ...Array.from(prose.matchAll(wikiLink), match => match[1]!),
    ];
    const reference = referenceLink.exec(prose);
    if (reference) targets.push(reference[1] ?? reference[2]!);
    for (const target of targets) {
      if (!/^(?:https?|mailto):/i.test(target)) yield { target, line };
    }
  }
}

function resolveLink(file: string, target: string) {
  const hash = target.indexOf("#");
  const path = decodeURIComponent(hash < 0 ? target : target.slice(0, hash));
  return {
    path: path ? resolve(dirname(file), path) : resolve(file),
    fragment: hash < 0 ? undefined : target.slice(hash + 1),
  };
}

function headingSlugs(file: string): Set<string> {
  const slugs = new Set<string>();
  const counts = new Map<string, number>();
  for (const { text, fenced } of markdownLines(file)) {
    if (fenced) continue;
    const heading = /^#{1,6}\s+(.*?)\s*#*\s*$/.exec(text)?.[1];
    if (heading === undefined) continue;
    const slug = heading.replace(inlineLink, "$1").toLowerCase()
      .replace(/[`*~]/g, "").replace(/[^\p{L}\p{N}\s_-]/gu, "").replace(/\s/g, "-");
    const count = counts.get(slug) ?? 0;
    slugs.add(count === 0 ? slug : `${slug}-${count}`);
    counts.set(slug, count + 1);
  }
  return slugs;
}

function checkProblems(problems: string[]) {
  if (problems.length > 0) throw new Error(problems.join("\n"));
}

test("documentation links and heading anchors resolve", () => {
  const problems: string[] = [];
  const headings = new Map<string, Set<string>>();
  for (const file of docs) {
    for (const { target, line } of links(file)) {
      const location = `${file}:${line}`;
      try {
        const { path, fragment } = resolveLink(file, target);
        if (!existsSync(path)) {
          problems.push(`${location} Link target does not exist: ${target}`);
          continue;
        }
        if (fragment === undefined || !path.endsWith(".md") || !statSync(path).isFile()) continue;
        const slug = decodeURIComponent(fragment).toLowerCase();
        const slugs = headings.get(path) ?? headingSlugs(path);
        headings.set(path, slugs);
        if (!slugs.has(slug)) problems.push(`${location} Heading anchor does not exist: ${target}`);
      } catch (error) {
        if (!(error instanceof URIError)) throw error;
        problems.push(`${location} Link target has invalid percent encoding: ${target}`);
      }
    }
  }
  checkProblems(problems);
});

test("the documentation map lists every page and the current release", () => {
  const map = "docs/README.md";
  const targets = new Set<string>();
  for (const { target } of links(map)) {
    try {
      targets.add(resolveLink(map, target).path);
    } catch (error) {
      if (!(error instanceof URIError)) throw error;
      // The link test reports invalid targets with their source lines.
    }
  }
  const problems = docs.filter(file => file !== "README.md" && file !== map && !targets.has(resolve(file)))
    .map(file => `${file}:1 Missing from ${map}`);
  const release = `docs/releases/${version}.md`;
  if (!statSync(release, { throwIfNoEntry: false })?.isFile()) {
    problems.push(`${map}:1 Current release file does not exist: ${release}`);
  }
  if (!targets.has(resolve(release))) problems.push(`${map}:1 Missing link to the current release: ${release}`);
  checkProblems(problems);
});

test("documented install lines match the release build", () => {
  const problems: string[] = [];
  for (const file of docs) {
    const installLines = readLines(file).map((text, index) => ({ text, line: index + 1 }))
      .filter(({ text }) => text.includes("releases/latest/download/"));
    if (file === "README.md" && installLines.length === 0) {
      problems.push(`${file}:1 Missing the release install line`);
    }
    for (const [index, { text, line }] of installLines.entries()) {
      if (file === "README.md" && index > 0) problems.push(`${file}:${line} Duplicate release install line`);
      if (text !== installLine) problems.push(`${file}:${line} Install line differs from the release build. Expected ${installLine}`);
    }
  }
  checkProblems(problems);
});

test("documented CLI commands and flags exist", () => {
  const problems: string[] = [];
  for (const file of docs) {
    const removed = removalLines(file);
    for (const { text, fenced, line } of markdownLines(file)) {
      const candidates = fenced
        ? text.split(/[|;&]/).map(segment => segment.trim())
        : Array.from(text.matchAll(inlineCode), match => match[2]!);
      for (const mention of candidates) {
        if (mention !== "tether" && !mention.startsWith("tether ")) continue;
        if (historical(removed, line, mention)) continue;
        const [, ...args] = mention.trimEnd().split(/\s+/);
        const first = args[0];
        if (!first || first.startsWith("<") || first === "--help" || first === "--version") continue;
        const { name, start } = commandPrefix(args);
        if (!Object.hasOwn(commandSpecs, name)) {
          problems.push(`${file}:${line} Unknown command in example: ${mention}`);
          continue;
        }
        const spec = commandSpecs[name]!;
        for (const token of args.slice(start)) {
          if (!/^--[a-z]/i.test(token)) continue;
          const flag = token.split(/[=,.:)\]]/, 1)[0]!;
          if (flag !== "--help" && !Object.hasOwn(spec.flags ?? {}, flag)) {
            problems.push(`${file}:${line} Unknown flag ${flag} in example: ${mention}`);
          }
        }
      }
    }
  }
  checkProblems(problems);
});

function* removedTermsOnLine(text: string) {
  const linux = /Linux|other platforms|other than macOS/i.test(text);
  for (const term of removedTerms) {
    const match = term.exec(text)?.[0];
    if (!match || (linux && /^(?:launch ticket|control token)$/i.test(match))) continue;
    yield match;
  }
}

test("public text omits terms removed by the rebuild", () => {
  const problems: string[] = [];
  const publicFiles = [
    ...docs, "AGENTS.md", "CONTRIBUTING.md", "integrations/paseo/README.md",
    ...markdownFiles("integrations/agents"),
  ];
  for (const file of publicFiles) {
    const removed = removalLines(file);
    for (const [index, text] of readLines(file).entries()) {
      for (const term of removedTermsOnLine(text)) if (!historical(removed, index + 1, term)) problems.push(`${file}:${index + 1} Removed term: ${term}`);
    }
  }

  const mcp = "src/server/mcp.ts";
  const cli = "src/cli/commands.ts";
  const shared = "src/shared/operations.ts";
  const sources = new Map([mcp, cli, shared].map(file => [file, readLines(file)]));
  const checkString = (value: string, name: string, file: string, declaration: string) => {
    for (const text of value.split("\n")) {
      const terms = [...removedTermsOnLine(text)];
      if (!terms.length) continue;

      // Public strings can come from the shared operation table. Locate their literals when possible.
      const literal = JSON.stringify(text);
      const locations = [file, shared].flatMap(source =>
        sources.get(source)!.flatMap((line, index) => line.includes(literal) ? [`${source}:${index + 1}`] : []));
      const declarationLine = sources.get(file)!.findIndex(line => line.includes(`export const ${declaration} `)) + 1;
      const location = locations.join(", ") || `${file}:${declarationLine}`;
      for (const term of terms) problems.push(`${location} Removed term in ${name}: ${term}`);
    }
  };
  checkString(mcpInstructions, "mcpInstructions", mcp, "mcpInstructions");
  for (const { name, description } of mcpTools) checkString(description, `MCP tool ${name}`, mcp, "mcpTools");
  for (const { name, usage } of Object.values(commandSpecs)) checkString(usage, `CLI usage for ${name}`, cli, "commandSpecs");
  checkProblems(problems);
});
