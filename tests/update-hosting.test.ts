import { expect, test } from 'bun:test';
import { cp, mkdir, readFile, stat, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { publisherFixture, archiveFixture } from './fixtures/publisher';
import { checkLiveMetadata, checkHostedTargets, refreshHostedMetadata } from '../scripts/update-hosting';

const hour = 3600000;

test('hosted refresh preserves approved targets without publisher access and removes temporary keys', async () => {
  const f = await publisherFixture();
  try {
    await f.publish(await archiveFixture(f.directory));
    const directory = join(f.directory, 'hosted');
    await mkdir(directory);
    await cp(join(f.state, 'public'), join(directory, 'public'), { recursive: true });
    const bytes = await readFile(join(f.root, 'update-root.json'));
    const hash = createHash('sha256').update(bytes).digest('hex');
    const keys = await readFile(join(f.state, 'service-keys.json'), 'utf8');
    const targets = await readFile(join(directory, 'public/metadata/2.targets.json'), 'utf8');
    const reads = f.counts.read;
    await refreshHostedMetadata(directory, hash, keys);
    expect(f.counts.read).toBe(reads);
    expect(await readFile(join(directory, 'public/metadata/2.targets.json'), 'utf8')).toBe(targets);
    const timestamp = JSON.parse(await readFile(join(directory, 'public/metadata/timestamp.json'), 'utf8')).signed;
    expect(timestamp.version).toBe(3);
    // The timestamp lives three days, so a missed six-hourly refresh or two doesn't lapse it.
    expect(Math.abs(Date.parse(timestamp.expires) - Date.now() - 72 * hour)).toBeLessThan(hour);
    expect(await stat(join(directory, 'service-keys.json')).catch(() => null)).toBeNull();
    expect(await stat(join(directory, 'publisher.json')).catch(() => null)).toBeNull();
    await cp(join(directory, 'public/metadata'), join(f.state, 'public/metadata'), { recursive: true });
    expect((await checkLiveMetadata(join(directory, 'public'), hash)).verified).toBe(true);
    expect((await checkHostedTargets(join(directory, 'public'), hash)).available).toBe(1);
    await rm(join(f.state, 'public/targets'), { recursive: true });
    await expect(checkHostedTargets(join(directory, 'public'), hash)).rejects.toThrow('unavailable');
    await expect(checkLiveMetadata(join(directory, 'public'), hash, { minimumHours: 73 })).rejects.toThrow(/Expiry margin: timestamp version 3 expires .*, under 73 hours away/);
    await expect(checkLiveMetadata(join(directory, 'public'), '0'.repeat(64))).rejects.toThrow('Pinned root failed: Bootstrap trust hash mismatch.');
    await expect(refreshHostedMetadata(directory, '0'.repeat(64), keys)).rejects.toThrow('trust hash');
    await expect(refreshHostedMetadata(directory, hash, JSON.stringify({ ...JSON.parse(keys), privateKey: 'forbidden' }))).rejects.toThrow('service key');
  } finally { await f.close(); }
});

test('hosted refresh rejects tampered approvals and cleans its service state on failure', async () => {
  const f = await publisherFixture();
  try {
    const directory = join(f.directory, 'hosted'); await mkdir(directory);
    await cp(join(f.state, 'public'), join(directory, 'public'), { recursive: true });
    const hash = createHash('sha256').update(await readFile(join(f.root, 'update-root.json'))).digest('hex');
    const before = await readFile(join(directory, 'public/metadata/timestamp.json'), 'utf8');
    await Bun.write(join(directory, 'public/metadata/1.targets.json'), '{}');
    await expect(refreshHostedMetadata(directory, hash, await readFile(join(f.state, 'service-keys.json'), 'utf8'))).rejects.toThrow();
    expect(await readFile(join(directory, 'public/metadata/timestamp.json'), 'utf8')).toBe(before);
    expect(await stat(join(directory, 'service-keys.json')).catch(() => null)).toBeNull();
  } finally { await f.close(); }
});

test('the check after a deployment waits while the host still serves the previous timestamp', async () => {
  const f = await publisherFixture();
  const report = console.error;
  try {
    // The fixture host serves f.state/public; the hosted copy is what was just deployed.
    const directory = join(f.directory, 'hosted'); await mkdir(directory);
    await cp(join(f.state, 'public'), join(directory, 'public'), { recursive: true });
    const hash = createHash('sha256').update(await readFile(join(f.root, 'update-root.json'))).digest('hex');
    await refreshHostedMetadata(directory, hash, await readFile(join(f.state, 'service-keys.json'), 'utf8'));
    const deployed = join(directory, 'public');
    // A single-shot check accepts whatever valid chain the host serves.
    expect((await checkLiveMetadata(deployed, hash)).timestampVersion).toBe(1);
    await expect(checkLiveMetadata(deployed, hash, { waitMs: 60, intervalMs: 20 })).rejects.toThrow(/Not yet deployed: the host serves timestamp version 1, expiring .*; expected version 2/);
    const retries: string[] = [];
    console.error = (message: string) => {
      // The host catches up after the first failed attempt, as Pages' CDN does.
      if (!retries.length) Bun.spawnSync(['/bin/cp', '-R', join(deployed, 'metadata/'), join(f.state, 'public/metadata')]);
      retries.push(message);
    };
    const result = await checkLiveMetadata(deployed, hash, { waitMs: 5000, intervalMs: 20 });
    expect(result.timestampVersion).toBe(2);
    expect(retries.length).toBe(1);
    expect(retries[0]).toContain('Not yet deployed');
  } finally { console.error = report; await f.close(); }
});

test('the command line names the failing check without credential contents', async () => {
  const f = await publisherFixture();
  try {
    const child = Bun.spawnSync([process.execPath, 'scripts/update-hosting.ts', 'check', join(f.state, 'public'), '0'.repeat(64)], { stdout: 'pipe', stderr: 'pipe' });
    expect(child.exitCode).toBe(1);
    expect(child.stderr.toString()).toContain('Update hosting verification failed. Pinned root failed: Bootstrap trust hash mismatch.');
  } finally { await f.close(); }
});

test('a failed live check names the stage that failed', async () => {
  for (const age of [4 * 24 * hour, 0]) {
    const f = await publisherFixture(Date.now() - age);
    try {
      const live = join(f.state, 'public');
      const hash = createHash('sha256').update(await readFile(join(f.root, 'update-root.json'))).digest('hex');
      if (age) { await expect(checkLiveMetadata(live, hash)).rejects.toThrow(/Expiry: Final timestamp.json is expired\. The host serves timestamp version 1 \(unverified\), expiring /); continue; }
      const snapshot = await readFile(join(live, 'metadata/1.snapshot.json'));
      await rm(join(live, 'metadata/1.snapshot.json'));
      await expect(checkLiveMetadata(live, hash)).rejects.toThrow('Fetch failed: snapshot: Failed to download.');
      await Bun.write(join(live, 'metadata/1.snapshot.json'), Buffer.from(snapshot.toString().replace('"snapshot"', '"snapshoT"')));
      await expect(checkLiveMetadata(live, hash)).rejects.toThrow(/^Signature chain failed: snapshot: .*hash/i);
      await rm(join(live, 'metadata/timestamp.json'));
      await expect(checkLiveMetadata(live, hash)).rejects.toThrow('Fetch failed: the host answered HTTP 404.');
    } finally { await f.close(); }
  }
});
