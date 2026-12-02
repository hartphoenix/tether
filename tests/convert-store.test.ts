import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { compareCounts, formatTwoSchema } from "../scripts/convert-store";
import { acquireStartupLock, resolveConfig } from "../src/server/config";
import { startDaemon } from "../src/server/server";
import { macAccountCheck } from "./mac-account";
import { StoreNeedsConversionError } from "../src/storage/conversion";
import { STORE_FORMAT } from "../src/storage/schema";
import { PrivateStore } from "../src/storage/private-store";
import { restoreState } from "../src/cli/backup";

const roots: string[] = [];
const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const machine = "4ba3dd8b-ef55-4b01-9774-0715623bdf74";
const checkout = join(import.meta.dir, "..");
const files = {
  "preferences.json": "{}\n",
  "launch.json": "{}\n",
  "updates.json": "{}\n",
  "documents/sample.md": "# Managed file\r\n",
  "shared-profile.json": "{}\n",
  "owner-passkey.json": "{}\n",
  "authority-transfer.json": "{}\n",
};

afterEach(async () => {
  for (const path of roots.splice(0)) await rm(path, { recursive: true, force: true });
});

function profileEnv(root: string, configDir = join(root, "config")) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(PASEO_|CMUX_|WAVETERM|TETHER_(?!SUPPRESS_BROWSER$))/.test(key)));
  return { ...env, HOME: join(root, "home"), TETHER_PROFILE: "convert-test", TETHER_CONFIG_DIR: configDir,
    TETHER_RUNTIME_DIR: join(root, "runtime") };
}

function run(root: string, configDir: string, entry: string, ...args: string[]) {
  const result = Bun.spawnSync([process.execPath, entry, ...args], { cwd: checkout, env: profileEnv(root, configDir) });
  return { exit: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
}

function conversionProcess(root: string, args: string[], options: { preload?: string; omitRuntime?: boolean; runtimeDir?: string } = {}) {
  const env: NodeJS.ProcessEnv = profileEnv(root);
  if (options.omitRuntime) delete env.TETHER_RUNTIME_DIR;
  if (options.runtimeDir) env.TETHER_RUNTIME_DIR = options.runtimeDir;
  const preload = options.preload ? ["--preload", options.preload] : [];
  return Bun.spawnSync([process.execPath, ...preload, "scripts/convert-store.ts", ...args], { cwd: checkout, env });
}

function convert(root: string, ...args: string[]) {
  const result = conversionProcess(root, args);
  expect(result.stderr.toString()).toBe("");
  return { exit: result.exitCode, ...JSON.parse(result.stdout.toString()) };
}

async function inject(root: string, script: string) {
  const path = join(root, "preload.ts");
  await writeFile(path, script);
  return path;
}

/** Leave `sql` only in the WAL, as a writer that never closed its connection does. */
async function uncheckpointedWrite(root: string, source: string, sql: string, { keepIndex = false } = {}) {
  const path = join(root, "wal-writer.ts");
  await writeFile(path, `import { Database } from "bun:sqlite";
const database = new Database(process.argv[2]);
database.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;");
database.exec(process.argv[3]);
process.kill(process.pid, "SIGKILL");`);
  const result = Bun.spawnSync([process.execPath, path, join(source, "tether.sqlite"), sql]);
  expect(result.stderr.toString()).toBe("");
  expect(result.signalCode).toBe("SIGKILL");
  if (!keepIndex) await rm(join(source, "tether.sqlite-shm"));
}

async function writeManifest(dir: string, format = "tether-backup-v1") {
  const names = [...new Bun.Glob("**/*").scanSync({ cwd: dir })].filter(name => name !== "manifest.json");
  const pairs = await Promise.all(names.map(async name => [name, hash(await readFile(join(dir, name)))]));
  await writeFile(join(dir, "manifest.json"), JSON.stringify({ format, files: Object.fromEntries(pairs) }));
}

async function verifyManifest(dir: string, format: string) {
  const manifest = await Bun.file(join(dir, "manifest.json")).json() as { format: string; files: Record<string, string> };
  expect(manifest.format).toBe(format);
  for (const [name, checksum] of Object.entries(manifest.files)) expect(hash(await readFile(join(dir, name)))).toBe(checksum);
  return Object.keys(manifest.files).sort();
}

async function fixture(ref: "39b73a2" | "v0.1.5" = "39b73a2") {
  const root = await realpath(await mkdtemp("/tmp/tether-convert-test-"));
  roots.push(root);
  const source = join(root, "source"), output = join(root, "output");
  const path = join(root, "test.md"), archived = join(root, "archived.md");
  await mkdir(join(source, "documents"), { recursive: true });
  await mkdir(join(root, "home"));
  await writeFile(path, "# Fixture\n\nA passage.\n");
  await writeFile(archived, "# Archived\n");
  for (const [name, bytes] of Object.entries(files)) await writeFile(join(source, name), bytes);
  await writeFile(join(source, "recent-files.json"), JSON.stringify([{ path, createdAt: 6 }, { path: join(root, "recent.md"), createdAt: 7 }]));

  const db = new Database(join(source, "tether.sqlite"));
  try {
    db.exec(await Bun.file(join(import.meta.dir, "fixtures/stores", ref + ".sql")).text());
    const modern = ref === "39b73a2";
    const add = db.query("INSERT INTO documents(id,path,added_at,opened_at,active,pinned,archived_at) VALUES (?,?,1,?,?,?,?)");
    add.run("a", path, 3, 1, 1, null);
    if (modern) add.run("b", archived, 2, 0, 0, 2);
    const info = await lstat(path, { bigint: true });
    db.query("INSERT INTO document_moves VALUES ('move','a',?,?,?,?)")
      .run(join(root, "before-move.md"), path, info.dev, info.ino);
    const createdAt = "2026-01-01T00:00:00.000Z", actor = "human";
    const anchor = { exact: "A passage.", prefix: "", suffix: "", projectionStart: 9, projectionEnd: 19, bodyRevision: "revision" };
    const events = [
      { type: "comment", id: "thread-a", seq: 1, body: "Comment", anchor },
      { type: "resolve", id: "resolve-a", threadId: "thread-a", seq: 2 },
      { type: "comment", id: "thread-b", seq: 3, body: "Other comment", anchor },
      { type: "resolve", id: "resolve-b", threadId: "thread-b", seq: 4 },
      { type: "reopen", id: "reopen-b", threadId: "thread-b", seq: 5 },
    ];
    const eventRow = db.query("INSERT INTO annotation_events(document_id,seq,id,type,actor,created_at,thread_id,body,anchor_json,payload_json) VALUES ('a',?,?,?,?,?,?,?,?,?)");
    for (const event of events) eventRow.run(event.seq, event.id, event.type, actor, createdAt, event.threadId ?? null,
      event.body ?? null, event.anchor ? JSON.stringify(event.anchor) : null, JSON.stringify({ ...event, actor, createdAt }));
    db.exec(`
      INSERT INTO observation_clock VALUES (1,4);
      INSERT INTO review_observations VALUES ('cursor','a','consumer',1,'revision',1,0);
      INSERT INTO acknowledgements VALUES ('a','consumer','human','cursor',1,'revision',1,0);
      INSERT INTO mutations VALUES ('a','op','hash','{}',1);
      INSERT INTO visual_evidence VALUES ('a','image',X'00FF');
      INSERT INTO reader_state VALUES ('a','consumer','{}',1);
      INSERT INTO agent_continuations VALUES ('continuation','a','{}',1);
      INSERT INTO reader_views(id,kind,path,verifier,created_at) VALUES
        ('folio','folio',NULL,'',1),('dropped','document','/nonexistent-c2.md','',1);
      INSERT INTO reader_drafts VALUES ('carried','draft','revision',1,1),('dropped','draft','revision',2,2);
      INSERT INTO reader_positions VALUES ('carried',3),('dropped',4);
      INSERT INTO reader_zoom VALUES ('carried',1.1),('dropped',1.2);
      INSERT INTO chat_drafts VALUES ('scope','draft','{}',1);
      INSERT INTO chat_submissions VALUES ('scope','submission','{}');
      INSERT INTO chat_deleted VALUES ('scope');
      INSERT INTO chat_probe_drafts VALUES ('scope','probe','quote','feedback',1);
      INSERT INTO chat_probe_submissions VALUES ('scope','probe','{}');
      INSERT INTO package_import_receipts VALUES ('receipt','/old.md','a',1);
    `);
    db.query("INSERT INTO reader_views(id,kind,path,verifier,created_at) VALUES ('carried','document',?,'',1)").run(path);
    if (modern) {
      db.query("UPDATE documents SET machine_id=?").run(machine);
      db.query("INSERT INTO settings VALUES ('local_machine_id',?)").run(machine);
      db.query("INSERT INTO file_machines VALUES (?,'Test Mac','test mac',0)").run(machine);
      db.exec(`
        INSERT INTO settings VALUES ('library_id','library'),('identity_revision','17'),
          ('archive_retention','{"mode":"forever"}'),('folio_filters','[]'),('folio_recents_imported','1');
        INSERT INTO body_revisions VALUES (1,'a','revision',NULL,NULL,1,'Body',NULL,1);
        INSERT INTO body_reviews VALUES ('a',1);
        INSERT INTO document_body_activity VALUES ('a',1);
        INSERT INTO document_seen VALUES ('a','revision',1,2);
        INSERT INTO identities VALUES ('role','Role','human','agent',2,'agent',1,2);
        INSERT INTO retired_role_sessions VALUES ('retired');
        INSERT INTO role_receivers VALUES ('role','receiver');
        INSERT INTO reader_table_layouts VALUES ('carried','{}'),('dropped','{}');
        INSERT INTO host_turn_subscriptions VALUES
          ('first','{"documentId":"a","agentId":"role","label":"Host wins","hostId":"latest","owner":"local","recipientId":"receiver"}'),
          ('second','{"documentId":"b","agentId":"role","label":"Older host","hostId":"older","owner":"other","recipientId":"older"}'),
          ('other-role','{"documentId":"a","agentId":"other-role","hostId":"latest","owner":"local","recipientId":"receiver"}'),
          ('missing','{"documentId":"missing","agentId":"lost","hostId":"latest","owner":"local"}');
        INSERT INTO host_turn_signals VALUES ('unfinished','op','{"state":"accepted"}'),
          ('finished','op2','{"state":"completed"}');
        INSERT INTO host_turn_behaviors VALUES ('role','queue');
        INSERT INTO host_turn_meta VALUES (1,7);
        INSERT INTO turn_signals VALUES ('old-receipt','{"state":"working"}');
        INSERT INTO turn_handoffs VALUES ('handoff',5,'{}');
        INSERT INTO chat_local_batches VALUES ('scope','batch','{}');
        INSERT INTO chat_removed_drafts VALUES ('scope','draft');
        INSERT INTO chat_accepted_drafts VALUES ('scope','draft');
        CREATE TABLE chat_view_sends(scope TEXT NOT NULL,id TEXT NOT NULL,payload TEXT NOT NULL,PRIMARY KEY(scope,id));
        CREATE TABLE chat_accepted_versions(scope TEXT NOT NULL,version TEXT NOT NULL,message_id TEXT NOT NULL,PRIMARY KEY(scope,version));
        INSERT INTO chat_view_sends VALUES ('scope','send','{}');
        INSERT INTO chat_accepted_versions VALUES ('scope','version','message');
        INSERT INTO owner_password VALUES (1,'fixture',0,0);
        INSERT INTO setup_attempts(id,answers,created_at,expires_at,phase) VALUES ('setup','{}',1,2,'start');
        INSERT INTO shared_state VALUES ('enabled','true');
        INSERT INTO shared_clients(id,name,kind,token_hash,created_at,expires_at) VALUES ('client','Client','agent','synthetic-hash',1,2);
        INSERT INTO ceremonies VALUES ('namespace','ceremony','{}');
      `);
      const addRegistration = db.query("INSERT INTO turn_registrations VALUES (?, 'role', ?)");
      addRegistration.run(path, '{"label":"Duplicate","state":"queued"}');
      addRegistration.run(archived, '{"label":"Duplicate on archive","state":"ready"}');
      db.query("INSERT INTO turn_registrations VALUES (?,'waiting','{\"state\":\"ready\"}')").run(path);
      // "hybrid" is hosted on the archive and registered for turn wait on a.
      db.query("INSERT INTO host_turn_subscriptions VALUES ('hybrid','{\"documentId\":\"b\",\"agentId\":\"hybrid\",\"hostId\":\"latest\",\"owner\":\"local\"}')").run();
      db.query("INSERT INTO turn_registrations VALUES (?,'hybrid','{\"state\":\"ready\"}')").run(path);
    }
  } finally { db.close(); }
  await writeManifest(source);
  return { root, source, output, path, archived };
}

test("converts the current old store, preserving data and mapping views, registrations and endpoints", async () => {
  const { root, source, output } = await fixture();
  const report = convert(root, "--backup", source, "--output", output);
  expect(report).toMatchObject({ exit: 0, ok: true, backup: null, counts: {
    "rows.documents": { before: 2, after: 2 }, "threads.a": { before: 2, after: 2 },
    "folio.pinned": { before: 1, after: 1 }, registrations: { before: 6, after: 6 },
    "viewChildren.reader_drafts": { before: 1, after: 1 },
  } });
  for (const pair of Object.values(report.counts)) {
    const { before, after } = pair as { before: unknown; after: unknown };
    expect(before).toEqual(after);
  }
  expect(report.notes).toEqual([
    "Dropped settings key folio_recents_imported.",
    "Reader views not carried (no matching document): 1.",
    "Registrations not carried (no document): 1.",
    "Duplicate registrations merged (host subscription won): 2.",
    "Subscriptions whose host, owner or recipient differed from the endpoint chosen: 2.",
    "Receivers left NULL because another participant held them: 1.",
    "Turn registrations made host-delivered: 1.",
    "Go presses unfinished at conversion: 2.",
  ]);
  const carried = ["documents/sample.md", "launch.json", "preferences.json", "tether.sqlite", "updates.json"];
  expect(await verifyManifest(output, "tether-backup-v2")).toEqual(carried);
  expect([...new Bun.Glob("**/*").scanSync({ cwd: output })].sort()).toEqual([...carried, "manifest.json"].sort());
  for (const name of carried.filter(name => name !== "tether.sqlite")) {
    expect(await readFile(join(output, name))).toEqual(await readFile(join(source, name)));
  }
  const db = new Database(join(output, "tether.sqlite"), { readonly: true });
  try {
    expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: STORE_FORMAT });
    expect(db.query("SELECT id,document_id FROM reader_views ORDER BY id").all()).toEqual([
      { id: "carried", document_id: "a" }, { id: "folio", document_id: null },
    ]);
    for (const table of ["reader_drafts", "reader_positions", "reader_table_layouts", "reader_zoom"]) {
      expect(db.query(`SELECT view_id FROM ${table}`).all()).toEqual([{ view_id: "carried" }]);
    }
    expect(db.query("SELECT label,invitation_id,availability FROM registrations WHERE document_id='a' AND participant_id='role'").all())
      .toEqual([{ label: "Host wins", invitation_id: null, availability: null }]);
    expect(db.query("SELECT receiver_id,host_id,owner FROM endpoints WHERE participant_id='role'").get())
      .toEqual({ receiver_id: "receiver", host_id: "latest", owner: "local" });
    expect(db.query("SELECT * FROM package_import_receipts").get()).toEqual({ fingerprint: "receipt", document_id: "a", created_at: 1 });
    expect(db.query("SELECT key FROM settings ORDER BY key").values().flat())
      .toEqual(["archive_retention", "folio_filters", "identity_revision", "library_id", "local_machine_id"]);
    expect(db.query("SELECT observation_order FROM acknowledgements").get()).toEqual({ observation_order: 1 });
  } finally { db.close(); }
});

