import { describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { headlessAssets, installHeadless } from "../scripts/install-headless";
import { resolveConfig, readDiscovery } from "../src/server/config";
import { startDaemon } from "../src/server/server";
import { ensureDaemon, stopDaemon } from "../src/server/lifecycle";

describe("headless source installation", () => {
  test("supervisors preserve paths and launch the foreground service", () => {
    const input = { role: "service" as const, platform: "linux" as const, checkout: "/source", directory: '/deployment with "quotes"/$home%/service', bun: "/runtime/bun", profile: "headless" };
    const linux = headlessAssets(input);
    expect(linux.unit).toContain('ExecStart="/deployment with \\"quotes\\"/$$home%%/service/tether"');
    expect(linux.script).toContain("'/source/src/server/login.ts'");
    expect(linux.unit).toContain("UMask=0077");
    const mac = headlessAssets({ ...input, platform: "darwin" });
    expect(mac.unit).toContain("&quot;quotes&quot;");
    expect(mac.launcher).toBe(join(input.directory, "tether"));
    expect(mac.unit).toContain("<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>");
  });

  test("refuses control characters in a profile or path", () => {
    const input = { role: "service" as const, platform: "linux" as const, checkout: "/source", directory: "/output", bun: "/bun", profile: "headless" };
    expect(() => headlessAssets({ ...input, profile: "bad\nprofile" })).toThrow();
    expect(() => headlessAssets({ ...input, directory: "/bad\npath" })).toThrow();
  });

  test("installs private assets and executes unusual paths without shell expansion", async () => {
    const scratch = await realpath(await mkdtemp(join(tmpdir(), "tether-headless-install-")));
    try {
      const checkout = join(scratch, "source ' $literal`path`"), directory = join(scratch, "installed"), runtime = join(scratch, "bun stub");
      await mkdir(join(checkout, "src/server"), { recursive: true });
      await mkdir(join(checkout, "node_modules/typescript"), { recursive: true });
      for (const file of ["src/server/login.ts", "node_modules/typescript/package.json"]) await writeFile(join(checkout, file), "");
      const argumentsPath = join(scratch, "arguments"), profilePath = join(scratch, "profile");
      await writeFile(runtime, `#!/bin/sh\nprintf '%s\\0' "$@" > '${argumentsPath}'\nprintf '%s' "$TETHER_PROFILE" > '${profilePath}'\n`, { mode: 0o700 });
      await chmod(runtime, 0o700);
      const result = await installHeadless({ role: "service", platform: process.platform === "darwin" ? "darwin" : "linux", checkout, directory, bun: runtime, profile: "headless" });
      expect((await stat(directory)).mode & 0o777).toBe(0o700);
      expect((await stat(result.launcher)).mode & 0o777).toBe(0o700);
      expect((await stat(result.unit)).mode & 0o777).toBe(0o600);
      const child = Bun.spawn([result.launcher], { stdout: "pipe", stderr: "pipe" });
      expect(await child.exited).toBe(0);
      expect((await readFile(argumentsPath, "utf8")).split("\0")).toEqual(["--no-env-file", join(checkout, "src/server/login.ts"), ""]);
      expect(await readFile(profilePath, "utf8")).toBe("headless");
      if (process.platform === "darwin") {
        const plist = Bun.spawn(["/usr/bin/plutil", "-lint", result.unit], { stdout: "pipe", stderr: "pipe" });
        expect(await plist.exited).toBe(0);
      }
      await expect(installHeadless({ role: "service", platform: "linux", checkout, directory, bun: runtime, profile: "different" })).rejects.toThrow("different installation");
    } finally { await rm(scratch, { recursive: true, force: true }); }
  });

  test("supervised service reuses an existing daemon without replacing its discovery", async () => {
    const scratch = await realpath(await mkdtemp(join(tmpdir(), "tether-headless-existing-")));
    const config = resolveConfig({ profile: "headless-test", configDir: join(scratch, "config"), runtimeDir: join(scratch, "runtime") });
    const daemon = await startDaemon({ config, keepAlive: true, persistentViews: false, web: () => new Response("reader") });
    let child: Bun.Subprocess | undefined;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      const before = await readDiscovery(config);
      const installed = await installHeadless({ role: "service", platform: process.platform === "darwin" ? "darwin" : "linux",
        checkout: join(import.meta.dir, ".."), directory: join(scratch, "installed"), bun: process.execPath,
        profile: config.profile, configDirectory: config.configDir, runtimeDirectory: config.runtimeDir });
      child = Bun.spawn([installed.launcher], { stdout: "pipe", stderr: "pipe" });
      timeout = setTimeout(() => child?.kill(), 5000);
      expect(await child.exited).toBe(0);
      expect(await readDiscovery(config)).toEqual(before);
      expect((await fetch(`${daemon.origin}/health`)).ok).toBe(true);
    } finally {
      clearTimeout(timeout);
      if (child?.exitCode === null) { child.kill(); await child.exited; }
      await daemon.stop();
      await rm(scratch, { recursive: true, force: true });
    }
  }, 10_000);
  test.skipIf(process.platform !== "darwin")("branded supervisor takes over an existing daemon under startup exclusion", async () => {
    const scratch = await realpath(await mkdtemp(join(tmpdir(), "tether-branded-takeover-")));
    const config = resolveConfig({ profile: "identity-test", configDir: join(scratch, "config"), runtimeDir: join(scratch, "runtime") });
    let child: Bun.Subprocess | undefined;
    try {
      const before = await ensureDaemon({ config });
      const installed = await installHeadless({ role: "service", platform: "darwin", checkout: join(import.meta.dir, ".."),
        directory: join(scratch, "installed"), bun: process.execPath, profile: config.profile,
        configDirectory: config.configDir, runtimeDirectory: config.runtimeDir });
      child = Bun.spawn([join(scratch, "installed/tether.app/Contents/MacOS/tether"), "--no-env-file", join(scratch, "installed/launch.js")], { stdout: "pipe", stderr: "pipe" });
      let current = await readDiscovery(config);
      for (let attempt = 0; attempt < 200 && current?.pid !== child.pid; attempt++) {
        if (child.exitCode !== null) throw new Error(await new Response(child.stderr as ReadableStream).text());
        await Bun.sleep(50); current = await readDiscovery(config);
      }
      expect(current?.pid).toBe(child.pid);
      expect(current?.instanceId).not.toBe(before.instanceId);
      expect((await fetch(`${current!.origin}/health`)).ok).toBe(true);
      child.kill("SIGTERM");
      expect(await child.exited).toBe(1);
      expect(await readDiscovery(config)).toBeNull();
    } finally {
      if (child?.exitCode === null) { child.kill("SIGKILL"); await child.exited; }
      await stopDaemon(config).catch(() => {});
      await rm(scratch, { recursive: true, force: true });
    }
  }, 20_000);

});
