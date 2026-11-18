import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { compareCounts } from "../scripts/convert-store";
import { acquireStartupLock, resolveConfig } from "../src/server/config";
import { startDaemon } from "../src/server/server";
import { STORE_FORMAT } from "../src/storage/schema";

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
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(PASEO_|CMUX_|WAVETERM|TETHER_)/.test(key)));
  return { ...env, HOME: join(root, "home"), TETHER_PROFILE: "convert-test", TETHER_CONFIG_DIR: configDir,
    TETHER_RUNTIME_DIR: join(root, "runtime") };
}

function run(root: string, entry: string, ...args: string[]) {
  const result = Bun.spawnSync([process.execPath, entry, ...args], { cwd: checkout, env: profileEnv(root) });
  return { exit: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
}

function convert(root: string, ...args: string[]) {
  const { exit, stdout, stderr } = run(root, "scripts/convert-store.ts", ...args);
  expect(stderr).toBe("");
  return { exit, ...JSON.parse(stdout) };
}

async function writeManifest(dir: string) {
  const names = [...new Bun.Glob("**/*").scanSync({ cwd: dir })].filter(name => name !== "manifest.json");
  const pairs = await Promise.all(names.map(async name => [name, hash(await readFile(join(dir, name)))]));
  await writeFile(join(dir, "manifest.json"), JSON.stringify({ format: "tether-backup-v1", files: Object.fromEntries(pairs) }));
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
  expect((await readdir(source)).sort()).toEqual(["documents", "launch.json", "manifest.json", "preferences.json", "tether.sqlite", "updates.json"]);
  const db = new Database(join(source, "tether.sqlite"), { readonly: true });
  try { expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: STORE_FORMAT }); }
  finally { db.close(); }
  expect(convert(root, "--config", source)).toMatchObject({ exit: 1, ok: false, error: "not_old_store" });
});

test("the rebuilt CLI restores the conversion and the daemon serves the old Folio and threads", async () => {
  const { root, source, output, path } = await fixture();
  expect(convert(root, "--backup", source, "--output", output).exit).toBe(0);
  const configDir = join(root, "restored");
  const restore = run(root, "src/cli/public.ts", "restore", "--source", output, "--directory", configDir);
  expect(restore.exit).toBe(0);
  const config = resolveConfig({ profile: "convert-test", configDir, runtimeDir: join(root, "runtime") });
  const daemon = await startDaemon({ config, keepAlive: true, web: () => new Response("reader") });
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
        params: { name: "thread", arguments: { doc: path, id } } });
      const { result } = await response.json();
      expect(result.isError ?? false).toBe(false);
      expect(JSON.parse(result.content[0].text).thread).toMatchObject({ id, status });
    }
  } finally { await daemon.stop(); }
});