test("converts 0.1.5, minting local identity and importing only new recents", async () => {
  const { root, source, output, path } = await fixture("v0.1.5");
  const report = convert(root, "--backup", source, "--output", output);
  expect(report).toMatchObject({ exit: 0, ok: true, counts: { "rows.documents": { before: 2, after: 2 } } });
  expect(report.notes).toContain("Recent-files entries imported: 1, skipped: 1.");
  const db = new Database(join(output, "tether.sqlite"), { readonly: true });
  try {
    const row = db.query("SELECT value FROM settings WHERE key='local_machine_id'").get() as { value: string };
    expect(row.value).toMatch(/^[a-f0-9-]{36}$/);
    expect(db.query("SELECT machine_id,path,location_version FROM documents ORDER BY opened_at").all()).toEqual([
      { machine_id: row.value, path, location_version: 1 },
      { machine_id: row.value, path: join(root, "recent.md"), location_version: 1 },
    ]);
    expect(db.query("SELECT id FROM file_machines").all()).toEqual([{ id: row.value }]);
  } finally { db.close(); }
});

test("doctor reports the conversion command first for a 0.1.5 store and leaves its bytes unchanged", async () => {
  const { root, source, output } = await fixture("v0.1.5");
  const database = join(source, "tether.sqlite");
  const bytes = await readFile(database);
  const legacy = run(root, source, "src/cli/main.ts", "doctor");
  const config = resolveConfig({ profile: "convert-test", configDir: source, runtimeDir: join(root, "runtime") });
  expect(legacy.exit, legacy.stderr).toBe(0);
  const data = JSON.parse(legacy.stdout).data;
  expect(data.storeNeedsConversion).toBe(true);
  expect(data.report[0]).toBe(new StoreNeedsConversionError({ config }).message);
  expect(await readFile(database)).toEqual(bytes);

  expect(convert(root, "--backup", source, "--output", output).exit).toBe(0);
  const current = run(root, output, "src/cli/main.ts", "doctor");
  expect(current.exit, current.stderr).toBe(0);
  expect(JSON.parse(current.stdout).data).not.toHaveProperty("storeNeedsConversion");
});

test("doctor sees a legacy schema in the WAL without changing the database or WAL bytes", async () => {
  const root = await realpath(await mkdtemp("/tmp/tether-convert-test-"));
  roots.push(root);
  const configDir = join(root, "config");
  await mkdir(configDir);
  await mkdir(join(root, "home"));
  const schema = await readFile(join(import.meta.dir, "fixtures/stores/v0.1.5.sql"), "utf8");
  // The schema exists only in the uncheckpointed WAL, with no shared-memory index.
  await uncheckpointedWrite(root, configDir, schema);
  const database = join(configDir, "tether.sqlite"), wal = database + "-wal";
  expect(await readdir(configDir)).not.toContain("tether.sqlite-shm");
  const [databaseBytes, walBytes] = await Promise.all([readFile(database), readFile(wal)]);

  const doctor = run(root, configDir, "src/cli/main.ts", "doctor");
  expect(doctor.exit, doctor.stderr).toBe(0);
  expect(JSON.parse(doctor.stdout).data.storeNeedsConversion).toBe(true);
  expect(await readFile(database)).toEqual(databaseBytes);
  expect(await readFile(wal)).toEqual(walBytes);
});

