import { expect, test } from "bun:test";
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { resolveConfig, ensureControlToken } from "../src/server/config";
import { runCli } from "../src/cli/main";
import { readHostPreference, hostPreference } from "../src/cli/setup";
import { parseCommand } from "../src/cli/commands";
import { deliveryOf, isLocalHost } from "../src/hosts/routes/local";
import { SetupAttempts } from "../src/remote/setup-attempts";
import { stopRetiredWaveBridge } from "../src/hosts/wave-cleanup";
import { Database } from "bun:sqlite";

test("retired host selections are rejected while saved preferences and identities remain usable", async () => {
  const directory = await mkdtemp('/tmp/tether-retired-host-');
  const db = new Database(':memory:');
  try {
    const config = resolveConfig({ configDir: directory });
    await writeFile(join(directory, 'launch.json'), JSON.stringify({ host: 'wave' }));
    expect(await readHostPreference(config)).toBe('auto');
    expect(() => hostPreference('wave')).toThrow();
    expect(() => parseCommand(['setup', '--wave'])).toThrow();
    for (const command of ['install', 'status']) expect(() => parseCommand(['wave', command])).toThrow();
    expect(isLocalHost('tether:wave')).toBe(true);
    expect(deliveryOf('tether:wave')).toBe('pull');
    expect(() => new SetupAttempts(db).save({ hub: 'Mac', machine: 'Mac', access: 'wave', qualifyPaths: false, internet: false })).toThrow();
  } finally { db.close(); await rm(directory, { recursive: true, force: true }); }
});

test("wave uninstall removes legacy widgets and authenticated bridge record, preserving other data", async () => {
  const directory = await mkdtemp('/tmp/tether-legacy-cleanup-');
  let server: ReturnType<typeof Bun.serve> | undefined;
  try {
    const config = resolveConfig({ configDir: join(directory, 'config'), runtimeDir: join(directory, 'runtime') });
    await mkdir(config.runtimeDir, { recursive: true });
    await mkdir(config.configDir, { recursive: true });
    const token = await ensureControlToken(config);
    let stopped = false;
    server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(request) {
      expect(new URL(request.url).pathname).toBe('/stop');
      expect(request.headers.get('authorization')).toBe(`Bearer ${token}`);
      stopped = true; return Response.json({ stopped: true });
    } });
    const widgetsPath = join(directory, 'widgets.json');
    await writeFile(widgetsPath, JSON.stringify({ 'tether-recents': {}, 'agent-markdown': {}, unrelated: { label: 'Keep' } }), { mode: 0o640 });
    await writeFile(join(config.runtimeDir, 'wave-bridge.json'), JSON.stringify({ pid: process.pid, origin: server.url.origin, instanceId: crypto.randomUUID(), startedAt: new Date().toISOString() }));
    await writeFile(join(config.configDir, 'private-data'), 'keep');
    const result = await runCli(['wave', 'uninstall'], { config, waveCleanup: { widgetsPath } });
    expect(result.exitCode).toBe(0);
    expect(JSON.stringify(result.response)).toContain('no longer supports Wave');
    expect(stopped).toBe(true);
    expect(JSON.parse(await readFile(widgetsPath, 'utf8'))).toEqual({ unrelated: { label: 'Keep' } });
    expect((await stat(widgetsPath)).mode & 0o777).toBe(0o640);
    expect(await readFile(join(config.configDir, 'private-data'), 'utf8')).toBe('keep');
    expect((await runCli(['wave', 'uninstall'], { config, waveCleanup: { widgetsPath } })).exitCode).toBe(0);
  } finally { server?.stop(true); await rm(directory, { recursive: true, force: true }); }
});

test("retired bridge cleanup rejects dead and invalid records before sending credentials", async () => {
  const directory = await mkdtemp('/tmp/tether-legacy-record-');
  let requests = 0;
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch() { requests++; return Response.json({}); } });
  try {
    const config = resolveConfig({ configDir: join(directory, 'config'), runtimeDir: directory });
    await ensureControlToken(config);
    const child = Bun.spawn([process.execPath, '-e', 'process.exit(0)'], { stdout: 'ignore', stderr: 'ignore' });
    await child.exited;
    const valid = { pid: process.pid, origin: server.url.origin, instanceId: 'fixture', startedAt: new Date().toISOString() };
    const invalid = [
      null, {}, { ...valid, pid: child.pid }, { ...valid, pid: 0 }, { ...valid, pid: -1 },
      { ...valid, pid: 1.5 }, { ...valid, pid: '1' }, { ...valid, instanceId: null }, { ...valid, startedAt: null },
      ...[
        'not a URL', 'http://127.0.0.1', 'http://127.0.0.1:80',
        server.url.origin.replace('127.0.0.1', 'localhost'),
        server.url.origin.replace('127.0.0.1', '192.0.2.1'),
        server.url.origin.replace('http:', 'https:'),
        server.url.origin.replace('http://', 'http://user:password@'),
        server.url.origin + '/other', server.url.origin + '?query=1', server.url.origin + '#fragment',
      ].map(origin => ({ ...valid, origin })),
    ];
    const path = join(config.runtimeDir, 'wave-bridge.json');
    for (const record of invalid) {
      await writeFile(path, JSON.stringify(record));
      expect(await stopRetiredWaveBridge(config)).toBe(false);
      expect(await stat(path).catch(() => null)).toBeNull();
    }
    await writeFile(path, '{invalid JSON');
    expect(await stopRetiredWaveBridge(config)).toBe(false);
    expect(requests).toBe(0);
  } finally { server.stop(true); await rm(directory, { recursive: true, force: true }); }
});

test("retired bridge cleanup never follows same-origin or cross-origin redirects", async () => {
  const directory = await mkdtemp('/tmp/tether-legacy-redirect-');
  let forwarded = 0, stops = 0, target = '', status = 307;
  const destination = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch() { forwarded++; return Response.json({}); } });
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(request) {
    if (new URL(request.url).pathname !== '/stop') { forwarded++; return Response.json({}); }
    stops++; return new Response(null, { status, headers: { location: target } });
  } });
  try {
    const config = resolveConfig({ configDir: join(directory, 'config'), runtimeDir: directory });
    await ensureControlToken(config);
    for (status of [302, 307]) for (target of [server.url.origin + '/forwarded', destination.url.origin + '/forwarded']) {
      await writeFile(join(directory, 'wave-bridge.json'), JSON.stringify({
        pid: process.pid, origin: server.url.origin, instanceId: 'fixture', startedAt: new Date().toISOString(),
      }));
      expect(await stopRetiredWaveBridge(config)).toBe(false);
    }
    expect(stops).toBe(4);
    expect(forwarded).toBe(0);
  } finally { server.stop(true); destination.stop(true); await rm(directory, { recursive: true, force: true }); }
});
