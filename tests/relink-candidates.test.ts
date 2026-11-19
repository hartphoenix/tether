import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { relinkCandidates } from "../src/recents/relink-candidates";
import { resolveConfig } from "../src/server/config";
import { controlRequest } from "../src/server/lifecycle";
import { createDaemon, type TetherDaemon } from "../src/server/server";

const directories: string[] = [];
const daemons: TetherDaemon[] = [];
afterEach(async () => {
  for (const daemon of daemons.splice(0)) await daemon.stop();
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
});

const body = "# Plan\n\nFirst we ship the reader.\nThen the Folio follows.\nThe store converts once.\nHart approves the release.\n";

async function tree(files: Record<string, string>) {
  const root = await realpath(await mkdtemp("/tmp/tether-relink-candidates-"));
  directories.push(root);
  for (const [path, text] of Object.entries(files)) { await mkdir(dirname(join(root, path)), { recursive: true }); await writeFile(join(root, path), text); }
  return root;
}

test("the same text ranks first, an edited copy next, a same-named file after; unrelated files are not offered", async () => {
  const root = await tree({
    "project/notes/renamed.md": body,
    "project/notes/edited.md": body.replace("Hart approves the release.", "Hart approves the 0.2 release."),
    "project/drafts/plan.md": "# Plan\n\nSomething else entirely.\n",
    "project/notes/groceries.md": "# Groceries\n\nApples and bread.\n",
  });
  const candidates = await relinkCandidates({ path: join(root, "project/notes/plan.md"), body, registered: () => false, home: root });
  expect(candidates.map(candidate => candidate.path.slice(root.length + 1))).toEqual(["project/notes/renamed.md", "project/notes/edited.md", "project/drafts/plan.md"]);
  expect(candidates[0]).toMatchObject({ match: 1, sameName: false });
  expect(candidates[1]!.match).toBeGreaterThan(0.5);
  expect(candidates[1]!.match).toBeLessThan(1);
  expect(candidates[2]).toMatchObject({ sameName: true });
});

test("a file moved into a sibling folder is found when its old folder is gone", async () => {
  const root = await tree({ "project/elsewhere/deep/plan-final.md": body, "project/README.md": "# Readme\n" });
  const candidates = await relinkCandidates({ path: join(root, "project/gone/plan.md"), body, registered: () => false, home: root });
  expect(candidates[0]?.path).toBe(join(root, "project/elsewhere/deep/plan-final.md"));
});

test("files that already have a Tether record are not offered, and an unknown body offers same-named files only", async () => {
  const root = await tree({ "notes/copy.md": body, "notes/other/plan.md": body, "notes/unrelated.md": body });
  const registered = (path: string) => path.endsWith("copy.md");
  const known = await relinkCandidates({ path: join(root, "notes/plan.md"), body, registered, home: root });
  expect(known.map(candidate => candidate.path)).not.toContain(join(root, "notes/copy.md"));
  const unknown = await relinkCandidates({ path: join(root, "notes/plan.md"), body: null, registered, home: root });
  expect(unknown).toEqual([{ path: join(root, "notes/other/plan.md"), match: null, sameName: true }]);
});

test("the search never widens to the home folder, nor beyond a surviving folder outside it", async () => {
  const root = await tree({ "home/notes/renamed.md": body, "home/other/plan.md": body, "volume/kept/renamed.md": body, "volume/other/plan.md": body });
  const inside = await relinkCandidates({ path: join(root, "home/notes/plan.md"), body, registered: () => false, home: join(root, "home") });
  expect(inside.map(candidate => candidate.path)).toEqual([join(root, "home/notes/renamed.md")]);
  const outside = await relinkCandidates({ path: join(root, "volume/kept/gone/plan.md"), body, registered: () => false, home: join(root, "home") });
  expect(outside.map(candidate => candidate.path)).toEqual([join(root, "volume/kept/renamed.md")]);
});

test("the Folio's candidates operation lists matches and relinks nothing", async () => {
  const root = await tree({ "notes/plan.md": body });
  const config = resolveConfig({ profile: "relink-candidates", runtimeDir: join(root, "runtime"), configDir: join(root, "config") });
  const daemon = createDaemon({ config, startupGraceMs: 600_000, web: () => new Response("web") });
  daemons.push(daemon);
  await daemon.ready;
  const original = join(root, "notes/plan.md"), renamed = join(root, "notes/renamed.md");
  const opened = await daemon.service.open(original);
  await daemon.service.read(opened.documentId);
  await Bun.write(renamed, body); await rm(original);
  const listed = await controlRequest<{ path: string; candidates: Array<{ path: string; match: number }> }>(config, "/control/folio/candidates", { documentId: opened.documentId });
  expect(listed.path).toBe(original);
  expect(listed.candidates[0]).toMatchObject({ path: renamed, match: 1 });
  expect((await daemon.service.revisions(opened.documentId).catch((error: { code?: string }) => error.code))).toBe("file_missing");
});