test("reports all unknown schema names before creating an output or partial directory", async () => {
  const { root, source, output } = await fixture();
  const db = new Database(join(source, "tether.sqlite"));
  db.exec("CREATE TABLE extra (id TEXT); ALTER TABLE documents ADD COLUMN extra TEXT; INSERT INTO settings VALUES ('extra','1')");
  db.close();
  await writeManifest(source);
  expect(convert(root, "--backup", source, "--output", output)).toEqual({
    exit: 1, ok: false, error: "unknown_schema", unknown: ["column documents.extra", "settings key extra", "table extra"],
  });
  expect((await readdir(root)).some(name => name.startsWith("output"))).toBe(false);
});

test("refuses an existing output, a changed checksum, and an invalid manifest name", async () => {
  const { root, source, output } = await fixture();
  await mkdir(output);
  expect(convert(root, "--backup", source, "--output", output)).toMatchObject({ exit: 1, ok: false, error: "usage_output_exists" });
  expect(await readdir(output)).toEqual([]);
  const originalContents = await readdir(source);
  const alias = join(root, "alias");
  await symlink(source, alias);
  for (const nested of [source, join(source, "nested"), join(alias, "new-parent", "nested")]) {
    expect(convert(root, "--backup", source, "--output", nested)).toEqual({
      exit: 1, ok: false, error: "invalid_backup", message: "The output folder is inside the backup.",
    });
  }
  expect(await readdir(source)).toEqual(originalContents);
  await rm(output, { recursive: true });
  await writeFile(join(source, "launch.json"), "bad checksum");
  expect(convert(root, "--backup", source, "--output", output)).toMatchObject({ exit: 1, ok: false, error: "invalid_backup" });
  await writeManifest(source);
  const manifestPath = join(source, "manifest.json"), manifest = await Bun.file(manifestPath).json();
  manifest.files["../x"] = "0".repeat(64);
  await writeFile(manifestPath, JSON.stringify(manifest));
  expect(convert(root, "--backup", source, "--output", output)).toMatchObject({ exit: 1, ok: false, error: "invalid_backup" });
  expect((await readdir(root)).some(name => name.startsWith("output"))).toBe(false);
});

test("count comparison detects changed, missing and unexpected pairs", () => {
  expect(compareCounts({ a: 1, b: "hash", c: 3 }, { a: 2, b: "hash", d: 3 })).toEqual(["a", "c", "d"]);
  expect(compareCounts({ a: 1, b: "hash" }, { b: "hash", a: 1 })).toEqual([]);
});

test("identical backups give identical reports even when private IDs have to be minted", async () => {
  for (const ref of ["39b73a2", "v0.1.5"] as const) {
    const { root, source, output } = await fixture(ref);
    const first = convert(root, "--backup", source, "--output", output);
    const second = convert(root, "--backup", source, "--output", output + "-2");
    expect(first.exit).toBe(0);
    expect(first).toEqual({ ...second, output });
  }
});

test("live mode honors the startup lock and writes a verified v1 rollback backup before converting", async () => {
  const { root, source } = await fixture();
  await uncheckpointedWrite(root, source,
    `INSERT INTO documents(id,path,machine_id,added_at,opened_at) VALUES ('wal','/fixture/wal.md','${machine}',1,1)`);
  const config = resolveConfig({ profile: "convert-test", configDir: source, runtimeDir: join(root, "runtime") });
  const before = hash(await readFile(join(source, "tether.sqlite")));
  const lock = await acquireStartupLock(config);
  try {
    expect(convert(root, "--config", source)).toMatchObject({ exit: 1, ok: false, error: "service_running" });
    expect(hash(await readFile(join(source, "tether.sqlite")))).toBe(before);
    expect((await readdir(root)).some(name => name.startsWith("backup-before-conversion-"))).toBe(false);
  } finally { await lock.release(); }
  const report = convert(root, "--config", source);
  expect(report).toMatchObject({ exit: 0, ok: true, output: source });
  expect(report.backup).toMatch(new RegExp(`^${root}/backup-before-conversion-source-\\d+$`));
  await verifyManifest(report.backup, "tether-backup-v1");
  const snapshot = new Database(join(report.backup, "tether.sqlite"), { readonly: true });
  try { expect(snapshot.query("SELECT id FROM documents WHERE id='wal'").get()).toEqual({ id: "wal" }); }
  finally { snapshot.close(); }
  expect((await readdir(source)).sort()).toEqual(["documents", "launch.json", "manifest.json", "preferences.json", "tether.sqlite", "updates.json"]);
  const db = new Database(join(source, "tether.sqlite"), { readonly: true });
  try {
    expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: STORE_FORMAT });
    expect(db.query("SELECT id FROM documents WHERE id='wal'").get()).toEqual({ id: "wal" });
  } finally { db.close(); }
  expect(convert(root, "--config", source)).toMatchObject({ exit: 1, ok: false, error: "not_old_store" });
});

test("live mode converts a stopped 0.1.5 store that keeps its WAL and index, carrying rows held only in the WAL", async () => {
  // A 0.1.5 service stopped by `tether daemon stop` leaves both sidecars, with rows not yet in the main file.
  const { root, source } = await fixture("v0.1.5");
  await uncheckpointedWrite(root, source, `
    INSERT INTO documents(id,path,added_at,opened_at) VALUES ('wal','/fixture/wal.md',1,9);
    INSERT INTO annotation_events(document_id,seq,id,type,actor,created_at,payload_json)
      VALUES ('wal',1,'wal-thread','comment','human','2026-01-01T00:00:00.000Z','{"type":"comment","id":"wal-thread"}');`,
  { keepIndex: true });
  expect((await lstat(join(source, "tether.sqlite-wal"))).size).toBeGreaterThan(0);
  expect((await lstat(join(source, "tether.sqlite-shm"))).isFile()).toBe(true);
  const mainOnly = join(root, "main-only.sqlite");
  await writeFile(mainOnly, await readFile(join(source, "tether.sqlite")));
  const withoutWal = new Database(mainOnly);
  try { expect(withoutWal.query("SELECT id FROM documents WHERE id='wal'").get()).toBeNull(); }
  finally { withoutWal.close(); }

  const report = convert(root, "--config", source);
  expect(report).toMatchObject({ exit: 0, ok: true, counts: {
    "rows.documents": { before: 3, after: 3 }, "rows.annotation_events": { before: 6, after: 6 }, "threads.wal": { before: 1, after: 1 },
  } });
  expect(Object.entries(report.counts as Record<string, { before: unknown; after: unknown }>)
    .filter(([, pair]) => pair.before !== pair.after)).toEqual([]);
  expect(await readdir(source)).not.toContain("tether.sqlite-wal");
  expect(await readdir(source)).not.toContain("tether.sqlite-shm");
  for (const database of [join(report.backup, "tether.sqlite"), join(source, "tether.sqlite")]) {
    const db = new Database(database, { readonly: true });
    try {
      expect(db.query("SELECT path FROM documents WHERE id='wal'").get()).toEqual({ path: "/fixture/wal.md" });
      expect(db.query("SELECT id FROM annotation_events WHERE document_id='wal'").all()).toEqual([{ id: "wal-thread" }]);
    } finally { db.close(); }
  }
});

test("live schema refusal leaves an uncheckpointed store and its modes untouched", async () => {
  const { root, source } = await fixture();
  await chmod(source, 0o755);
  await uncheckpointedWrite(root, source, "CREATE TABLE extra (id TEXT)");
  const state = async () => {
    const entries = await readdir(source, { recursive: true });
    return Promise.all(["", ...entries.sort()].map(async name => {
      const path = join(source, name), info = await lstat(path);
      return [name, info.mode, info.isFile() ? hash(await readFile(path)) : null];
    }));
  };
  const before = await state();
  expect(convert(root, "--config", source)).toEqual({
    exit: 1, ok: false, error: "unknown_schema", unknown: ["table extra"],
  });
  expect(await state()).toEqual(before);
});

test("live mode requires the runtime for another config and refuses a late write", async () => {
  const { root, source } = await fixture();
  const alias = join(root, "store-alias");
  await symlink(source, alias);
  const initial = await readdir(source);
  for (const options of [{ omitRuntime: true }, { runtimeDir: source }, { runtimeDir: join(alias, "runtime") }]) {
    const unknown = conversionProcess(root, ["--config", source], options);
    expect(unknown.exitCode).toBe(1);
    expect(JSON.parse(unknown.stdout.toString())).toEqual({
      ok: false, error: "runtime_unknown", message: "Run the command exactly as Tether printed it.",
    });
  }
  expect(await readdir(source)).toEqual(initial);
  expect((await readdir(root)).some(name => name.startsWith("backup-before-conversion-"))).toBe(false);

  const config = resolveConfig({ profile: "other-runtime", configDir: source, runtimeDir: join(root, "other-runtime") });
  const lock = await acquireStartupLock(config, { runtimeOnly: true });
  try {
    const preload = await inject(root, `import * as fs from "node:fs";
import { mock } from "bun:test";
import { Database } from "bun:sqlite";
const mkdir = fs.mkdirSync;
let inserted = false;
mock.module("node:fs", () => ({ ...fs, mkdirSync(path, options) {
  if (!inserted && String(path).split("/").at(-1)?.startsWith("convert-")) {
    inserted = true;
    const db = new Database(${JSON.stringify(join(source, "tether.sqlite"))});
    try { db.exec("INSERT INTO documents(id,path,machine_id,added_at,opened_at) VALUES ('late','/fixture/late.md','m',1,1)"); }
    finally { db.close(); }
  }
  return mkdir(path, options);
}}));`);
    const result = conversionProcess(root, ["--config", source], { preload });
    expect(result.stderr.toString()).toBe("");
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stdout.toString())).toMatchObject({ ok: false, error: "source_changed" });
    const db = new Database(join(source, "tether.sqlite"), { readonly: true });
    try {
      expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: 0 });
      expect(db.query("SELECT id FROM documents WHERE id='late'").get()).toEqual({ id: "late" });
    } finally { db.close(); }
    expect((await readdir(source)).some(name => name.startsWith("convert-"))).toBe(false);
    const backup = (await readdir(root)).find(name => name.startsWith("backup-before-conversion-"));
    expect(backup).toBeDefined();
    await verifyManifest(join(root, backup!), "tether-backup-v1");
  } finally { await lock.release(); }
});

