import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { PrivateStore } from "../src/storage/private-store";
import { addFormatFour, addFormatThree, createSchema, STORE_FORMAT } from "../src/storage/schema";
import { formatTwoSchema } from "../scripts/convert-store";
import { backupState, restoreState } from "../src/cli/backup";
import { profileCommandPrefix, resolveConfig } from "../src/server/config";
import { HostTurns } from "../src/server/host-turns";
import { ViewStore } from "../src/server/view-store";
import { startDaemon } from "../src/server/server";

const roots: string[] = [];
afterEach(async () => { delete process.env.TETHER_INSTALL_ROOT; await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });
async function root(): Promise<string> { const path = await realpath(await mkdtemp("/tmp/tether-store-format-")); roots.push(path); return path; }
const checkout = resolve(import.meta.dir, "..");

/** A store as every release before the rebuild left it: tables, format 0. */
function oldStore(path: string): void {
  const db = new Database(path, { create: true });
  db.exec("CREATE TABLE documents (id TEXT PRIMARY KEY, path TEXT NOT NULL UNIQUE); CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  db.close();
}

/** A store as the first rebuild (format 2) left it, from its frozen schema. */
function formatTwoStore(path: string): void {
  const db = new Database(path, { create: true });
  db.exec(formatTwoSchema);
  db.exec("PRAGMA user_version = 2");
  db.close();
}

/** A store as the second rebuild (format 3) left it. */
function formatThreeStore(path: string): void {
  const db = new Database(path, { create: true });
  db.exec(formatTwoSchema);
  addFormatThree(db);
  db.exec("PRAGMA user_version = 3");
  db.close();
}

/** Each table and index a store defines, as the conversion compares them. */
function definitions(db: Database): Record<string, string> {
  return Object.fromEntries((db.query("SELECT type, name, sql FROM sqlite_master WHERE name NOT GLOB 'sqlite_*'").all() as Array<{ type: string; name: string; sql: string | null }>)
    .map(({ type, name, sql }) => [`${type} ${name}`, (sql ?? "").replace(/\s+/g, " ").trim()]));
}

test("format 4 is format 2 plus the additions of 3 and 4: an edit to an earlier table needs a new format", () => {
  const converted = new Database(":memory:"), created = new Database(":memory:");
  converted.exec(formatTwoSchema); addFormatThree(converted); addFormatFour(converted); createSchema(created);
  expect(definitions(converted)).toEqual(definitions(created));
  converted.close(); created.close();
});

test("a new store is created in the current format with its library and machine identities", async () => {
  const path = join(await root(), "config", "tether.sqlite");
  const store = new PrivateStore(path);
  expect((store.db.query("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(STORE_FORMAT);
  expect(store.machines.get(store.localMachineId)).toBeDefined();
  expect(store.db.query("SELECT key FROM settings ORDER BY key").all()).toEqual([{ key: "identity_revision" }, { key: "library_id" }, { key: "local_machine_id" }]);
  const machine = store.localMachineId; store.close();
  const reopened = new PrivateStore(path);
  expect(reopened.localMachineId).toBe(machine);
  reopened.close();
});

test("a store from before the rebuild is refused with the one command that converts it", async () => {
  const config = resolveConfig({ configDir: join(await root(), "it's config") });
  await mkdir(config.configDir);
  oldStore(join(config.configDir, "tether.sqlite"));
  const prefix = profileCommandPrefix(config);
  expect(() => new PrivateStore(join(config.configDir, "tether.sqlite"), config)).toThrow(
    `This Tether data comes from an earlier version and needs a one-time conversion. Starting Tether converts it; to convert it by hand, run:\n${prefix}bun '${checkout}/scripts/convert-store.ts' --config '${config.configDir.replace("'", "'\\''")}'`);
  process.env.TETHER_INSTALL_ROOT = "/Applications/Tether/0.2.0";
  expect(() => new PrivateStore(join(config.configDir, "tether.sqlite"), config)).toThrow(
    `run:\n${prefix}'/Applications/Tether/0.2.0/runtime/bun' '/Applications/Tether/0.2.0/lib/convert-store.js' --config '${config.configDir.replace("'", "'\\''")}'`);
});

test("a store from the first rebuild is refused with the same command", async () => {
  const config = resolveConfig({ configDir: join(await root(), "config") });
  await mkdir(config.configDir);
  formatTwoStore(join(config.configDir, "tether.sqlite"));
  expect(() => new PrivateStore(join(config.configDir, "tether.sqlite"), config)).toThrow(
    `This Tether data comes from an earlier version and needs a one-time conversion. Starting Tether converts it; to convert it by hand, run:\n${profileCommandPrefix(config)}bun '${checkout}/scripts/convert-store.ts' --config '${config.configDir}'`);
});

test("a store and a backup from the second rebuild are refused with the command that converts them", async () => {
  const directory = await root();
  const config = resolveConfig({ profile: "store-format", configDir: join(directory, "config"), runtimeDir: join(directory, "runtime") });
  await mkdir(config.configDir, { recursive: true });
  formatThreeStore(join(config.configDir, "tether.sqlite"));
  const command = `${profileCommandPrefix(config)}bun '${checkout}/scripts/convert-store.ts' --config '${config.configDir}'`;
  expect(() => new PrivateStore(join(config.configDir, "tether.sqlite"), config)).toThrow(`needs a one-time conversion. Starting Tether converts it; to convert it by hand, run:\n${command}`);
  await expect(backupState(config, join(directory, "refused"))).rejects.toThrow(`needs a one-time conversion. Starting Tether converts it; to convert it by hand, run:\n${command}`);
  const backup = join(directory, "second-rebuild-backup");
  await mkdir(backup);
  const bytes = await Bun.file(join(config.configDir, "tether.sqlite")).bytes();
  await writeFile(join(backup, "tether.sqlite"), bytes);
  await writeFile(join(backup, "manifest.json"), JSON.stringify({ format: "tether-backup-v2", files: { "tether.sqlite": new Bun.CryptoHasher("sha256").update(bytes).digest("hex") } }));
  await expect(restoreState(backup, join(directory, "restored"))).rejects.toThrow(
    `This backup comes from an earlier version of Tether. Convert it, then restore the converted copy:\nbun '${checkout}/scripts/convert-store.ts' --backup '${backup}' --output '${backup}-converted'`);
});

test("a store in a later format is refused", async () => {
  const path = join(await root(), "tether.sqlite");
  const db = new Database(path, { create: true }); db.exec(`CREATE TABLE settings (key TEXT); PRAGMA user_version = ${STORE_FORMAT + 1}`); db.close();
  expect(() => new PrivateStore(path)).toThrow(`This Tether data has an unsupported format (${STORE_FORMAT + 1}).`);
});

test("the service does not start on a store from before the rebuild", async () => {
  const directory = await root();
  const config = resolveConfig({ profile: "store-format", configDir: join(directory, "config"), runtimeDir: join(directory, "runtime") });
  await mkdir(config.configDir, { recursive: true });
  oldStore(join(config.configDir, "tether.sqlite"));
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = probe.port!; await probe.stop(true);
  await expect(startDaemon({ config, port, web: () => new Response("reader") })).rejects.toMatchObject({ code: "store_needs_conversion" });
  // The listener binds before the store opens; the refusal releases it.
  Bun.serve({ hostname: "127.0.0.1", port, fetch: () => new Response() }).stop(true);
});

test("the service includes its non-default profile and actual runtime in the command", async () => {
  const directory = await root();
  const config = resolveConfig({ profile: "custom-runtime", configDir: join(directory, "data"), runtimeDir: join(directory, "runtime") });
  await mkdir(config.configDir);
  oldStore(join(config.configDir, "tether.sqlite"));
  const prefix = `env TETHER_PROFILE='custom-runtime' TETHER_CONFIG_DIR='${config.configDir}' TETHER_RUNTIME_DIR='${config.runtimeDir}' `;
  await expect(startDaemon({ config, web: () => new Response("reader") })).rejects.toThrow(
    `run:\n${prefix}bun '${checkout}/scripts/convert-store.ts' --config '${config.configDir}'`);
});

test("backup refuses an old store; restore refuses an old backup and round-trips a new one", async () => {
  const directory = await root();
  const config = resolveConfig({ profile: "store-format", configDir: join(directory, "config"), runtimeDir: join(directory, "runtime") });
  await mkdir(config.configDir, { recursive: true });
  oldStore(join(config.configDir, "tether.sqlite"));
  await expect(backupState(config, join(directory, "refused"))).rejects.toThrow(`needs a one-time conversion. Starting Tether converts it; to convert it by hand, run:\n${profileCommandPrefix(config)}bun '${checkout}/scripts/convert-store.ts' --config '${config.configDir}'`);

  const old = join(directory, "old-backup");
  await mkdir(old);
  await writeFile(join(old, "manifest.json"), JSON.stringify({ format: "tether-backup-v1", files: { "tether.sqlite": "0".repeat(64) } }));
  await expect(restoreState(old, join(directory, "restored-old"))).rejects.toThrow(
    `This backup comes from an earlier version of Tether. Convert it, then restore the converted copy:\nbun '${checkout}/scripts/convert-store.ts' --backup '${old}' --output '${old}-converted'`);

  // A backup that the first rebuild's `tether backup` wrote holds a format-2 store.
  await rm(join(config.configDir, "tether.sqlite"));
  formatTwoStore(join(config.configDir, "tether.sqlite"));
  await expect(backupState(config, join(directory, "refused-2"))).rejects.toThrow("needs a one-time conversion");
  const firstRebuild = join(directory, "first-rebuild-backup");
  await mkdir(firstRebuild);
  const bytes = await Bun.file(join(config.configDir, "tether.sqlite")).bytes();
  await writeFile(join(firstRebuild, "tether.sqlite"), bytes);
  await writeFile(join(firstRebuild, "manifest.json"), JSON.stringify({ format: "tether-backup-v2", files: { "tether.sqlite": new Bun.CryptoHasher("sha256").update(bytes).digest("hex") } }));
  await expect(restoreState(firstRebuild, join(directory, "restored-2"))).rejects.toThrow(
    `This backup comes from an earlier version of Tether. Convert it, then restore the converted copy:\nbun '${checkout}/scripts/convert-store.ts' --backup '${firstRebuild}' --output '${firstRebuild}-converted'`);

  await rm(join(config.configDir, "tether.sqlite"));
  const store = new PrivateStore(join(config.configDir, "tether.sqlite"));
  const documentId = store.ensureDocument("/notes/a.md").id; store.close();
  await writeFile(join(config.configDir, "recent-files.json"), "[]");
  const backup = await backupState(config, join(directory, "backup"));
  expect(backup.files).toBe(1);
  const restored = await restoreState(backup.directory, join(directory, "restored"));
  expect(restored.files).toBe(1);
  const reopened = new PrivateStore(join(restored.directory, "tether.sqlite"));
  expect(reopened.documentById(documentId)?.path).toBe("/notes/a.md");
  reopened.close();
});

test("registrations, endpoints and views written as the conversion writes them are read by their stores", () => {
  const store = new PrivateStore();
  const hosted = store.ensureDocument("/notes/hosted.md"), waiting = store.ensureDocument("/notes/waiting.md");
  store.db.exec(`INSERT INTO endpoints(participant_id,receiver_id,host_id,owner) VALUES ('role-1','paseo:session','paseo-daemon','local');
    INSERT INTO registrations(document_id,participant_id,label) VALUES ('${hosted.id}','role-1','Reviewer'),('${waiting.id}','terminal-agent',NULL);
    INSERT INTO reader_views(id,kind,document_id,verifier,created_at) VALUES ('view','document','${hosted.id}','',1),('folio','folio',NULL,'',2);`);
  // A converted turn-wait registration has no host endpoint: it is pulled from the terminal host.
  expect(new HostTurns(store.db).subscriptions()).toEqual([{ documentId: hosted.id, path: "/notes/hosted.md", machineId: store.localMachineId,
    agentId: "role-1", recipientId: "paseo:session", hostId: "paseo-daemon", owner: "local" },
  { documentId: waiting.id, path: "/notes/waiting.md", machineId: store.localMachineId, agentId: "terminal-agent", recipientId: "terminal-agent",
    hostId: "tether:terminal", owner: "local" }]);
  expect(store.identities.signingId("paseo:session")).toBe("role-1");
  const views = new ViewStore(store.db);
  expect(views.get("view")).toMatchObject({ kind: "document", documentId: hosted.id, path: "/notes/hosted.md" });
  expect(views.get("folio")).toMatchObject({ kind: "folio", documentId: null, path: null });
  store.db.query("UPDATE documents SET path='/notes/moved.md', location_version=location_version+1 WHERE id=?").run(hosted.id);
  expect(views.get("view")?.path).toBe("/notes/moved.md");
  expect(new HostTurns(store.db).subscriptions()[0]?.path).toBe("/notes/moved.md");
  store.close();
});

