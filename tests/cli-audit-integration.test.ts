import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runCli } from "../src/cli/main";
import { createDaemon, type TetherDaemon } from "../src/server/server";
import { resolveConfig } from "../src/server/config";
import { controlRequest } from "../src/server/lifecycle";

const roots: string[] = [], daemons: TetherDaemon[] = [];
afterEach(async () => { for (const daemon of daemons.splice(0)) await daemon.stop(); for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
async function fixture() {
  const root = await realpath(await mkdtemp("/tmp/tether-cli-audit-")); roots.push(root);
  const path = join(root, "source.md"); await writeFile(path, "# Title\n\nFirst repeated phrase.\n\nSecond repeated phrase.\n");
  const config = resolveConfig({ profile: "test", runtimeDir: join(root, "runtime"), configDir: join(root, "config") });
  const daemon = createDaemon({ config, startupGraceMs: 600000 }); daemons.push(daemon); await daemon.ready;
  const cli = async (args: string[], body = "Note body") => {
    const result = await runCli(args, { config, readBody: async () => body });
    if (!result.response.ok) throw new Error(JSON.stringify(result.response));
    return result.response.data as any;
  };
  return { root, path, config, daemon, cli };
}

test("a note picks a repeated passage by its words around it, and the conversation follows a recorded move", async () => {
  const f = await fixture();
  const ambiguous = await runCli(["note", f.path, "--quote", "repeated phrase", "--body", "Which?"], { config: f.config });
  expect(ambiguous.exitCode).toBe(1);
  expect((ambiguous.response as any).error).toMatchObject({ code: "quote_ambiguous", details: { candidates: [expect.objectContaining({ prefix: expect.any(String) }), expect.objectContaining({ prefix: expect.any(String) })] } });
  const note = await f.cli(["note", f.path, "--quote", "repeated phrase", "--prefix", "Second ", "--body", "This one."]);
  const thread = note.thread as string;
  expect((await f.cli(["thread", f.path, thread])).quote).toBe("repeated phrase");
  await f.cli(["reply", f.path, thread, "--body", "A reply."]);
  expect((await f.cli(["review", f.path, "--all"])).threads.map((item: any) => item.id)).toEqual([thread]);
  await writeFile(f.path, "# Changed title\n\nSecond repeated phrase.\n");
  await f.cli(["review", f.path]);
  const target = join(f.root, "moved.md");
  await rename(f.path, target);
  await f.cli(["moved", f.path, target]);
  expect((await f.cli(["thread", target, thread])).messages.map((message: any) => message.body)).toEqual(["This one.", "A reply."]);
  expect((await f.cli(["folio", "list", "--open-threads"])).files.some((file: any) => file.path === target)).toBe(true);
  expect((await f.cli(["folio", "sync"])).hostSyncStatus).toBe("unsupported");
});

test("a quote that isn't in the document is refused before anything is appended", async () => {
  const f = await fixture();
  const result = await runCli(["note", f.path, "--quote", "absent words", "--body", "Hm"], { config: f.config });
  expect((result.response as any).error.code).toBe("quote_not_found");
  expect(f.daemon.service.store.db.query("SELECT COUNT(*) AS n FROM annotation_events").get()).toEqual({ n: 0 });
});

test("review pages hold at most 200 threads; a larger limit is refused", async () => {
  const { path, config } = await fixture();
  expect(await controlRequest<any>(config, "/control/review", { doc: path, limit: 200 })).toMatchObject({ threads: [] });
  await expect(controlRequest(config, "/control/review", { doc: path, limit: 201 })).rejects.toMatchObject({ code: "invalid_request" });
});

test("moved refuses a destination that isn't there and changes nothing", async () => {
  const { root, path, config, cli, daemon } = await fixture();
  const original = await readFile(path, "utf8");
  await cli(["review", path]);
  const record = daemon.service.store.documentForPath(path)!;
  const result = await runCli(["moved", path, join(root, "missing", "moved.md")], { config, env: {} });
  expect(result.exitCode).toBe(1);
  expect((result.response as any).error).toEqual({ code: "file_missing", message: "The Markdown file does not exist." });
  expect(daemon.service.store.documentById(record.id)!.path).toBe(path);
  expect(await readFile(path, "utf8")).toBe(original);
});

test("a document that doesn't exist is refused with what fixes it", async () => {
  const { root, config } = await fixture();
  const result = await runCli(["review", join(root, "missing.md")], { config, env: {} });
  expect(result.exitCode).toBe(1);
  expect((result.response as any).error).toEqual({ code: "document_not_found", message: "The Markdown document does not exist. Pass the path of a file that exists; for a new document, write the file first, then add it." });
});

test("setup reports a changed host preference once", async () => {
  const { root, config } = await fixture();
  const home = join(root, "home");
  await mkdir(home);
  const env = { HOME: home, TETHER_SETUP_SKIP: "login_item,paseo_plugin" };
  const dependencies = { config, env, harnessSetup: { home, env, installRoot: null, which: () => null } };
  const args = ["setup", "--host", "browser"];
  const message = "  Tether now opens documents in your browser.";

  expect(await runCli(["setup", "--host", "auto"], dependencies)).toMatchObject({
    exitCode: 0, response: { ok: true, data: { hostPreference: "auto" } },
  });
  expect(await runCli(args, dependencies)).toMatchObject({
    exitCode: 0, response: { ok: true, data: { hostPreference: "browser", report: expect.arrayContaining(["Done:", message]) } },
  });
  expect(await runCli(args, dependencies)).toMatchObject({
    exitCode: 0, response: { ok: true, data: { hostPreference: "browser", report: expect.not.arrayContaining([message]) } },
  });
});

test("partial import keeps complete outcomes when a prior imported file is missing", async () => {
  const f = await fixture(); const directory = join(f.root, "imports"); await mkdir(directory);
  const value = { format: "tether-review", version: 1, documents: [{ name: "one.md", body: "One", threads: [] }, { name: "two.md", body: "Two", threads: [] }] };
  await writeFile(join(directory, "two.md"), "Occupied");
  const first = await controlRequest<any>(f.config, "/control/folio/import", { package: value, directory });
  expect(first.outcome).toBe("partially_applied"); expect(first.completed).toHaveLength(1); expect(first.failed).toHaveLength(1);
  expect(await readFile(join(directory, "two.md"), "utf8")).toBe("Occupied");
  await unlink(join(directory, "one.md")); await unlink(join(directory, "two.md"));
  const retry = await controlRequest<any>(f.config, "/control/folio/import", { package: value, directory });
  expect(retry.outcome).toBe("applied"); expect(retry.completed).toHaveLength(2); expect(retry.completed[0].replayed).toBe(true);
  expect(await Bun.file(join(directory, "one.md")).exists()).toBe(false);
  expect(await readFile(join(directory, "two.md"), "utf8")).toBe("Two");
});