test("live conversion preserves a changed recent-files or newly added shelved file", async () => {
  for (const name of ["recent-files.json", "owner-passkey.json"]) {
    const { root, source } = await fixture();
    const path = join(source, name);
    const recent = name === "recent-files.json";
    const original = recent ? await readFile(path, "utf8") : null;
    if (!recent) await rm(path);
    const newBytes = recent ? '[{"path":"/fixture/late.md","createdAt":42}]' : '{"fixture":true}';
    const preload = await inject(root, `import * as fs from "node:fs";
import { mock } from "bun:test";
const mkdir = fs.mkdirSync;
let written = false;
mock.module("node:fs", () => ({ ...fs, mkdirSync(path, options) {
  if (!written && String(path).split("/").at(-1)?.startsWith("convert-")) {
    written = true;
    fs.writeFileSync(${JSON.stringify(path)}, ${JSON.stringify(newBytes)});
  }
  return mkdir(path, options);
}}));`);
    const database = join(source, "tether.sqlite");
    const before = hash(await readFile(database));
    const result = conversionProcess(root, ["--config", source], { preload });
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stdout.toString())).toMatchObject({ ok: false, error: "source_changed" });
    expect(await readFile(path, "utf8")).toBe(newBytes);
    expect(hash(await readFile(database))).toBe(before);
    expect((await readdir(source)).some(name => name.startsWith("convert-"))).toBe(false);
    const backup = (await readdir(root)).find(name => name.startsWith("backup-before-conversion-"))!;
    const names = await verifyManifest(join(root, backup), "tether-backup-v1");
    if (original !== null) expect(await readFile(join(root, backup, name), "utf8")).toBe(original);
    else expect(names).not.toContain(name);
  }
});

test("an interruption immediately before or after replacement leaves a complete database", async () => {
  for (const afterRename of [false, true]) {
    const { root, source } = await fixture();
    const preload = await inject(root, `import * as fs from "node:fs";
import { mock } from "bun:test";
const rename = fs.renameSync;
mock.module("node:fs", () => ({ ...fs, renameSync(from, to) {
  const replacing = String(from).includes("/convert-") && to === ${JSON.stringify(join(source, "tether.sqlite"))};
  if (replacing && !${afterRename}) process.kill(process.pid, "SIGKILL");
  rename(from, to);
  if (replacing) process.kill(process.pid, "SIGKILL");
}}));`);
    const result = conversionProcess(root, ["--config", source], { preload });
    expect(result.signalCode).toBe("SIGKILL");
    const old = new Database(join(source, "tether.sqlite.before-conversion"), { readonly: true });
    const db = new Database(join(source, "tether.sqlite"), { readonly: true });
    try {
      expect(old.query("PRAGMA user_version").get()).toEqual({ user_version: 0 });
      expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: afterRename ? STORE_FORMAT : 0 });
      expect(db.query("SELECT id FROM documents ORDER BY id").values().flat()).toEqual(["a", "b"]);
    } finally { db.close(); old.close(); }
    const backup = (await readdir(root)).find(name => name.startsWith("backup-before-conversion-"));
    expect(backup).toBeDefined();
    await verifyManifest(join(root, backup!), "tether-backup-v1");
    const staged = (await readdir(source)).find(name => name.startsWith("convert-"))!;
    if (afterRename) {
      expect(convert(root, "--config", source)).toEqual({
        exit: 1, ok: false, error: "leftover_conversion",
        message: "An earlier conversion was interrupted, and its files are still in the data folder.",
      });
      expect((await readdir(root)).filter(name => name.startsWith("backup-before-conversion-"))).toEqual([backup!]);
    } else {
      const staleSidecar = join(source, "tether.sqlite.before-conversion-wal");
      await writeFile(staleSidecar, "reserved");
      expect(convert(root, "--config", source)).toMatchObject({ exit: 1, ok: false, error: "leftover_conversion" });
      expect(await readFile(staleSidecar, "utf8")).toBe("reserved");
      expect(await Bun.file(join(source, "tether.sqlite.before-conversion")).exists()).toBe(true);
      await rm(staleSidecar);
      expect(convert(root, "--config", source)).toMatchObject({ exit: 0, ok: true });
      expect(await Bun.file(join(source, "tether.sqlite.before-conversion")).exists()).toBe(false);
      const retried = new Database(join(source, "tether.sqlite"), { readonly: true });
      try {
        expect(retried.query("PRAGMA user_version").get()).toEqual({ user_version: STORE_FORMAT });
        expect(retried.query("SELECT id FROM documents ORDER BY id").values().flat()).toEqual(["a", "b"]);
      } finally { retried.close(); }
    }
    expect(await readdir(source)).toContain(staged);
  }
});

test("failed replacement reports the step and code, leaving the source's bytes as they were; cleanup failure reports committed conversion", async () => {
  const { root, source } = await fixture();
  await uncheckpointedWrite(root, source,
    `INSERT INTO documents(id,path,machine_id,added_at,opened_at) VALUES ('wal','/fixture/wal.md','${machine}',1,1)`);
  const original = await storeBytes(source);
  const preload = await inject(root, `import * as fs from "node:fs";
import { mock } from "bun:test";
const rename = fs.renameSync;
mock.module("node:fs", () => ({ ...fs, renameSync(from, to) {
  if (String(from).includes("/convert-")) throw Object.assign(new Error("Private detail"), { code: "EIO" });
  rename(from, to);
}}));`);
  const failed = conversionProcess(root, ["--config", source], { preload });
  expect(failed.exitCode).toBe(1);
  expect(JSON.parse(failed.stdout.toString())).toEqual({ ok: false, error: "unexpected", step: "replace", code: "EIO" });
  expect(await storeBytes(source)).toEqual(original);
  const old = new Database(join(source, "tether.sqlite"), { readonly: true });
  try {
    expect(old.query("PRAGMA user_version").get()).toEqual({ user_version: 0 });
    expect(old.query("SELECT id FROM documents ORDER BY id").values().flat()).toEqual(["a", "b", "wal"]);
  } finally { old.close(); }
  const backup = (await readdir(root)).find(name => name.startsWith("backup-before-conversion-"))!;
  await verifyManifest(join(root, backup), "tether-backup-v1");
  expect((await readdir(source)).some(name => name.startsWith("convert-") || name.endsWith(".before-conversion"))).toBe(false);

  await inject(root, `import * as fs from "node:fs";
import { mock } from "bun:test";
const remove = fs.rmSync;
mock.module("node:fs", () => ({ ...fs, rmSync(path, options) {
  if (path === ${JSON.stringify(join(source, "recent-files.json"))}) throw new Error("Injected cleanup failure");
  remove(path, options);
}}));`);
  const clean = conversionProcess(root, ["--config", source], { preload });
  expect(clean.exitCode).toBe(0);
  const report = JSON.parse(clean.stdout.toString());
  expect(report.ok).toBe(true);
  expect(report.notes).toContain("Conversion cleanup left recent-files.json.");
  await verifyManifest(report.backup, "tether-backup-v1");
  const db = new Database(join(source, "tether.sqlite"), { readonly: true });
  try { expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: STORE_FORMAT }); }
  finally { db.close(); }
});

test("the rebuilt CLI restores the conversion and the daemon serves the old Folio and threads", async () => {
  const { root, source, output, path } = await fixture();
  expect(convert(root, "--backup", source, "--output", output).exit).toBe(0);
  const configDir = join(root, "restored");
  const restore = run(root, configDir, "src/cli/public.ts", "restore", "--source", output, "--directory", configDir);
  expect(restore.exit).toBe(0);
  const config = resolveConfig({ profile: "convert-test", configDir, runtimeDir: join(root, "runtime") });
  const daemon = await startDaemon({ ...macAccountCheck, config, keepAlive: true, web: () => new Response("reader") });
  const post = (endpoint: string, body: unknown) => fetch(daemon.origin + endpoint, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  try {
    const folio = await post("/control/folio/list", { view: "all" });
    expect(folio.ok).toBe(true);
    expect((await folio.json()).files.map(({ id, view, pinned }: { id: string; view: string; pinned: boolean }) => ({ id, view, pinned })))
      .toEqual([{ id: "a", view: "active", pinned: true }, { id: "b", view: "archive", pinned: false }]);
    await daemon.service.open(path);
    for (const [id, status] of [["thread-a", "resolved"], ["thread-b", "open"]]) {
      const response = await post("/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call",
        params: { name: "thread", arguments: { doc: path, thread: id } } });
      const { result } = await response.json();
      expect(result.isError ?? false).toBe(false);
      // An open thread says nothing about its status; a resolved one says so.
      expect(JSON.parse(result.content[0].text)).toMatchObject({ id, ...(status === "resolved" ? { status } : {}) });
    }
  } finally { await daemon.stop(); }
});

/**
 * A store as the first rebuild left it, format 2: today's schema without the tables format 3
 * added, holding a document, a conversation and two body versions, in WAL mode as the service runs it.
 */
