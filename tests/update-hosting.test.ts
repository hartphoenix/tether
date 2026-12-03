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
    await expect(checkLiveMetadata(join(directory, 'public'), hash, { minimumHours: 73 })).rejects.toThrow(/^Expiry margin: under 73 hours remain\. Timestamp version 3, expiring /);
    await expect(checkLiveMetadata(join(directory, 'public'), '0'.repeat(64))).rejects.toThrow('Pinned root failed: the bootstrap root does not match the pinned hash');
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

/** A host for the deployed copy whose timestamp answers come from `timestamp(count)`, the count of timestamp requests so far. */
async function liveHost(deployed: string, timestamp: (count: number) => Promise<Response>) {
  let count = 0;
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
    const name = new URL(request.url).pathname.replace(/^\/metadata\//, '');
    if (name === 'timestamp.json') return timestamp(++count);
    const file = Bun.file(join(deployed, 'metadata', name));
    return /^[\w.-]+$/.test(name) && await file.exists() ? new Response(await file.arrayBuffer()) : new Response('', { status: 404 });
  } });
  const base = `http://127.0.0.1:${server.port}/`;
  await Bun.write(join(deployed, 'bootstrap/update-trust.json'), JSON.stringify({ metadataUrl: `${base}metadata/`, targetsUrl: `${base}targets/` }));
  return { requests: () => count, stop: () => server.stop(true) };
}

async function deployment() {
  const f = await publisherFixture();
  const directory = join(f.directory, 'hosted'); await mkdir(directory);
  await cp(join(f.state, 'public'), join(directory, 'public'), { recursive: true });
  const hash = createHash('sha256').update(await readFile(join(f.root, 'update-root.json'))).digest('hex');
  await refreshHostedMetadata(directory, hash, await readFile(join(f.state, 'service-keys.json'), 'utf8'));
  // The previous deployment's timestamp (version 1) and the one just deployed (version 2).
  const previous = await readFile(join(f.state, 'public/metadata/timestamp.json'));
  return { f, hash, deployed: join(directory, 'public'), previous };
}

test('the check after a deployment waits while the host still serves the previous timestamp', async () => {
  const { f, hash, deployed, previous } = await deployment();
  const current = await readFile(join(deployed, 'metadata/timestamp.json'));
  // Pages' CDN serves the previous timestamp once, then the new one.
  const host = await liveHost(deployed, async count => new Response(count === 1 ? previous : current));
  try {
    expect((await checkLiveMetadata(deployed, hash, { waitMs: 5000, intervalMs: 20 })).timestampVersion).toBe(2);
    expect(host.requests()).toBe(2);
  } finally { host.stop(); await f.close(); }
});

test('the wait ends at its deadline, even mid-request, and keeps the last complete diagnosis', async () => {
  const { f, hash, deployed, previous } = await deployment();
  // The previous timestamp for the single check and the first attempt, then a host that never answers.
  const host = await liveHost(deployed, count => count <= 2 ? Promise.resolve(new Response(previous)) : new Promise<Response>(() => {}));
  try {
    // A single check accepts whatever valid chain the host serves.
    expect((await checkLiveMetadata(deployed, hash)).timestampVersion).toBe(1);
    const started = Date.now();
    await expect(checkLiveMetadata(deployed, hash, { waitMs: 400, intervalMs: 50 })).rejects.toThrow(/^Not yet deployed: expected timestamp version 2\. Timestamp version 1, expiring \S+Z\.$/);
    expect(Date.now() - started).toBeLessThan(1500);
    const hung = Date.now();
    await expect(checkLiveMetadata(deployed, hash, { waitMs: 300, intervalMs: 50 })).rejects.toThrow('Fetch failed for timestamp: the time allowed ran out. Timestamp version and expiry unavailable.');
    expect(Date.now() - hung).toBeLessThan(1500);
  } finally { host.stop(); await f.close(); }
});

test('a body that stalls after its headers ends at the deadline as a timestamp fetch failure', async () => {
  const { f, hash, deployed } = await deployment();
  const host = await liveHost(deployed, async () => new Response(new ReadableStream({ start: controller => controller.enqueue(new TextEncoder().encode('{"signed":')) })));
  try {
    const started = Date.now();
    await expect(checkLiveMetadata(deployed, hash, { waitMs: 300, intervalMs: 50 })).rejects.toThrow('Fetch failed for timestamp: the time allowed ran out. Timestamp version and expiry unavailable.');
    expect(Date.now() - started).toBeLessThan(1500);
  } finally { host.stop(); await f.close(); }
});

