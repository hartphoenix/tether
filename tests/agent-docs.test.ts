import { afterEach, expect, test } from "bun:test";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { join } from "node:path";
import { resolveConfig } from "../src/server/config";
import { createDaemon, type TetherDaemon } from "../src/server/server";
import { mcpInstructions, mcpTools } from "../src/server/mcp";
import { operations } from "../src/shared/operations";

const roots: string[] = [], daemons: TetherDaemon[] = [];
afterEach(async () => { for (const daemon of daemons.splice(0)) await daemon.stop(); for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });

const httpApi = () => readFile("docs/reference/http-api.md", "utf8");
const toolRows = (text: string) => text.split("\n").filter(line => /^\| `[a-z_]+` \| (yes|no) \|/.test(line)).map(line => line.split("|").slice(1, -1).map(cell => cell.trim()));

test("the HTTP API's tool table matches the operation table", async () => {
  const rows = toolRows(await httpApi());
  expect(rows).toHaveLength(8);
  expect(rows.map(([name]) => name!.slice(1, -1))).toEqual(mcpTools.map(tool => tool.name));
  for (const [name, readOnly, , routes] of rows) {
    const operation = operations.find(item => item.name === name!.slice(1, -1))!;
    expect(readOnly).toBe(operation.readOnly ? "yes" : "no");
    const documented = routes!.match(/`[^`]+`/g)!.map(route => route.slice(1, -1));
    for (const command of operation.commands.filter(command => command.mcp !== false)) expect(documented).toContain(command.httpRoute);
  }
});

test("the HTTP API's initialize example returns the documented result", async () => {
  const example = /An `initialize` request:\n\n```json\n(.+)\n```/.exec(await httpApi())![1]!;
  const root = await realpath(await mkdtemp("/tmp/tether-agent-docs-")); roots.push(root);
  const daemon = createDaemon({ accountCheck: { status: "checked" }, config: resolveConfig({ profile: "agent-docs-test", configDir: join(root, "config"), runtimeDir: join(root, "runtime") }), startupGraceMs: 600000 });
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