async function formatTwo(schema = formatTwoSchema) {
  const root = await realpath(await mkdtemp("/tmp/tether-convert-test-"));
  roots.push(root);
  const source = join(root, "source");
  await mkdir(source, { mode: 0o700 });
  // Format 2's frozen schema, written by another process in WAL mode, as a stopped first-rebuild
  // service leaves it: nothing in this one holds it open.
  const ddl = join(root, "format-two.sql"), script = join(root, "format-two.ts");
  await writeFile(ddl, schema);
  await writeFile(script, `import { Database } from "bun:sqlite";
const db = new Database(process.argv[2], { create: true });
db.exec("PRAGMA journal_mode = WAL");
db.exec(await Bun.file(process.argv[3]).text());
db.exec(\`INSERT INTO settings VALUES ('local_machine_id','${machine}'),('library_id','library'),('identity_revision','0');
  INSERT INTO file_machines VALUES ('${machine}','fixture','fixture',0);
  INSERT INTO documents(id,path,machine_id,added_at,opened_at) VALUES ('doc','/fixture/first-rebuild.md','${machine}',1,1);
  INSERT INTO body_revisions(document_id,revision,parent,author,saved_at,body) VALUES
    ('doc','sha256:one',NULL,NULL,1,'# One\\n'),('doc','sha256:two','sha256:one','human',2,'# Two\\n');
  INSERT INTO review_observations VALUES ('r-1','doc','agent',0,'sha256:one',1,1);
  INSERT INTO acknowledgements VALUES ('doc','agent','agent','r-1',0,'sha256:one',1,1);
  INSERT INTO annotation_events VALUES ('doc',1,'c-doc','comment','human','t',NULL,NULL,'Why?',NULL,NULL,NULL,'{"type":"comment","id":"c-doc","seq":1,"actor":"human","body":"Why?"}');
  PRAGMA user_version = 2;\`);
db.close();`);
  const made = Bun.spawnSync([process.execPath, script, join(source, "tether.sqlite"), ddl]);
  expect(made.stderr.toString()).toBe("");
  const document = { id: "doc" };
  await writeFile(join(source, "preferences.json"), "{}\n");
  const counts = (path: string) => {
    const db = new Database(path, { readonly: true });
    try {
      const tables = db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='table' AND name NOT GLOB 'sqlite_*' ORDER BY name").all();
      return Object.fromEntries(tables.map(({ name }) => [name, (db.query(`SELECT count(*) AS n FROM ${name}`).get() as { n: number }).n]));
    } finally { db.close(); }
  };
  return { root, source, documentId: document.id, counts };
}

test("converts a first-rebuild store (format 2) in place: a backup first, then format 3's tables and every row as it was", async () => {
  const { root, source, documentId, counts } = await formatTwo();
  const report = convert(root, "--config", source);
  expect(report).toMatchObject({ exit: 0, ok: true, output: source, notes: [] });
  const before = counts(join(report.backup, "tether.sqlite"));
  expect(before).not.toHaveProperty("body_baselines");
  expect(before.body_revisions).toBe(2);
  // A first-rebuild backup is the backup that release's `tether backup` writes.
  expect(await verifyManifest(report.backup, "tether-backup-v2")).toEqual(["preferences.json", "tether.sqlite"]);
  for (const [key, pair] of Object.entries(report.counts as Record<string, { before: number; after: number }>)) expect(pair.after, key).toBe(pair.before);
  expect(counts(join(source, "tether.sqlite"))).toEqual({ ...before, body_baselines: 0, thread_views: 0, review_marks: 0, reader_drawers: 0, reader_served: 0 });
  const store = new PrivateStore(join(source, "tether.sqlite"));
  try {
    expect(store.db.query("PRAGMA user_version").get()).toEqual({ user_version: STORE_FORMAT });
    expect(store.bodyRevisions.since(documentId, "sha256:one")?.map(version => version.body)).toEqual(["# One\n", "# Two\n"]);
    expect(store.db.query("SELECT type, json_extract(payload_json,'$.type') AS payload FROM annotation_events").all()).toEqual([{ type: "note", payload: "note" }]);
  } finally { store.close(); }
  expect(convert(root, "--config", source)).toMatchObject({ exit: 1, ok: false, error: "not_old_store" });
});

test("converts a first-rebuild backup to a format-3 backup that restores", async () => {
  const { root, source, counts } = await formatTwo();
  const backup = join(root, "first-rebuild-backup"), output = join(root, "converted");
  await mkdir(backup);
  // As the first rebuild's `tether backup` wrote it.
  const live = new Database(join(source, "tether.sqlite"), { readonly: true });
  live.query("VACUUM INTO ?").run(join(backup, "tether.sqlite"));
  live.close();
  await writeFile(join(backup, "preferences.json"), await readFile(join(source, "preferences.json")));
  await writeManifest(backup, "tether-backup-v2");
  const report = convert(root, "--backup", backup, "--output", output);
  expect(report).toMatchObject({ exit: 0, ok: true, backup: null });
  expect(await verifyManifest(output, "tether-backup-v2")).toEqual(["preferences.json", "tether.sqlite"]);
  expect(counts(join(output, "tether.sqlite"))).toEqual({ ...counts(join(backup, "tether.sqlite")), body_baselines: 0, thread_views: 0, review_marks: 0, reader_drawers: 0, reader_served: 0 });
  const restored = await restoreState(output, join(root, "restored"));
  expect(restored.files).toBe(2);
  new PrivateStore(join(restored.directory, "tether.sqlite")).close();
});

test("refuses a format-2 store whose schema differs from the first rebuild's, before writing anything", async () => {
  // An extra table, and a key dropped from a column format 3 refers to: both refused, untouched.
  for (const [schema, unknown] of [
    [formatTwoSchema + "\nCREATE TABLE stray (id TEXT);", ["table stray"]],
    [formatTwoSchema.replace("seq INTEGER PRIMARY KEY AUTOINCREMENT,", "seq INTEGER,"), ["table body_revisions"]],
  ] as const) {
    const { root, source } = await formatTwo(schema);
    const before = hash(await readFile(join(source, "tether.sqlite")));
    expect(convert(root, "--config", source)).toMatchObject({ exit: 1, ok: false, error: "unknown_schema", unknown });
    expect(hash(await readFile(join(source, "tether.sqlite")))).toBe(before);
    expect((await readdir(root)).some(name => name.startsWith("backup-before-conversion-"))).toBe(false);
  }
});

/**
 * A store as the second rebuild left it, format 3, in WAL mode, with versions the retention rule
 * prunes: document A, acknowledged at its first version, then 60 large reader saves; B, which
 * nothing points at; and C, with a last read, a pending review shown to an agent, an expired one,
 * a Go on its way and a settled one, and same-author runs.
 */
async function formatThree() {
  const root = await realpath(await mkdtemp("/tmp/tether-convert-test-"));
  roots.push(root);
  const source = join(root, "source");
  await mkdir(source, { mode: 0o700 });
  const ddl = join(root, "format-two.sql"), script = join(root, "format-three.ts");
  await writeFile(ddl, formatTwoSchema);
  await writeFile(script, `import { Database } from "bun:sqlite";
import { addFormatThree } from ${JSON.stringify(join(checkout, "src/storage/schema.ts"))};
const db = new Database(process.argv[2], { create: true });
db.exec("PRAGMA journal_mode = WAL");
db.exec(await Bun.file(process.argv[3]).text());
addFormatThree(db);
db.exec(\`INSERT INTO settings VALUES ('local_machine_id','${machine}'),('library_id','library'),('identity_revision','0');
  INSERT INTO file_machines VALUES ('${machine}','fixture','fixture',0);
  INSERT INTO documents(id,path,machine_id,added_at,opened_at) VALUES ('A','/fixture/a.md','${machine}',1,1),('B','/fixture/b.md','${machine}',1,1),('C','/fixture/c.md','${machine}',1,1);\`);
const version = db.query("INSERT INTO body_revisions(document_id,revision,parent,author,saved_at,body) VALUES (?,?,?,?,1,?) RETURNING seq");
const baseline = db.query("INSERT INTO body_baselines VALUES (?,?)");
let parent = null;
const add = (doc, name, author, body = name, base = null) => {
  const { seq } = version.get(doc, "sha256:" + name, parent, author, body);
  if (base !== null) baseline.run(seq, base);
  parent = "sha256:" + name;
};
add("A", "a0", null);
for (let i = 1; i <= 60; i++) add("A", "a" + i, "human", "x".repeat(40000) + i, i === 1 ? "a0 respelled" : "x".repeat(40000) + (i - 1));
parent = null;
add("B", "b1", "agent"); add("B", "b2", null); add("B", "b3", "human");
parent = null;
add("C", "c1", null); add("C", "c2", "agent"); add("C", "c3", "agent"); add("C", "c4", "human"); add("C", "c5", "human"); add("C", "c6", "agent");
const now = Date.now();
db.exec(\`INSERT INTO acknowledgements VALUES ('A','agent','agent','r-a',0,'sha256:a0',1,5);
  INSERT INTO review_observations VALUES ('r-a-old','A','agent',0,'sha256:a2',\${now},4);
  INSERT INTO body_reviews VALUES ('C',65);
  INSERT INTO annotation_events VALUES ('C',1,'c-C','comment','human','t',NULL,NULL,'Why?',NULL,NULL,NULL,'{"type":"comment","id":"c-C","seq":1,"actor":"human","body":"Why?"}');
  INSERT INTO review_observations VALUES ('r-c','C','reviewer',0,'sha256:c5',\${now},6),('r-c-expired','C','stale',0,'sha256:c2',1,7);
  INSERT INTO host_turn_signals VALUES ('g-1','op-1','{"documentId":"C","state":"dispatching","seen":{"bodyRevision":"sha256:c4"}}'),
    ('g-2','op-2','{"documentId":"C","state":"completed","seen":{"bodyRevision":"sha256:c2"}}');
  PRAGMA user_version = 3;\`);
db.close();`);
  const made = Bun.spawnSync([process.execPath, script, join(source, "tether.sqlite"), ddl]);
  expect(made.stderr.toString()).toBe("");
  await writeFile(join(source, "preferences.json"), "{}\n");
  return { root, source };
}
const storeBytes = async (source: string) => Promise.all(["tether.sqlite", "tether.sqlite-wal"].map(name => readFile(join(source, name)).then(hash, () => null)));

