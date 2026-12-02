import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { resolveConfig, type TetherConfig } from "../src/server/config";
import { controlRequest, ensureDaemon, statusDaemon, stopDaemon, waitUntilStopped } from "../src/server/lifecycle";
import { conversionCommand, olderStoreFormat } from "../src/storage/conversion";
import { readStoreUpgrade } from "../src/server/store-upgrade";

const checkout = join(import.meta.dir, "..");
const daemonEntry = join(checkout, "src/server/daemon.ts");
const started: TetherConfig[] = [];
const roots: string[] = [];

afterEach(async () => {
  for (const config of started.splice(0)) { await stopDaemon(config).catch(() => {}); await waitUntilStopped(config); }
  for (const path of roots.splice(0)) await rm(path, { recursive: true, force: true });
});

/** A 0.1.5 store with one pinned document and a note on it, as that release left it. */
async function oldStore() {
  const root = await realpath(await mkdtemp("/tmp/tether-store-upgrade-"));
  roots.push(root);
  const config = resolveConfig({ profile: "store-upgrade", configDir: join(root, "config"), runtimeDir: join(root, "runtime") });
  await mkdir(config.configDir, { recursive: true, mode: 0o700 });
  await mkdir(join(root, "home"));
  const path = join(root, "doc.md");
  await writeFile(path, "# Upgrade\n\nA passage.\n");
  const db = new Database(join(config.configDir, "tether.sqlite"), { create: true });
  try {
    db.exec(await Bun.file(join(import.meta.dir, "fixtures/stores/v0.1.5.sql")).text());
    db.query("INSERT INTO documents(id,path,added_at,opened_at,active,pinned,archived_at) VALUES ('a',?,1,1,1,1,NULL)").run(path);
    const event = { type: "comment", id: "thread-a", seq: 1, actor: "human", createdAt: "2026-01-01T00:00:00.000Z", body: "Keep this note.",
      anchor: { exact: "A passage.", prefix: "", suffix: "", projectionStart: 9, projectionEnd: 19, bodyRevision: "revision" } };
    db.query("INSERT INTO annotation_events(document_id,seq,id,type,actor,created_at,body,anchor_json,payload_json) VALUES ('a',1,?,?,?,?,?,?,?)")
      .run(event.id, event.type, event.actor, event.createdAt, event.body, JSON.stringify(event.anchor), JSON.stringify(event));
  } finally { db.close(); }
  // The service runs from this checkout, never as a packaged install, in a home of its own.
  const env = { ...process.env, HOME: join(root, "home"), TETHER_INSTALL_ROOT: undefined };
  return { root, config, path, env };
}

const backups = async (root: string) => (await readdir(root)).filter(name => name.startsWith("backup-before-conversion-"));
const storeBytes = (config: TetherConfig) => readFile(join(config.configDir, "tether.sqlite"));

test("two starts at once on an older store: one converts it, and both reach the one service it started", async () => {
  const { root, config, path, env } = await oldStore();
  started.push(config);
  const [first, second] = await Promise.all([ensureDaemon({ config, env }), ensureDaemon({ config, env })]);
  expect(second.instanceId).toBe(first.instanceId);
  expect(await backups(root)).toHaveLength(1);
  expect(olderStoreFormat(config)).toBeNull();
  const { files } = await controlRequest<{ files: { path: string; pinned: boolean }[] }>(config, "/control/folio/list", { view: "all" });
  expect(files.map(({ path, pinned }) => ({ path, pinned }))).toEqual([{ path, pinned: true }]);
  // A source checkout converts but never sets up agent hosts by itself.
  let record = await readStoreUpgrade(config);
  for (let attempt = 0; record?.state !== "done" && attempt < 50; attempt++) { await Bun.sleep(100); record = await readStoreUpgrade(config); }
  const backup = join(root, (await backups(root))[0]!);
  expect(record).toEqual({ state: "done", at: expect.any(String), backup,
    report: [`Converted Tether's data from an earlier version. The backup made before converting is in ${backup}.`] });
});

test("a conversion whose checks differ leaves the old store and doesn't start; later starts don't convert again until it's converted by hand", async () => {
  const { root, config, env } = await oldStore();
  const before = await storeBytes(config);
  // The renaming also alters a note's text: the check against the backup must catch it.
  const preload = join(root, "preload.ts");
  await writeFile(preload, `import { Database } from "bun:sqlite";
const exec = Database.prototype.exec;
Database.prototype.exec = function (sql, ...rest) {
  const result = exec.call(this, sql, ...rest);
  if (typeof sql === "string" && sql.startsWith("UPDATE annotation_events SET type='note'")) exec.call(this, "UPDATE annotation_events SET body='Altered'");
  return result;
};`);
  const failure = await ensureDaemon({ config, env, command: [process.execPath, "--no-env-file", "--preload", preload, daemonEntry, "serve"] }).catch(cause => cause);
  expect(failure).toMatchObject({ code: "store_needs_conversion", details: { outcome: "not_applied", stage: "startup" } });
  const [backup] = await backups(root);
  expect(failure.message).toBe(`This Tether data comes from an earlier version, and converting it failed, so Tether didn't start. Conversion checks differ: annotation_events a:1. Nothing was replaced. The backup made before converting is in ${join(root, backup!)}. To convert it by hand, run:\n${conversionCommand({ config })}`);
  expect(await storeBytes(config)).toEqual(before);
  expect(olderStoreFormat(config)).toBe(0);
  expect((await statusDaemon(config)).running).toBe(false);

  // Without the fault, a later start still refuses with the same report and writes no second backup.
  const again = await ensureDaemon({ config, env }).catch(cause => cause);
  expect(again).toMatchObject({ code: "store_needs_conversion", message: failure.message });
  expect(await backups(root)).toEqual([backup]);

  const manual = Bun.spawnSync([process.execPath, "scripts/convert-store.ts", "--config", config.configDir], { cwd: checkout,
    env: { ...env, TETHER_PROFILE: config.profile, TETHER_CONFIG_DIR: config.configDir, TETHER_RUNTIME_DIR: config.runtimeDir } });
  expect(JSON.parse(manual.stdout.toString())).toMatchObject({ ok: true });
  started.push(config);
  await ensureDaemon({ config, env });
  // Converted by hand: the failure is forgotten, and no setup follows.
  expect(await readStoreUpgrade(config)).toBeNull();
});
