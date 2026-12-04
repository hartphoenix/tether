import "./no-system-browser";
import { mkdir, readFile, readdir, realpath, writeFile, copyFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { publisherFixture } from "../tests/fixtures/publisher";
import { resolveConfig } from "../src/server/config";
import { controlLaunch, controlRecentsLaunch, statusDaemon, stopDaemon } from "../src/server/lifecycle";
import { waitForDaemonStop } from "./wait-for-daemon-stop";

// Two real packages, ephemeral in-memory publisher keys, isolated profiles only.
const publisher = await publisherFixture();
const scratch = publisher.directory;
const supplied = process.argv.slice(2);
if (supplied.length && supplied.length !== 2) throw new Error("Supply baseline and candidate archives together.");
const versions = supplied.length ? ["0.1.3", "0.1.4"] : ["0.1.4", "0.1.5"];
const configs: ReturnType<typeof resolveConfig>[] = [];
async function run(args: string[], env?: Record<string, string>, ok = true) {
  const child = Bun.spawn(args, { env, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  if ((code === 0) !== ok) throw new Error(`Unexpected exit ${code}: ${stderr}\n${stdout}`);
  return stdout;
}
const assert = (condition: unknown, message: string) => { if (!condition) throw new Error(message); };
try {
  const archives: string[] = [];
  for (const [index, version] of versions.entries()) {
    const destination = join(scratch, version, "candidate");
    const archive = join(scratch, version, `tether-${process.platform}-${process.arch}.tar.gz`);
    if (supplied.length) {
      // Reuse the exact released binaries, replacing only trust with disposable test keys.
      await mkdir(destination, { recursive: true });
      await run(["tar", "-xzf", resolve(supplied[index]!), "-C", destination]);
      assert(JSON.parse(await readFile(join(destination, "release.json"), "utf8")).version === version, "Wrong supplied package version");
      for (const name of ["update-root.json", "update-trust.json"]) await copyFile(join(publisher.root, name), join(destination, name));
      await run(["tar", "-czf", archive, "-C", destination, "."]);
      const hash = new Bun.CryptoHasher("sha256").update(await Bun.file(archive).arrayBuffer()).digest("hex");
      await writeFile(`${archive}.sha256`, `${hash}  ${archive}\n`);
    } else await run([process.execPath, "--no-env-file", "scripts/build-release.ts", destination, version, publisher.root]);
    archives.push(archive);
  }
  await publisher.publish(archives[1]!);
  for (const mode of ["cli", "reader", "folio"]) {
    const base = join(scratch, mode), installation = join(base, "installation"), bin = join(base, "bin");
    const config = resolveConfig({ profile: "verified-check", configDir: join(base, "config"), runtimeDir: join(base, "runtime") });
    configs.push(config);
    const env = { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", HOME: base, TMPDIR: scratch, TETHER_INSTALL_DIR: installation, TETHER_BIN_DIR: bin,
      TETHER_CONFIG_DIR: config.configDir, TETHER_RUNTIME_DIR: config.runtimeDir, TETHER_PROFILE: config.profile, TETHER_SUPPRESS_BROWSER: "1",
      // One simulated agent signs every review command; releases before agent IDs ignore it.
      CLAUDE_CODE_SESSION_ID: "verified-update",
      // Login items and Paseo live outside the fake home.
      TETHER_SETUP_SKIP: "login_item,paseo_plugin" };
    const plugin = join(base, "Library/Application Support/tether/plugins/claude/tether");
    if (!supplied.length) {
      const hosts = join(base, "test-hosts");
      await mkdir(hosts, { recursive: true });
      await writeFile(join(hosts, "claude"), `#!/bin/sh
case "$*" in
  "plugin list --json") if [ -f "$HOME/.claude/tether-installed" ]; then echo '[{"id":"tether@tether","enabled":true}]'; else echo '[]'; fi ;;
  "plugin marketplace add "*) ;;
  "plugin install tether@tether --scope user") touch "$HOME/.claude/tether-installed" ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 });
      env.PATH = `${hosts}:${env.PATH}`;
    }
    const hash = (await readFile(`${archives[0]}.sha256`, "utf8")).split(/\s/)[0]!;
    await run(["/bin/bash", resolve("scripts/install.sh"), "--archive", archives[0]!, "--sha256", hash, "--no-open"], env);
    await run(["/bin/bash", resolve("scripts/install.sh"), "--archive", archives[1]!, "--sha256", (await readFile(`${archives[1]}.sha256`, "utf8")).split(/\s/)[0]!, "--version", "v0.9.9", "--no-open"], env, false);
    assert(JSON.parse(await readFile(join(installation, "current/release.json"), "utf8")).version === versions[0], "Version mismatch changed active installation");
    const cli = async (...args: string[]) => {
      const envelope = JSON.parse(await run([join(bin, "mdreview"), ...args], env));
      assert(envelope.ok, "CLI failure"); return envelope.data;
    };
    // The supplied 0.1.3 and 0.1.4 releases have only the older review commands; packages built from this checkout have only the current ones.
    const leaveNote = (path: string, quote: string, body: string) => supplied.length
      ? cli("comment", path, "--actor", "human", "--quote", quote, "--body-file", body, "--operation-id", "verified-package-note")
      : cli("note", path, "--quote", quote, "--body-file", body, "--json");
    const threads = async (path: string): Promise<unknown[] | undefined> => {
      const review = supplied.length ? await cli("pending", path, "--actor", "assistant") : await cli("review", path, "--all", "--json");
      return review.threads ?? review.events;
    };
    await cli("setup", "--host", "browser");
    const skill = join(base, "skills/tether-review/SKILL.md");
    await mkdir(join(base, "skills/tether-review"), { recursive: true });
    const instructions = "My retained instructions";
    await writeFile(skill, instructions);
    if (!supplied.length) {
      // A legacy registration matching the external file would let the retired updater overwrite it.
      const record = { path: skill, sha256: new Bun.CryptoHasher("sha256").update(instructions).digest("hex") };
      await writeFile(join(config.configDir, "agent-skills.json"), JSON.stringify([record]));
      await writeFile(join(plugin, "skills/tether-review/SKILL.md"), "Older plugin instructions");
      await writeFile(join(plugin, ".mcp.json"), "{}");
    }
    const path = join(base, "doc.md"); await writeFile(path, "# Verified update\n\nKeep this review.\n");
    const note = join(base, "note.txt"); await writeFile(note, "Retain this thread.");
    await leaveNote(path, "Keep this review.", note);
    const exchange = async ({ url }: { url: string }) => {
      const response = await fetch(url, { redirect: "manual" });
      if (response.ok) return { cookie: "", url: new URL(url) };
      const cookie = response.headers.get("set-cookie")!.split(";")[0]!;
      return { cookie, url: new URL(response.headers.get("location")!, url) };
    };
    const reader = await exchange(await controlLaunch(config, path));
    const folio = await exchange(await controlRecentsLaunch(config));
    const initial = await (await fetch(new URL("api/bootstrap", reader.url), { headers: { cookie: reader.cookie } })).json() as any;
    assert((await fetch(new URL("api/draft", reader.url), { method: "POST", headers: { cookie: reader.cookie, origin: reader.url.origin, "content-type": "application/json" }, body: JSON.stringify({ body: "Unsaved draft", baseRevision: initial.document.bodyRevision, locationVersion: initial.document.locationVersion, scroll: 123 }) })).ok, "Draft write failed");
    const before = await statusDaemon(config);
    if (mode === "cli") {
      const checked = await cli("update", "--check"); assert(checked.available?.version === versions[1], "CLI discovery failed");
      await cli("daemon", "stop"); await waitForDaemonStop([join(bin, "mdreview")], { env });
      await cli("update", "--version", `v${versions[1]}`); await threads(path);
    } else {
      const view = mode === "reader" ? reader : folio;
      const checked = await (await fetch(new URL("api/updates/check", view.url), { method: "POST", headers: { cookie: view.cookie, origin: view.url.origin, "content-type": "application/json" }, body: "{}" })).json() as any;
      assert(checked.available?.version === versions[1], `${mode} discovery failed`);
      assert((await fetch(new URL("api/updates/install", view.url), { method: "POST", headers: { cookie: view.cookie, origin: view.url.origin, "content-type": "application/json" }, body: JSON.stringify({ tag: checked.available.tag }) })).ok, `${mode} install failed`);
      const deadline = Date.now() + 60_000;
      while (Date.now() < deadline) {
        // The old discovery record can briefly outlive its listener during replacement.
        const current = await statusDaemon(config).catch(cause => {
          if (cause?.code === "daemon_unreachable") return undefined;
          throw cause;
        });
        if (current?.running && current.instanceId !== before.instanceId) break;
        await Bun.sleep(250);
      }
    }
    const selected = await realpath(join(installation, "current"));
    assert(JSON.parse(await readFile(join(selected, "release.json"), "utf8")).version === versions[1], "New package was not selected");
    const state = await statusDaemon(config); assert(state.version === versions[1], "Running daemon reports the wrong release"); assert(state.running && state.instanceId !== before.instanceId, "New daemon was not started");
    const recovered = await (await fetch(new URL("api/bootstrap", reader.url), { headers: { cookie: reader.cookie } })).json() as any;
    assert(recovered.draft?.body === "Unsaved draft" && recovered.draft?.baseRevision === initial.document.bodyRevision && recovered.draft?.scroll === 123, "Draft or conflict base lost");
    assert((await fetch(folio.url, { headers: { cookie: folio.cookie } })).ok, "Folio did not resume");
    assert((await threads(path))?.length, "Review lost");
    assert(await readFile(skill, "utf8") === instructions, "External skill changed");
    if (!supplied.length) {
      const bundled = join(selected, "integrations/agents/tether-review/SKILL.md");
      assert(await readFile(join(plugin, "skills/tether-review/SKILL.md"), "utf8") === await readFile(bundled, "utf8"), "Installed plugin skill was not refreshed");
      const rendered = JSON.parse(await readFile(join(plugin, ".mcp.json"), "utf8"));
      const address = new URL(rendered.mcpServers?.tether?.url);
      assert(address.origin === state.origin && address.pathname === "/mcp", "Installed plugin service address was not refreshed");
    }
    const backup = (await readdir(base)).find(name => name.startsWith("backup-before-update-")); assert(backup, "Backup missing");
    await cli("daemon", "stop"); await waitForDaemonStop([join(bin, "mdreview")], { env });
    await cli("restore", "--source", join(base, backup!), "--directory", join(base, "restored"));
    console.log(`${mode}: signed discovery, packaged update, backup, new daemon, scoped reader/Folio/draft/review recovery, isolated restore passed`);
  }
  console.log(`Evidence: ${scratch}`);
} finally {
  for (const config of configs) await stopDaemon(config).catch(() => {});
  await publisher.close();
}