test("converts a second-rebuild store (format 3): a backup first, the retention rule applied and checked, written compactly", async () => {
  const { root, source } = await formatThree();
  const report = convert(root, "--config", source);
  expect(report).toMatchObject({ exit: 0, ok: true, output: source, notes: [], versions: { before: 70, after: 9 } });
  expect(report.size.after).toBeLessThan(report.size.before / 5);
  // Every table keeps its rows but the versions and their baselines.
  const { "rows.body_revisions": revisions, "rows.body_baselines": baselines, ...others } = report.counts as Record<string, { before: number; after: number }>;
  expect(revisions).toEqual({ before: 70, after: 9 });
  expect(baselines).toEqual({ before: 60, after: 1 });
  for (const [key, pair] of Object.entries(others)) expect(pair.after, key).toBe(pair.before);
  expect(await verifyManifest(report.backup, "tether-backup-v2")).toEqual(["preferences.json", "tether.sqlite"]);
  const backup = new Database(join(report.backup, "tether.sqlite"), { readonly: true });
  const converted = new Database(join(source, "tether.sqlite"), { readonly: true });
  try {
    expect(backup.query("PRAGMA user_version").get()).toEqual({ user_version: 3 });
    expect(backup.query("SELECT COUNT(*) AS n FROM body_revisions").get()).toEqual({ n: 70 });
    // A: the acknowledged version, the save that respelled it, and the run's last; B: its latest;
    // C: its last read, each run's last, the Go on its way, the pending review's version, the latest.
    expect(converted.query("SELECT seq FROM body_revisions ORDER BY seq").values().flat()).toEqual([1, 2, 61, 64, 65, 67, 68, 69, 70]);
    // The respelling keeps its baseline; the survivor of A's run reads as the save that replaced it, with nothing respelled.
    expect(converted.query("SELECT r.seq, r.parent, b.baseline FROM body_revisions r LEFT JOIN body_baselines b ON b.seq=r.seq WHERE r.seq IN (2, 61) ORDER BY r.seq").all())
      .toEqual([{ seq: 2, parent: "sha256:a0", baseline: "a0 respelled" }, { seq: 61, parent: "sha256:a1", baseline: null }]);
    expect(converted.query("PRAGMA freelist_count").get()).toEqual({ freelist_count: 0 });
  } finally { backup.close(); converted.close(); }
  const store = new PrivateStore(join(source, "tether.sqlite"));
  try {
    expect(store.bodyRevisions.since("A", "sha256:a0")?.map(version => version.baseline)).toEqual([null, "a0 respelled", null]);
    expect(store.db.query("SELECT type, json_extract(payload_json,'$.type') AS payload FROM annotation_events").all()).toEqual([{ type: "note", payload: "note" }]);
  }
  finally { store.close(); }
});

test("refuses, replacing nothing, when the versions kept differ from the rule's selection", async () => {
  const { root, source } = await formatThree();
  const before = await storeBytes(source);
  const preload = await inject(root, `import { BodyRevisions } from ${JSON.stringify(join(checkout, "src/storage/body-revisions.ts"))};
const prune = BodyRevisions.prototype.prune;
BodyRevisions.prototype.prune = function (documentId, now) {
  prune.call(this, documentId, now);
  if (documentId === "B") this.db.exec("DELETE FROM body_revisions WHERE seq=64");
};`);
  const result = conversionProcess(root, ["--config", source], { preload });
  expect(result.exitCode).toBe(1);
  expect(JSON.parse(result.stdout.toString())).toMatchObject({ ok: false, error: "versions_differ", missing: [64], unexpected: [], changed: [64] });
  expect(await storeBytes(source)).toEqual(before);
  expect((await readdir(source)).some(name => name.startsWith("convert-"))).toBe(false);
});

test("converts a second-rebuild backup to a current backup that restores", async () => {
  const { root, source } = await formatThree();
  const backup = join(root, "second-rebuild-backup"), output = join(root, "converted");
  await mkdir(backup);
  const live = new Database(join(source, "tether.sqlite"), { readonly: true });
  live.query("VACUUM INTO ?").run(join(backup, "tether.sqlite"));
  live.close();
  await writeFile(join(backup, "preferences.json"), "{}\n");
  await writeManifest(backup, "tether-backup-v2");
  const sourceHash = hash(await readFile(join(backup, "tether.sqlite")));
  const report = convert(root, "--backup", backup, "--output", output);
  expect(report).toMatchObject({ exit: 0, ok: true, backup: null, versions: { before: 70, after: 9 } });
  expect(hash(await readFile(join(backup, "tether.sqlite")))).toBe(sourceHash);
  const restored = await restoreState(output, join(root, "restored"));
  expect(restored.files).toBe(2);
  new PrivateStore(join(restored.directory, "tether.sqlite")).close();
});

test("checks a store from before the rebuild against the backup's own versions: a body altered in the carry is refused", async () => {
  const { root, source } = await fixture();
  const before = await storeBytes(source);
  const preload = await inject(root, `import { Database } from "bun:sqlite";
const query = Database.prototype.query;
Database.prototype.query = function (sql, ...rest) {
  const statement = query.call(this, sql, ...rest);
  if (typeof sql !== "string" || !sql.startsWith("INSERT INTO body_revisions (")) return statement;
  return { run: (...values) => statement.run(...values.map(value => value === "Body" ? "Altered" : value)) };
};`);
  const result = conversionProcess(root, ["--config", source], { preload });
  expect(result.exitCode).toBe(1);
  expect(JSON.parse(result.stdout.toString())).toMatchObject({ ok: false, error: "versions_differ", missing: [], unexpected: [], changed: [1] });
  expect(await storeBytes(source)).toEqual(before);
});

test("a write by another connection just before the rename refuses the conversion and stays in the store", async () => {
  const { root, source } = await fixture();
  await uncheckpointedWrite(root, source,
    `INSERT INTO documents(id,path,machine_id,added_at,opened_at) VALUES ('wal','/fixture/wal.md','${machine}',1,1)`);
  const preload = await inject(root, `import * as fs from "node:fs";
import { mock } from "bun:test";
import { Database } from "bun:sqlite";
const link = fs.linkSync;
mock.module("node:fs", () => ({ ...fs, linkSync(from, to) {
  if (String(to).endsWith(".before-conversion")) {
    const db = new Database(${JSON.stringify(join(source, "tether.sqlite"))});
    try { db.exec("INSERT INTO documents(id,path,machine_id,added_at,opened_at) VALUES ('late','/fixture/late.md','m',1,1)"); }
    finally { db.close(); }
  }
  return link(from, to);
}}));`);
  const result = conversionProcess(root, ["--config", source], { preload });
  expect(result.exitCode).toBe(1);
  expect(JSON.parse(result.stdout.toString())).toMatchObject({ ok: false, error: "source_changed" });
  const db = new Database(join(source, "tether.sqlite"), { readonly: true });
  try {
    expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: 0 });
    expect(db.query("SELECT id FROM documents ORDER BY id").values().flat()).toEqual(["a", "b", "late", "wal"]);
  } finally { db.close(); }
  expect((await readdir(source)).some(name => name.includes("before-conversion") || name.startsWith("convert-"))).toBe(false);
});

test("an interruption after the live WAL moves aside puts it back, and the next run carries it", async () => {
  const { root, source } = await fixture();
  await uncheckpointedWrite(root, source,
    `INSERT INTO documents(id,path,machine_id,added_at,opened_at) VALUES ('wal','/fixture/wal.md','${machine}',1,1)`);
  const preload = await inject(root, `import * as fs from "node:fs";
import { mock } from "bun:test";
const rename = fs.renameSync;
mock.module("node:fs", () => ({ ...fs, renameSync(from, to) {
  rename(from, to);
  if (String(to).endsWith("-wal.before-conversion")) process.kill(process.pid, "SIGKILL");
}}));`);
  expect(conversionProcess(root, ["--config", source], { preload }).signalCode).toBe("SIGKILL");
  expect(await Bun.file(join(source, "tether.sqlite-wal.before-conversion")).exists()).toBe(true);
  expect(convert(root, "--config", source)).toMatchObject({ exit: 0, ok: true });
  const db = new Database(join(source, "tether.sqlite"), { readonly: true });
  try {
    expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: STORE_FORMAT });
    expect(db.query("SELECT id FROM documents ORDER BY id").values().flat()).toEqual(["a", "b", "wal"]);
  } finally { db.close(); }
  expect((await readdir(source)).some(name => name.includes("before-conversion"))).toBe(false);
});


/**
 * After a refusal for a log written during promotion: the store at its path is the old one with its
 * own WAL, whole, with the row that lived only in that WAL; what the writer wrote is kept beside it.
 */
async function restoredAsBefore(source: string, database: Uint8Array, report: { ok: boolean; error: string; message: string }, kept = "tether.sqlite-wal") {
  expect(report).toMatchObject({ ok: false, error: "leftover_conversion" });
  const keptName = new RegExp(`${kept.replaceAll(".", "\\.")}\\.written-during-conversion-\\d+-\\d+`).exec(report.message)?.[0];
  expect(keptName).toBeDefined();
  expect(hash(await readFile(join(source, "tether.sqlite")))).toBe(hash(Buffer.from(database)));
  expect(await Bun.file(join(source, keptName!)).exists()).toBe(true);
  expect((await readdir(source)).some(name => name.startsWith("convert-") || name.includes(".before-conversion"))).toBe(false);
  const db = new Database(join(source, "tether.sqlite"), { readonly: true });
  try {
    expect(db.query("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
    expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: 0 });
    expect(db.query("SELECT id FROM documents ORDER BY id").values().flat()).toEqual(["a", "b", "wal"]);
  } finally { db.close(); }
}

