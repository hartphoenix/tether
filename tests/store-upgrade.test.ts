import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { linkSync } from "node:fs";
import { chmod, copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { resolveConfig, type TetherConfig } from "../src/server/config";
import { setDeliberateStop } from "../src/server/start-policy";
import { setupNotice } from "../src/server/setup-notice";
import { controlRequest, ensureDaemon, statusDaemon, stopDaemon, waitUntilStopped } from "../src/server/lifecycle";
import { conversionCommand, olderStoreFormat, readStoreUpgrade, writeStoreUpgrade } from "../src/storage/conversion";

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

test("an automatic start (Paseo's plugin, the cmux hook) on an older store that was quit converts nothing", async () => {
  const { root, config, env } = await oldStore();
  const before = await storeBytes(config);
  await setDeliberateStop(config);
  await expect(ensureDaemon({ config, env, automatic: true })).rejects.toMatchObject({ code: "daemon_stopped" });
  expect(await storeBytes(config)).toEqual(before);
  expect(await backups(root)).toEqual([]);
  expect(await readStoreUpgrade(config)).toBeNull();
});

test("after converting in a packaged install, a host whose plugin can't be added is a failure for the notice; one that isn't installed is not; a background start that finds neither host leaves the setup to a later start", async () => {
  const { root, config, env } = await oldStore();
  // Codex is on PATH and refuses the plugin; Claude Code isn't installed. Paseo is skipped: it lives outside this home.
  const tools = join(root, "tools");
  await mkdir(tools);
  await writeFile(join(tools, "codex"), `#!/bin/sh
case "$*" in
  "plugin list --marketplace tether --json") echo '{"installed":[]}' ;;
  "plugin add tether@tether --json") echo "simulated refusal" >&2; exit 1 ;;
  *) ;;
esac
`);
  await chmod(join(tools, "codex"), 0o700);
  // A packaged release as the installer lays it out, its files taken from this checkout.
  const release = join(root, "install/releases/one");
  await mkdir(release, { recursive: true });
  await writeFile(join(release, "release.json"), JSON.stringify({ version: "0.2.0" }));
  for (const name of ["integrations", "docs"]) await symlink(join(checkout, name), join(release, name));
  // The reader's built assets; nothing here opens a reader.
  await mkdir(join(release, "dist"));
  await symlink(release, join(root, "install/current"));
  started.push(config);
  const packaged = { config, env: { ...env, PATH: `${tools}:/usr/bin:/bin`, TETHER_INSTALL_ROOT: release, TETHER_SETUP_SKIP: "login_item,paseo_plugin" },
    command: [process.execPath, "--no-env-file", daemonEntry, "serve"] };
  // A background start that finds neither host (a login item with launchd's PATH) converts, and leaves the setup.
  await ensureDaemon({ ...packaged, env: { ...packaged.env, PATH: "/usr/bin:/bin" }, automatic: true, background: true });
  await Bun.sleep(1000);
  expect(await readStoreUpgrade(config)).toMatchObject({ state: "converted", setup: true });
  await stopDaemon(config);
  expect(await waitUntilStopped(config)).toBe(true);
  // The next start from a terminal sets up.
  await ensureDaemon(packaged);
  let record = await readStoreUpgrade(config);
  for (let attempt = 0; record?.state !== "done" && attempt < 100; attempt++) { await Bun.sleep(100); record = await readStoreUpgrade(config); }
  expect(record).toMatchObject({ state: "done", failures: [{ host: "codex", message: "Codex: codex plugin add tether@tether failed: simulated refusal" }] });
  expect((record as { report: string[] }).report).toContain("  Claude Code wasn't found on PATH, so it was skipped.");
  // As the service composes it, in the packaged release.
  process.env.TETHER_INSTALL_ROOT = release;
  const notice = (() => { try { return setupNotice(record, "0.2.0")!; } finally { delete process.env.TETHER_INSTALL_ROOT; } })();
  expect(notice.summary).toBe("Tether updated, but couldn't add its plugin to Codex.");
  expect(notice.prompt).toBe(`Tether updated to 0.2.0 and converted its data from the earlier version. It then tried to add its plugin to Codex, which failed:

Codex: codex plugin add tether@tether failed: simulated refusal

Tether and my documents work. The conversion's backup is in ${notice.backup}; don't delete it, and don't run the conversion again.

Read ${join(root, "install/current/docs/guide/agent-setup.md")}, then run \`${join(root, "install/current/tether")} setup\`.

You're done when \`${join(root, "install/current/tether")} doctor\` says everything Tether installs is in place.`);
  expect(setupNotice({ ...record!, dismissed: true } as never, "0.2.0")).toBeNull();
});

test("a start stopped mid-conversion leaves the old store; later starts refuse with its backup and the command, without converting again", async () => {
  const { root, config, path, env } = await oldStore();
  const before = await storeBytes(config);
  // The conversion outlasts the launcher's deadline, and the launcher stops it, as a big store's might.
  const preload = join(root, "slow.ts");
  await writeFile(preload, `import { Database } from "bun:sqlite";
const exec = Database.prototype.exec;
Database.prototype.exec = function (sql, ...rest) {
  if (typeof sql === "string" && sql.startsWith("UPDATE annotation_events SET type='note'")) Bun.sleepSync(10_000);
  return exec.call(this, sql, ...rest);
};`);
  await expect(ensureDaemon({ config, env, waitAttempts: 15, command: [process.execPath, "--no-env-file", "--preload", preload, daemonEntry, "serve"] }))
    .rejects.toMatchObject({ code: "daemon_start_timeout" });
  expect(await readStoreUpgrade(config)).toMatchObject({ state: "converting", setup: true });
  expect(await storeBytes(config)).toEqual(before);
  const made = await backups(root);
  expect(made).toHaveLength(1);

  const refused = await ensureDaemon({ config, env }).catch(cause => cause);
  expect(refused).toMatchObject({ code: "store_needs_conversion" });
  expect(refused.message).toBe(`This Tether data comes from an earlier version, and converting it failed, so Tether didn't start. An earlier start stopped before the conversion finished, perhaps because it took longer than a start may. Nothing was replaced. The backup made before converting is in ${join(root, made[0]!)}. To convert it by hand, run:\n${conversionCommand({ config })}`);
  expect(await ensureDaemon({ config, env }).catch(cause => cause.message)).toBe(refused.message);
  expect(await backups(root)).toEqual(made);
  expect(await storeBytes(config)).toEqual(before);

  const manual = Bun.spawnSync([process.execPath, "scripts/convert-store.ts", "--config", config.configDir], { cwd: checkout,
    env: { ...env, TETHER_PROFILE: config.profile, TETHER_CONFIG_DIR: config.configDir, TETHER_RUNTIME_DIR: config.runtimeDir } });
  expect(JSON.parse(manual.stdout.toString())).toMatchObject({ ok: true });
  started.push(config);
  await ensureDaemon({ config, env });
  const { files } = await controlRequest<{ files: { path: string }[] }>(config, "/control/folio/list", { view: "all" });
  expect(files.map(file => file.path)).toEqual([path]);
});

test("a store an interrupted conversion left, its WAL moved aside, is never opened by a start; the command puts it back and converts it", async () => {
  const { root, config, env } = await oldStore();
  const database = join(config.configDir, "tether.sqlite");
  // A document committed only to the WAL, as a 0.1.5 service that stopped leaves its store.
  const writer = join(root, "wal-writer.ts");
  await writeFile(writer, `import { Database } from "bun:sqlite";
const db = new Database(process.argv[2]);
db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;");
db.query("INSERT INTO documents(id,path,added_at,opened_at,active,pinned,archived_at) VALUES ('b',?,2,2,1,0,NULL)").run(process.argv[3]);
process.kill(process.pid, "SIGKILL");`);
  const wal = join(root, "wal.md");
  await writeFile(wal, "# Only in the WAL\n");
  expect(Bun.spawnSync([process.execPath, writer, database, wal]).signalCode).toBe("SIGKILL");
  // The conversion stopped after moving the WAL aside, before the rename.
  linkSync(database, `${database}.before-conversion`);
  await rename(`${database}-wal`, `${database}-wal.before-conversion`);
  const listing = async () => (await readdir(config.configDir)).sort();
  const files = await listing();
  // Records every statement on the store, whether or not this SQLite would refuse to read it.
  const opened = join(root, "opened.log"), preload = join(root, "watch.ts");
  await writeFile(preload, `import { Database } from "bun:sqlite";
import { appendFileSync } from "node:fs";
for (const name of ["query", "prepare", "exec", "run"]) {
  const original = Database.prototype[name];
  Database.prototype[name] = function (...args) {
    if (String(this.filename).endsWith("/tether.sqlite")) appendFileSync(${JSON.stringify(opened)}, name + "\\n");
    return original.apply(this, args);
  };
}`);

  const refused = await ensureDaemon({ config, env, command: [process.execPath, "--no-env-file", "--preload", preload, daemonEntry, "serve"] }).catch(cause => cause);
  expect(refused).toMatchObject({ code: "store_needs_conversion" });
  expect(refused.message).toContain("An earlier conversion was interrupted, and its files are still in the data folder. Nothing was replaced.");
  // Nothing opened the store: no statement ran on it, and no new WAL is beside it.
  expect(await Bun.file(opened).exists()).toBe(false);
  expect((await listing()).filter(name => name !== "conversion.json")).toEqual(files);

  const manual = Bun.spawnSync([process.execPath, "scripts/convert-store.ts", "--config", config.configDir], { cwd: checkout,
    env: { ...env, TETHER_PROFILE: config.profile, TETHER_CONFIG_DIR: config.configDir, TETHER_RUNTIME_DIR: config.runtimeDir } });
  expect(JSON.parse(manual.stdout.toString())).toMatchObject({ ok: true });
  started.push(config);
  await ensureDaemon({ config, env });
  const folio = await controlRequest<{ files: { path: string }[] }>(config, "/control/folio/list", { view: "all" });
  expect(folio.files.map(file => file.path)).toContain(wal);
});

test("a start stopped after the converted store was in place, before the old one's link and WAL were removed, carries on to the setup", async () => {
  const { root, config, path, env } = await oldStore();
  const database = join(config.configDir, "tether.sqlite");
  const at = new Date().toISOString();
  await copyFile(database, join(root, "old.sqlite"));
  const manual = Bun.spawnSync([process.execPath, "scripts/convert-store.ts", "--config", config.configDir], { cwd: checkout,
    env: { ...env, TETHER_PROFILE: config.profile, TETHER_CONFIG_DIR: config.configDir, TETHER_RUNTIME_DIR: config.runtimeDir } });
  expect(JSON.parse(manual.stdout.toString())).toMatchObject({ ok: true });
  // What the stopped start left: the old store's link, now naming a file other than the store, and its WAL moved aside.
  await rename(join(root, "old.sqlite"), `${database}.before-conversion`);
  await writeFile(`${database}-wal.before-conversion`, "");
  await writeStoreUpgrade(config, { state: "converting", at, setup: false });

  started.push(config);
  await ensureDaemon({ config, env });
  const { files } = await controlRequest<{ files: { path: string }[] }>(config, "/control/folio/list", { view: "all" });
  expect(files.map(file => file.path)).toEqual([path]);
  let record = await readStoreUpgrade(config);
  for (let attempt = 0; record?.state !== "done" && attempt < 50; attempt++) { await Bun.sleep(100); record = await readStoreUpgrade(config); }
  expect(record).toMatchObject({ state: "done", backup: join(root, (await backups(root))[0]!) });
  expect(record?.state === "done" && record.report).toEqual(expect.arrayContaining([
    "Conversion cleanup left tether.sqlite-wal.before-conversion.", "Conversion cleanup left tether.sqlite.before-conversion."]));
});

test("an older store in WAL mode whose WAL is missing converts at the start instead of being refused", async () => {
  const { config, path, env } = await oldStore();
  const database = join(config.configDir, "tether.sqlite");
  const db = new Database(database);
  db.exec("PRAGMA journal_mode=WAL");
  db.close();
  for (const suffix of ["-wal", "-shm"]) await rm(database + suffix, { force: true });
  started.push(config);
  await ensureDaemon({ config, env });
  expect(olderStoreFormat(config)).toBeNull();
  const { files } = await controlRequest<{ files: { path: string }[] }>(config, "/control/folio/list", { view: "all" });
  expect(files.map(file => file.path)).toEqual([path]);
});
