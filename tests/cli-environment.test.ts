import { test, expect } from 'bun:test';
import { chmod, mkdtemp, readFile, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

const repository = resolve(import.meta.dir, '..');
test('source launchers and a cold daemon ignore caller env files but keep explicit settings', async () => {
  const directory = await mkdtemp('/tmp/tether-cli-environment-');
  const env = { PATH: process.env.PATH!, TMPDIR: '/tmp', TETHER_CONFIG_DIR: join(directory, 'config'), TETHER_RUNTIME_DIR: join(directory, 'runtime'), TETHER_SUPPRESS_BROWSER: '1' };
  const dotenv = join(directory, '.env');
  const run = async (launcher: string, ...args: string[]) => {
    const child = Bun.spawn([join(repository, launcher), ...args], { cwd: directory, env, stdout: 'pipe', stderr: 'pipe' });
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect(stderr).toBe(''); expect(code).toBe(0);
    return JSON.parse(stdout);
  };
  try {
    // A readable file must not silently redirect the profile.
    await writeFile(dotenv, 'TETHER_PROFILE=invalid/profile\n');
    expect((await run('tether', 'daemon', 'status')).data.running).toBe(false);
    // An inaccessible file must not terminate Bun before CLI diagnostics or daemon startup.
    await chmod(dotenv, 0o000);
    expect((await run('mdreview', 'daemon', 'status')).data.running).toBe(false);
    const path = join(directory, 'document.md'); await writeFile(path, '# Test\n');
    expect((await run('mdreview', 'recents', 'add', path)).ok).toBe(true);
    await unlink(join(env.TETHER_RUNTIME_DIR, 'control.token'));
    expect((await run('tether', 'daemon', 'status')).data.running).toBe(true);
    expect((await run('mdreview', 'folio', 'list')).data.files.some((file: any) => file.path.endsWith('/document.md'))).toBe(true);
    expect(await readFile(path, 'utf8')).toBe('# Test\n');
  } finally {
    await run('mdreview', 'daemon', 'stop').catch(() => {});
    await chmod(dotenv, 0o600).catch(() => {});
    await rm(directory, { recursive: true, force: true });
  }
}, 30_000);


test('the v0.1.5 CLI source works against the new daemon', async () => {
  const directory = await mkdtemp('/tmp/tether-previous-cli-');
  const { resolveConfig } = await import('../src/server/config');
  const { createDaemon } = await import('../src/server/server');
  const config = resolveConfig({ runtimeDir: join(directory, 'runtime'), configDir: join(directory, 'config') });
  const daemon = createDaemon({ config });
  try {
    await daemon.ready;
    // Run the actual tagged CLI and its dependencies, including the old token reader.
    const archive = Bun.spawn(['git', 'archive', 'v0.1.5'], { cwd: repository, stdout: 'pipe', stderr: 'pipe' });
    const extract = Bun.spawn(['tar', '-x', '-C', directory], { stdin: archive.stdout, stdout: 'pipe', stderr: 'pipe' });
    expect(await extract.exited, await new Response(extract.stderr).text()).toBe(0);
    expect(await archive.exited, await new Response(archive.stderr).text()).toBe(0);
    await symlink(join(repository, 'node_modules'), join(directory, 'node_modules'));
    const env = { PATH: process.env.PATH!, TMPDIR: '/tmp', TETHER_RUNTIME_DIR: config.runtimeDir, TETHER_CONFIG_DIR: config.configDir, TETHER_SUPPRESS_BROWSER: '1' };
    const run = async (...args: string[]) => {
      const child = Bun.spawn([process.execPath, '--no-env-file', join(directory, 'mdreview'), ...args], { cwd: directory, env, stdout: 'pipe', stderr: 'pipe' });
      const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
      expect(code, stderr || stdout).toBe(0);
      return JSON.parse(stdout);
    };
    const path = join(directory, 'compatibility.md');
    await writeFile(path, '# Previous release\n');
    expect((await run('daemon', 'status')).data).toMatchObject({ running: true, instanceId: daemon.instanceId });
    expect((await run('recents', 'add', path)).ok).toBe(true);
    expect((await run('document', 'read', path)).data.body).toBe('# Previous release\n');
    expect((await run('daemon', 'stop')).data.stopping).toBe(true);
  } finally {
    await daemon.stop();
    await rm(directory, { recursive: true, force: true });
  }
}, 30_000);