test("a writer that opens the store after its WAL moves aside refuses the conversion, keeping what it wrote apart", async () => {
  const { root, source } = await fixture();
  await uncheckpointedWrite(root, source,
    `INSERT INTO documents(id,path,machine_id,added_at,opened_at) VALUES ('wal','/fixture/wal.md','${machine}',1,1)`);
  const database = await readFile(join(source, "tether.sqlite"));
  // The writer commits into a fresh WAL and leaves it there, as a process that never closes does.
  const writer = join(root, "late-writer.ts");
  await writeFile(writer, `import { Database } from "bun:sqlite";
const db = new Database(process.argv[2]);
db.exec("PRAGMA wal_autocheckpoint=0; INSERT INTO documents(id,path,machine_id,added_at,opened_at) VALUES ('late','/fixture/late.md','m',1,1)");
process.kill(process.pid, "SIGKILL");`);
  const preload = await inject(root, `import * as fs from "node:fs";
import { mock } from "bun:test";
const rename = fs.renameSync;
mock.module("node:fs", () => ({ ...fs, renameSync(from, to) {
  rename(from, to);
  if (String(to).endsWith("-wal.before-conversion")) Bun.spawnSync([process.execPath, ${JSON.stringify(writer)}, ${JSON.stringify(join(source, "tether.sqlite"))}]);
}}));`);
  const result = conversionProcess(root, ["--config", source], { preload });
  expect(result.exitCode).toBe(1);
  await restoredAsBefore(source, database, JSON.parse(result.stdout.toString()));
});

/** A program outside Tether that opens the store, commits into a fresh WAL and keeps it, as one that never closes does. */
async function lateWriter(root: string) {
  const path = join(root, "late-wal-writer.ts");
  await writeFile(path, `import { Database } from "bun:sqlite";
const db = new Database(process.argv[2]);
db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; INSERT INTO documents(id,path,machine_id,added_at,opened_at) VALUES ('late','/fixture/late.md','m',1,1)");
process.kill(process.pid, "SIGKILL");`);
  return path;
}

for (const moment of ["after the last fingerprint", "after the rename", "after the rename, again after an earlier refusal"] as const) test(`a writer that opens the store ${moment} refuses the conversion, keeping the old store whole and what it wrote apart`, async () => {
  const { root, source } = await fixture();
  await uncheckpointedWrite(root, source,
    `INSERT INTO documents(id,path,machine_id,added_at,opened_at) VALUES ('wal','/fixture/wal.md','${machine}',1,1)`);
  const database = await readFile(join(source, "tether.sqlite"));
  const write = `Bun.spawnSync([process.execPath, ${JSON.stringify(await lateWriter(root))}, ${JSON.stringify(join(source, "tether.sqlite"))}])`;
  // What an earlier refusal kept, under the name one used to get.
  if (moment.includes("earlier")) await writeFile(join(source, "tether.sqlite-wal.written-during-conversion"), "kept");
  const preload = await inject(root, moment.startsWith("after the rename") ? `import * as fs from "node:fs";
import { mock } from "bun:test";
const rename = fs.renameSync;
mock.module("node:fs", () => ({ ...fs, renameSync(from, to) {
  rename(from, to);
  if (String(from).includes("/convert-") && to === ${JSON.stringify(join(source, "tether.sqlite"))}) ${write};
}}));` : `import * as fs from "node:fs";
import { mock } from "bun:test";
const read = fs.readFileSync;
mock.module("node:fs", () => ({ ...fs, readFileSync(path, ...rest) {
  const bytes = read(path, ...rest);
  // The aside WAL is the last part the final fingerprint reads.
  if (String(path).endsWith("-wal.before-conversion")) ${write};
  return bytes;
}}));`);
  const result = conversionProcess(root, ["--config", source], { preload });
  expect(result.exitCode).toBe(1);
  await restoredAsBefore(source, database, JSON.parse(result.stdout.toString()));
});

test("a writer that leaves a hot journal on the replacement refuses the conversion, keeping the old store whole and the journal apart", async () => {
  const { root, source } = await fixture();
  await uncheckpointedWrite(root, source,
    `INSERT INTO documents(id,path,machine_id,added_at,opened_at) VALUES ('wal','/fixture/wal.md','${machine}',1,1)`);
  const database = await readFile(join(source, "tether.sqlite"));
  // The replacement is in rollback mode: a writer killed inside its transaction leaves a hot journal.
  const writer = join(root, "journal-writer.ts");
  await writeFile(writer, `import { Database } from "bun:sqlite";
const db = new Database(process.argv[2]);
db.exec("PRAGMA cache_size=1; BEGIN IMMEDIATE; INSERT INTO documents(id,path,machine_id,added_at,opened_at) VALUES ('late','/fixture/late.md','m',1,1)");
db.exec("INSERT INTO settings VALUES ('late', '" + "x".repeat(100000) + "')");
process.kill(process.pid, "SIGKILL");`);
  const preload = await inject(root, `import * as fs from "node:fs";
import { mock } from "bun:test";
const rename = fs.renameSync;
mock.module("node:fs", () => ({ ...fs, renameSync(from, to) {
  rename(from, to);
  if (String(from).includes("/convert-") && to === ${JSON.stringify(join(source, "tether.sqlite"))}) {
    Bun.spawnSync([process.execPath, ${JSON.stringify(writer)}, to]);
    if (!fs.existsSync(to + "-journal")) throw new Error("The writer left no journal.");
  }
}}));`);
  const result = conversionProcess(root, ["--config", source], { preload });
  expect(result.exitCode).toBe(1);
  await restoredAsBefore(source, database, JSON.parse(result.stdout.toString()), "tether.sqlite-journal");
});

test("a rollback that can't put the old store back leaves its link and refuses", async () => {
  const { root, source } = await fixture();
  await uncheckpointedWrite(root, source,
    `INSERT INTO documents(id,path,machine_id,added_at,opened_at) VALUES ('wal','/fixture/wal.md','${machine}',1,1)`);
  const database = await readFile(join(source, "tether.sqlite"));
  const writer = await lateWriter(root);
  const preload = await inject(root, `import * as fs from "node:fs";
import { mock } from "bun:test";
const rename = fs.renameSync;
mock.module("node:fs", () => ({ ...fs, renameSync(from, to) {
  if (String(from).endsWith(".before-conversion")) throw Object.assign(new Error("Injected"), { code: "EIO" });
  rename(from, to);
  if (String(from).includes("/convert-") && to === ${JSON.stringify(join(source, "tether.sqlite"))}) Bun.spawnSync([process.execPath, ${JSON.stringify(writer)}, to]);
}}));`);
  const result = conversionProcess(root, ["--config", source], { preload });
  expect(result.exitCode).toBe(1);
  expect(JSON.parse(result.stdout.toString())).toMatchObject({ ok: false, error: "leftover_conversion" });
  expect(hash(await readFile(join(source, "tether.sqlite.before-conversion")))).toBe(hash(database));
  expect(await Bun.file(join(source, "tether.sqlite-wal.before-conversion")).exists()).toBe(true);
});

/**
 * A store as the rebuild left it before notes were called notes, format 4, in WAL mode: a
 * document with a note thread (the note, a reply and an edit), stored under the old type "comment".
 */
async function formatFour() {
  const root = await realpath(await mkdtemp("/tmp/tether-convert-test-"));
  roots.push(root);
  const source = join(root, "source");
  await mkdir(source, { mode: 0o700 });
  const ddl = join(root, "format-two.sql"), script = join(root, "format-four.ts");
  await writeFile(ddl, formatTwoSchema);
  const at = "2026-11-01T00:00:00.000Z";
  const anchor = { exact: "One", prefix: "# ", suffix: "", projectionStart: 0, projectionEnd: 3, bodyRevision: "sha256:one" };
  const events = [
    { type: "comment", id: "c-1", seq: 1, actor: "human", createdAt: at, anchor, body: "Why one?" },
    { type: "reply", id: "r-1", seq: 2, threadId: "c-1", actor: "agent", createdAt: at, body: "Because." },
    { type: "edit", id: "e-1", seq: 3, threadId: "c-1", targetId: "c-1", actor: "human", createdAt: at, body: "Why only one?" },
  ];
  const rows = events.map(event => `('doc',${event.seq},'${event.id}','${event.type}','${event.actor}','${at}',${"threadId" in event ? `'${event.threadId}'` : "NULL"},${"targetId" in event ? `'${event.targetId}'` : "NULL"},'${event.body}',${"anchor" in event ? `'${JSON.stringify(event.anchor)}'` : "NULL"},NULL,NULL,'${JSON.stringify(event)}')`).join(",");
  await writeFile(script, `import { Database } from "bun:sqlite";
import { addFormatFour, addFormatThree } from ${JSON.stringify(join(checkout, "src/storage/schema.ts"))};
const db = new Database(process.argv[2], { create: true });
db.exec("PRAGMA journal_mode = WAL");
db.exec(await Bun.file(process.argv[3]).text());
addFormatThree(db);
addFormatFour(db);
db.exec(\`INSERT INTO settings VALUES ('local_machine_id','${machine}'),('library_id','library'),('identity_revision','0');
  INSERT INTO file_machines VALUES ('${machine}','fixture','fixture',0);
  INSERT INTO documents(id,path,machine_id,added_at,opened_at) VALUES ('doc','/fixture/format-four.md','${machine}',1,1);
  INSERT INTO body_revisions(document_id,revision,parent,author,saved_at,body) VALUES ('doc','sha256:one',NULL,NULL,1,'# One\\\\n'),
    ('doc','sha256:two','sha256:one','human',2,'# Two\\\\n'),('doc','sha256:three','sha256:two','human',3,'# Three\\\\n');
  INSERT INTO review_observations VALUES ('r-expired','doc','agent',0,'sha256:one',1,1);
  INSERT INTO chat_local_batches VALUES ('chat','batch-1','${JSON.stringify({ id: "batch-1", attachments: [{ type: "comment", text: "external metadata" }] })}');
  INSERT INTO annotation_events VALUES ${rows};
  PRAGMA user_version = 4;\`);
db.close();`);
  const made = Bun.spawnSync([process.execPath, script, join(source, "tether.sqlite"), ddl]);
  expect(made.stderr.toString()).toBe("");
  await writeFile(join(source, "preferences.json"), JSON.stringify({ theme: "tether-dark", commentTextSize: 20, uiScale: 1.1 }));
  return { root, source, events };
}

