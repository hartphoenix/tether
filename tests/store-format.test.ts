import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { PrivateStore } from "../src/storage/private-store";
import { STORE_FORMAT } from "../src/storage/schema";
import { backupState, restoreState } from "../src/cli/backup";
import { profileCommandPrefix, resolveConfig } from "../src/server/config";
import { HostTurns } from "../src/server/host-turns";
import { TurnStore } from "../src/server/turn-store";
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
    `This Tether data comes from an earlier version and needs a one-time conversion. Run:\n${prefix}bun '${checkout}/scripts/convert-store.ts' --config '${config.configDir.replace("'", "'\\''")}'`);
  process.env.TETHER_INSTALL_ROOT = "/Applications/Tether/0.2.0";
  expect(() => new PrivateStore(join(config.configDir, "tether.sqlite"), config)).toThrow(
    `Run:\n${prefix}'/Applications/Tether/0.2.0/runtime/bun' '/Applications/Tether/0.2.0/lib/convert-store.js' --config '${config.configDir.replace("'", "'\\''")}'`);
});

test("a store in another format is refused", async () => {
  const path = join(await root(), "tether.sqlite");
  const db = new Database(path, { create: true }); db.exec("CREATE TABLE settings (key TEXT); PRAGMA user_version = 3"); db.close();
  expect(() => new PrivateStore(path)).toThrow("This Tether data has an unsupported format (3).");
});

test("the service does not start on a store from before the rebuild", async () => {
  const directory = await root();
  const config = resolveConfig({ profile: "store-format", configDir: join(directory, "config"), runtimeDir: join(directory, "runtime") });
  await mkdir(config.configDir, { recursive: true });
  oldStore(join(config.configDir, "tether.sqlite"));
  await expect(startDaemon({ config, web: () => new Response("reader") })).rejects.toMatchObject({ code: "store_needs_conversion" });
});

test("the service includes its non-default profile and actual runtime in the command", async () => {
  const directory = await root();
  const config = resolveConfig({ profile: "custom-runtime", configDir: join(directory, "data"), runtimeDir: join(directory, "runtime") });
  await mkdir(config.configDir);
  oldStore(join(config.configDir, "tether.sqlite"));
  const prefix = `env TETHER_PROFILE='custom-runtime' TETHER_CONFIG_DIR='${config.configDir}' TETHER_RUNTIME_DIR='${config.runtimeDir}' `;
  await expect(startDaemon({ config, web: () => new Response("reader") })).rejects.toThrow(
    `Run:\n${prefix}bun '${checkout}/scripts/convert-store.ts' --config '${config.configDir}'`);
});

test("backup refuses an old store; restore refuses an old backup and round-trips a new one", async () => {
  const directory = await root();
  const config = resolveConfig({ profile: "store-format", configDir: join(directory, "config"), runtimeDir: join(directory, "runtime") });
  await mkdir(config.configDir, { recursive: true });
  oldStore(join(config.configDir, "tether.sqlite"));
  await expect(backupState(config, join(directory, "refused"))).rejects.toThrow(`needs a one-time conversion. Run:\n${profileCommandPrefix(config)}bun '${checkout}/scripts/convert-store.ts' --config '${config.configDir}'`);

  const old = join(directory, "old-backup");
  await mkdir(old);
  await writeFile(join(old, "manifest.json"), JSON.stringify({ format: "tether-backup-v1", files: { "tether.sqlite": "0".repeat(64) } }));
  await expect(restoreState(old, join(directory, "restored-old"))).rejects.toThrow(
    `This backup comes from an earlier version of Tether. Convert it, then restore the converted copy:\nbun '${checkout}/scripts/convert-store.ts' --backup '${old}' --output '${old}-converted'`);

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
  expect(new HostTurns(store.db).subscriptions()).toEqual([{ documentId: hosted.id, path: "/notes/hosted.md", machineId: store.localMachineId,
    agentId: "role-1", recipientId: "paseo:session", hostId: "paseo-daemon", owner: "local", label: "Reviewer", behavior: "steer" }]);
  expect(store.identities.signingId("paseo:session")).toBe("role-1");
  expect(new TurnStore(store.db).restore()).toEqual([{ documentId: waiting.id, agentId: "terminal-agent", state: "ready" }]);
  const views = new ViewStore(store.db);
  expect(views.get("view")).toMatchObject({ kind: "document", documentId: hosted.id, path: "/notes/hosted.md" });
  expect(views.get("folio")).toMatchObject({ kind: "folio", documentId: null, path: null });
  store.db.query("UPDATE documents SET path='/notes/moved.md', location_version=location_version+1 WHERE id=?").run(hosted.id);
  expect(views.get("view")?.path).toBe("/notes/moved.md");
  expect(new HostTurns(store.db).subscriptions()[0]?.path).toBe("/notes/moved.md");
  store.close();
});

test("a turn-wait unregister never removes a host-delivered registration", () => {
  const store = new PrivateStore();
  const document = store.ensureDocument("/notes/a.md");
  const turns = new TurnStore(store.db), hosts = new HostTurns(store.db);
  hosts.register({ documentId: document.id, path: document.path, machineId: document.machine_id, agentId: "agent", hostId: "paseo-daemon", owner: "local", behavior: "steer" });
  turns.remove(document.id, "agent");
  expect(hosts.subscriptions()).toHaveLength(1);
  hosts.unregister(document.id, "agent");
  turns.save({ documentId: document.id, agentId: "waiter", state: "ready" });
  expect(turns.restore()).toEqual([{ documentId: document.id, agentId: "waiter", state: "ready" }]);
  turns.remove(document.id, "waiter");
  expect(turns.restore()).toEqual([]);
  // A participant whose last host registration went now waits; its registration persists.
  turns.save({ documentId: document.id, agentId: "agent", state: "ready" });
  expect(turns.restore()).toEqual([{ documentId: document.id, agentId: "agent", state: "ready" }]);
  expect(hosts.subscriptions()).toEqual([]);
  // A participant with a host registration elsewhere: the new registration persists and is host-delivered.
  const other = store.ensureDocument("/notes/b.md");
  turns.remove(document.id, "agent");
  hosts.register({ documentId: other.id, path: other.path, machineId: other.machine_id, agentId: "agent", hostId: "paseo-daemon", owner: "local", behavior: "steer" });
  turns.save({ documentId: document.id, agentId: "agent", state: "ready", signalId: "turn-signal" });
  expect(hosts.subscriptions().map(s => s.documentId).sort()).toEqual([document.id, other.id].sort());
  turns.save({ documentId: other.id, agentId: "agent", state: "ready", signalId: "turn-signal" });
  expect(hosts.subscriptions().every(s => s.signalId === undefined)).toBe(true);
  store.close();
});