test('the wait refuses a deployed timestamp it cannot read, by name', async () => {
  const { f, hash, deployed } = await deployment();
  try {
    await Bun.write(join(deployed, 'metadata/timestamp.json'), '{"signed":');
    await expect(checkLiveMetadata(deployed, hash, { waitMs: 300 })).rejects.toThrow('Deployed timestamp unreadable: the local timestamp has no valid version to wait for. Timestamp version and expiry unavailable.');
    await Bun.write(join(deployed, 'metadata/timestamp.json'), 'null');
    await expect(checkLiveMetadata(deployed, hash, { waitMs: 300 })).rejects.toThrow('Deployed timestamp unreadable');
  } finally { await f.close(); }
});

test('a single check retries one transient host failure, as before', async () => {
  const { f, hash, deployed } = await deployment();
  const current = await readFile(join(deployed, 'metadata/timestamp.json'));
  const host = await liveHost(deployed, async count => count === 1 ? new Response('', { status: 503 }) : new Response(current));
  try {
    expect((await checkLiveMetadata(deployed, hash)).timestampVersion).toBe(2);
    expect(host.requests()).toBe(2);
  } finally { host.stop(); await f.close(); }
});

test('the default margin warns while less than a day remains', async () => {
  const f = await publisherFixture(Date.now() - 60 * hour);
  try {
    const live = join(f.state, 'public');
    const hash = createHash('sha256').update(await readFile(join(f.root, 'update-root.json'))).digest('hex');
    await expect(checkLiveMetadata(live, hash)).rejects.toThrow(/^Expiry margin: under 24 hours remain\. Timestamp version 1, expiring /);
    expect((await checkLiveMetadata(live, hash, { minimumHours: 6 })).timestampVersion).toBe(1);
  } finally { await f.close(); }
});

test('the command line names the failing check without credential contents', async () => {
  const f = await publisherFixture();
  try {
    const child = Bun.spawnSync([process.execPath, 'scripts/update-hosting.ts', 'check', join(f.state, 'public'), '0'.repeat(64)], { stdout: 'pipe', stderr: 'pipe' });
    expect(child.exitCode).toBe(1);
    expect(child.stderr.toString()).toContain('Update hosting verification failed. Pinned root failed: the bootstrap root does not match the pinned hash');
  } finally { await f.close(); }
});

test('a failed live check names the stage that failed', async () => {
  for (const age of [4 * 24 * hour, 0]) {
    const f = await publisherFixture(Date.now() - age);
    try {
      const live = join(f.state, 'public');
      const hash = createHash('sha256').update(await readFile(join(f.root, 'update-root.json'))).digest('hex');
      const verified = /Timestamp version 1, expiring \S+Z\.$/;
      if (age) {
        await expect(checkLiveMetadata(live, hash)).rejects.toThrow('Expiry: the served timestamp metadata has expired.');
        await expect(checkLiveMetadata(live, hash)).rejects.toThrow(verified);
        continue;
      }
      const snapshot = await readFile(join(live, 'metadata/1.snapshot.json'));
      await rm(join(live, 'metadata/1.snapshot.json'));
      await expect(checkLiveMetadata(live, hash)).rejects.toThrow('Fetch failed for snapshot: the host answered HTTP 404.');
      await expect(checkLiveMetadata(live, hash)).rejects.toThrow(verified);
      await Bun.write(join(live, 'metadata/1.snapshot.json'), Buffer.from(snapshot.toString().replace('"snapshot"', '"snapshoT"')));
      await expect(checkLiveMetadata(live, hash)).rejects.toThrow('Signature chain failed for snapshot: the served metadata is malformed, unsigned or does not match.');
      // Remote text naming another role doesn't change the role reported.
      await Bun.write(join(live, 'metadata/timestamp.json'), JSON.stringify({ signed: { _type: 'snapshot' }, signatures: [] }));
      await expect(checkLiveMetadata(live, hash)).rejects.toThrow('Signature chain failed for timestamp:');
      await Bun.write(join(live, 'metadata/timestamp.json'), '{not json');
      await expect(checkLiveMetadata(live, hash)).rejects.toThrow('Signature chain failed for timestamp: the served metadata is malformed, unsigned or does not match. Timestamp version and expiry unavailable.');
      await rm(join(live, 'metadata/timestamp.json'));
      await expect(checkLiveMetadata(live, hash)).rejects.toThrow('Fetch failed for timestamp: the host answered HTTP 404. Timestamp version and expiry unavailable.');
    } finally { await f.close(); }
  }
});