test("converts a format-4 store to format 5: the stored type comment becomes note, checked against the backup", async () => {
  const { root, source, events } = await formatFour();
  const report = convert(root, "--config", source);
  expect(report).toMatchObject({ exit: 0, ok: true, output: source, notes: [] });
  expect(report.counts["events.renamedToNote"]).toEqual({ before: 1, after: 1 });
  // Values only: every stored version stays, though retention would drop two (only an expired review points at them).
  expect(report.versions).toMatchObject({ before: 3, after: 3 });
  expect(report.renamed).toEqual({ events: { before: { comment: 1, reply: 1, edit: 1 }, after: { note: 1, reply: 1, edit: 1 } }, "preferences.json commentTextSize→noteTextSize": 1 });
  expect(JSON.parse(await readFile(join(source, "preferences.json"), "utf8"))).toEqual({ theme: "tether-dark", noteTextSize: 20, uiScale: 1.1 });
  expect(JSON.parse(await readFile(join(report.backup, "preferences.json"), "utf8"))).toHaveProperty("commentTextSize", 20);
  for (const [key, pair] of Object.entries(report.counts as Record<string, { before: number; after: number }>)) expect(pair.after, key).toBe(pair.before);
  const backup = new Database(join(report.backup, "tether.sqlite"), { readonly: true });
  try { expect(backup.query("SELECT type FROM annotation_events ORDER BY seq").values().flat()).toEqual(["comment", "reply", "edit"]); }
  finally { backup.close(); }
  const store = new PrivateStore(join(source, "tether.sqlite"));
  try {
    expect(store.db.query("PRAGMA user_version").get()).toEqual({ user_version: STORE_FORMAT });
    const rows = store.db.query<{ type: string; payload_json: string }, []>("SELECT type, payload_json FROM annotation_events ORDER BY seq").all();
    expect(rows.map(row => row.type)).toEqual(["note", "reply", "edit"]);
    expect(rows.map(row => JSON.parse(row.payload_json))).toEqual(events.map(event => ({ ...event, type: event.type === "comment" ? "note" : event.type })));
    expect(store.db.query("SELECT revision FROM body_revisions ORDER BY seq").values().flat()).toEqual(["sha256:one", "sha256:two", "sha256:three"]);
    // Opaque chat data that happens to say "comment" is not Tether's annotation type: carried as it was.
    expect(JSON.parse((store.db.query("SELECT payload FROM chat_local_batches").get() as { payload: string }).payload).attachments).toEqual([{ type: "comment", text: "external metadata" }]);
  } finally { store.close(); }
  expect(convert(root, "--config", source)).toMatchObject({ exit: 1, ok: false, error: "not_old_store" });
});

test("refuses, replacing nothing, when the renamed events differ from the backup's", async () => {
  const { root, source } = await formatFour();
  const before = await storeBytes(source);
  // The renaming also alters the body column alone: the check against the backup must catch it.
  const preload = await inject(root, `import { Database } from "bun:sqlite";
const exec = Database.prototype.exec;
Database.prototype.exec = function (sql, ...rest) {
  const result = exec.call(this, sql, ...rest);
  if (typeof sql === "string" && sql.startsWith("UPDATE annotation_events SET type='note'")) exec.call(this, "UPDATE annotation_events SET body='Altered' WHERE seq=2");
  return result;
};`);
  const result = conversionProcess(root, ["--config", source], { preload });
  expect(result.exitCode).toBe(1);
  expect(JSON.parse(result.stdout.toString())).toMatchObject({ ok: false, error: "counts_differ", message: "Conversion checks differ: annotation_events doc:2." });
  expect(await storeBytes(source)).toEqual(before);
  expect((await readdir(source)).some(name => name.startsWith("convert-"))).toBe(false);
});

test("converts a format-4 backup to a format-5 backup that restores, its preference renamed", async () => {
  const { root, source } = await formatFour();
  const backup = join(root, "format-four-backup"), output = join(root, "converted");
  await mkdir(backup);
  const live = new Database(join(source, "tether.sqlite"), { readonly: true });
  live.query("VACUUM INTO ?").run(join(backup, "tether.sqlite"));
  live.close();
  await writeFile(join(backup, "preferences.json"), await readFile(join(source, "preferences.json")));
  await writeManifest(backup, "tether-backup-v2");
  const report = convert(root, "--backup", backup, "--output", output);
  expect(report).toMatchObject({ exit: 0, ok: true, backup: null, renamed: { "preferences.json commentTextSize→noteTextSize": 1 } });
  expect(JSON.parse(await readFile(join(output, "preferences.json"), "utf8"))).toEqual({ theme: "tether-dark", noteTextSize: 20, uiScale: 1.1 });
  const restored = await restoreState(output, join(root, "restored"));
  const store = new PrivateStore(join(restored.directory, "tether.sqlite"));
  try { expect(store.db.query("SELECT type FROM annotation_events ORDER BY seq").values().flat()).toEqual(["note", "reply", "edit"]); }
  finally { store.close(); }
});

test("leaves a preferences file changed during the conversion as it was, and says so", async () => {
  const { root, source } = await formatFour();
  // After the backup is taken, while the converted copy is written, something rewrites the live preferences.
  const preload = await inject(root, `import { Database } from "bun:sqlite";
import { writeFileSync } from "node:fs";
const query = Database.prototype.query;
let vacuums = 0;
Database.prototype.query = function (sql, ...rest) {
  if (typeof sql === "string" && sql.startsWith("VACUUM INTO") && ++vacuums === 2) writeFileSync(${JSON.stringify(join(source, "preferences.json"))}, '{"commentTextSize":18}');
  return query.call(this, sql, ...rest);
};`);
  const result = conversionProcess(root, ["--config", source], { preload });
  expect(result.stderr.toString()).toBe("");
  const report = JSON.parse(result.stdout.toString());
  expect(report).toMatchObject({ ok: true, notes: [`The data is converted, but preferences.json changed during the conversion and was left as it was. To keep the note text size, rename "commentTextSize" to "noteTextSize" in ${join(source, "preferences.json")}.`] });
  expect(await readFile(join(source, "preferences.json"), "utf8")).toBe('{"commentTextSize":18}');
});

test("a preference update that fails after the swap leaves the conversion committed and says what remains", async () => {
  const { root, source } = await formatFour();
  const preferences = join(source, "preferences.json"), original = await readFile(preferences, "utf8");
  // While the converted copy is written, a folder takes the live preferences' place, so updating it fails.
  const preload = await inject(root, `import { Database } from "bun:sqlite";
import { mkdirSync, renameSync } from "node:fs";
const query = Database.prototype.query;
let vacuums = 0;
Database.prototype.query = function (sql, ...rest) {
  if (typeof sql === "string" && sql.startsWith("VACUUM INTO") && ++vacuums === 2) { renameSync(${JSON.stringify(preferences)}, ${JSON.stringify(preferences)} + ".aside"); mkdirSync(${JSON.stringify(preferences)}); }
  return query.call(this, sql, ...rest);
};`);
  const result = conversionProcess(root, ["--config", source], { preload });
  expect(result.stderr.toString()).toBe("");
  const report = JSON.parse(result.stdout.toString());
  expect(result.exitCode).toBe(0);
  expect(report.ok).toBe(true);
  expect(report.notes).toContain(`The data is converted, but preferences.json could not be updated and was left as it was. To keep the note text size, rename "commentTextSize" to "noteTextSize" in ${preferences}.`);
  expect(await readFile(preferences + ".aside", "utf8")).toBe(original);
  expect((await lstat(preferences)).isDirectory()).toBe(true);
  const store = new PrivateStore(join(source, "tether.sqlite"));
  try { expect(store.db.query("PRAGMA user_version").get()).toEqual({ user_version: STORE_FORMAT }); }
  finally { store.close(); }
});

test("refuses, replacing nothing, an event whose column and payload name different types", async () => {
  const { root, source } = await formatFour();
  await uncheckpointedWrite(root, source, `UPDATE annotation_events SET payload_json=json_set(payload_json,'$.type','edit') WHERE seq=2`, { keepIndex: true });
  const before = await storeBytes(source);
  const result = conversionProcess(root, ["--config", source]);
  expect(result.exitCode).toBe(1);
  expect(JSON.parse(result.stdout.toString())).toMatchObject({ ok: false, error: "counts_differ", message: "Conversion checks differ: annotation_events doc:2 type." });
  expect(await storeBytes(source)).toEqual(before);
  expect((await readdir(source)).some(name => name.startsWith("convert-"))).toBe(false);
});
