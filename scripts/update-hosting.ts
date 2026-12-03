import { createHash } from 'node:crypto';
import { chmod, copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { Metadata, MetadataKind } from '@tufjs/models';
import { BaseFetcher, Updater } from 'tuf-js';
// tuf-js ends its root rotation on this class's 403 or 404, so the fetcher must throw it.
import { DownloadHTTPError, ExpiredMetadataError } from 'tuf-js/dist/error';
import { refreshPublisher } from './releases/publisher';

async function bootstrap(directory: string, expected: string) {
  const bytes = await readFile(join(directory, 'bootstrap/update-root.json'));
  if (!/^[a-f0-9]{64}$/.test(expected) || createHash('sha256').update(bytes).digest('hex') !== expected) throw new Error('Bootstrap trust hash mismatch.');
  const root = Metadata.fromJSON(MetadataKind.Root, JSON.parse(bytes.toString()));
  root.verifyDelegate('root', root);
  if (root.signed.isExpired(new Date())) throw new Error('Bootstrap root expired.');
  const trust = JSON.parse(await readFile(join(directory, 'bootstrap/update-trust.json'), 'utf8'));
  for (const value of [trust.metadataUrl, trust.targetsUrl]) {
    const url = new URL(value);
    if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && url.hostname === '127.0.0.1')) || url.username || url.password || url.search || url.hash) throw new Error('Invalid public hosting URL.');
  }
  return { root, trust };
}

/** Reconstruct only service state. No publisher credential is available to the hosted job. */
export async function refreshHostedMetadata(directory: string, expectedRoot: string, serviceDocument: string) {
  const { root, trust } = await bootstrap(join(directory, 'public'), expectedRoot);
  if (!serviceDocument || Buffer.byteLength(serviceDocument) > 32768) throw new Error('Missing or oversized service key document.');
  let keys: any;
  try { keys = JSON.parse(serviceDocument); } catch { throw new Error('Invalid service key document.'); }
  if (keys.format !== 1 || typeof keys.snapshot !== 'string' || typeof keys.timestamp !== 'string' || Object.keys(keys).some(key => !['format', 'snapshot', 'timestamp'].includes(key))) throw new Error('Invalid service key document.');
  const publisher = root.signed.roles.targets.keyIDs;
  if (publisher.length !== 1) throw new Error('Expected one publisher identity.');
  await chmod(directory, 0o700);
  const keyPath = join(directory, 'service-keys.json');
  const settingsPath = join(directory, 'publisher.json');
  await writeFile(settingsPath, JSON.stringify({ format: 1, vault: 'service-only', item: 'unavailable', publicKey: root.signed.keys[publisher[0]!]!.keyVal.public, ...trust }), { flag: 'wx', mode: 0o600 });
  try {
    await writeFile(keyPath, JSON.stringify(keys), { flag: 'wx', mode: 0o600 });
    try { return await refreshPublisher(directory); }
    finally { await rm(keyPath); }
  } finally { await rm(settingsPath); }
}

/** Refuse deployment until the approved public archives are reachable. */
export async function checkHostedTargets(publicDirectory: string, expectedRoot: string) {
  const { root, trust } = await bootstrap(publicDirectory, expectedRoot);
  const timestamp = Metadata.fromJSON(MetadataKind.Timestamp, JSON.parse(await readFile(join(publicDirectory, 'metadata/timestamp.json'), 'utf8')));
  root.verifyDelegate('timestamp', timestamp);
  const snapshotBytes = await readFile(join(publicDirectory, `metadata/${timestamp.signed.snapshotMeta.version}.snapshot.json`));
  timestamp.signed.snapshotMeta.verify(snapshotBytes);
  const snapshot = Metadata.fromJSON(MetadataKind.Snapshot, JSON.parse(snapshotBytes.toString()));
  root.verifyDelegate('snapshot', snapshot);
  const targetsMeta = snapshot.signed.meta['targets.json']!;
  const targetsBytes = await readFile(join(publicDirectory, `metadata/${targetsMeta.version}.targets.json`));
  targetsMeta.verify(targetsBytes);
  const targets = Metadata.fromJSON(MetadataKind.Targets, JSON.parse(targetsBytes.toString()));
  root.verifyDelegate('targets', targets);
  for (const metadata of [timestamp, snapshot, targets]) if (metadata.signed.isExpired(new Date())) throw new Error('Expired metadata.');
  const entries = Object.entries(targets.signed.targets);
  if (!entries.length) throw new Error('No approved release.');
  for (const [name, target] of entries) {
    const hash = target.hashes.sha256;
    if (!/^tether-darwin-(arm64|x64)\.tar\.gz$/.test(name) || !/^[a-f0-9]{64}$/.test(hash ?? '')) throw new Error('Invalid approved target.');
    const response = await fetch(new URL(`${hash}.${name}`, trust.targetsUrl), { method: 'HEAD', signal: AbortSignal.timeout(30000) });
    if (!response.ok || Number(response.headers.get('content-length')) !== target.length) throw new Error('Approved archive is unavailable or has the wrong length.');
  }
  return { available: entries.length };
}

/** A failed live check. Its message is built from fixed text and validated metadata fields only. */
export class LiveCheckError extends Error {
  constructor(message: string, readonly outOfTime = false) { super(message); }
}

const singleShotMs = 60000, requestMs = 15000;

type Transport = 'deadline' | 'unreachable' | `http-${number}`;

/**
 * Every request, body read included, stops at the check's deadline. The fetcher records the role it
 * last requested and how its transport failed, from its own URLs and responses, so diagnostics never
 * read either out of library error text. A single check retries a transport failure once, as tuf-js did.
 */
class DeadlineFetcher extends BaseFetcher {
  role = 'metadata';
  transport?: Transport;
  constructor(private readonly deadline: number, private readonly retries: number) { super(); }
  private fail(kind: Transport): never {
    this.transport = kind;
    if (kind.startsWith('http-')) throw new DownloadHTTPError('Failed to download', Number(kind.slice(5)));
    throw new Error('Failed to download');
  }
  async fetch(url: string) {
    this.role = /(root|timestamp|snapshot|targets)\.json$/.exec(url)?.[1] ?? 'metadata';
    this.transport = undefined;
    for (let attempt = 0; ; attempt++) {
      const remaining = this.deadline - Date.now();
      if (remaining <= 0) this.fail('deadline');
      const signal = AbortSignal.timeout(Math.min(requestMs, remaining));
      let response: Response | undefined;
      try { response = await fetch(url, { signal }); } catch {}
      const kind: Transport | undefined = !response ? (Date.now() >= this.deadline ? 'deadline' : 'unreachable') : !response.ok || !response.body ? `http-${response.status}` : undefined;
      if (!kind) return this.watch(response!.body!);
      if (attempt < this.retries && (kind === 'unreachable' || /^http-5/.test(kind))) continue;
      this.fail(kind);
    }
  }
  /** Pass the body through, recording a read the timeout or deadline cuts off. */
  private watch(body: ReadableStream<Uint8Array>) {
    const reader = body.getReader();
    return new ReadableStream<Uint8Array<ArrayBuffer>>({
      pull: async controller => {
        try {
          const { done, value } = await reader.read();
          if (done) controller.close(); else controller.enqueue(value as Uint8Array<ArrayBuffer>);
        } catch (error) {
          this.transport = Date.now() >= this.deadline ? 'deadline' : 'unreachable';
          controller.error(error);
        }
      },
      cancel: reason => reader.cancel(reason),
    });
  }
}

/** The timestamp's version and expiry, only when both are well formed. */
function describeTimestamp(signed: { version?: unknown; expires?: unknown } | undefined) {
  const version = signed?.version, expires = typeof signed?.expires === 'string' ? Date.parse(signed.expires) : NaN;
  if (!Number.isSafeInteger(version) || (version as number) < 1 || !Number.isFinite(expires)) return undefined;
  return { version: version as number, expires: new Date(expires).toISOString() };
}

function timestampText(timestamp: ReturnType<typeof describeTimestamp>) {
  return timestamp ? `Timestamp version ${timestamp.version}, expiring ${timestamp.expires}.` : 'Timestamp version and expiry unavailable.';
}

/**
 * Name the failing stage of a TUF refresh in fixed words. The role and transport come from the
 * fetcher; the timestamp described is the one this attempt verified against the pinned root, if it
 * got that far (tuf-js holds it before checking its expiry).
 */
function describeFailure(error: unknown, updater: Updater, fetcher: DeadlineFetcher, deadline: number) {
  const { role, transport } = fetcher;
  const verified = describeTimestamp((updater as unknown as { trustedSet?: { timestamp?: { signed?: object } } }).trustedSet?.timestamp?.signed);
  // tuf-js rethrows snapshot and targets failures as text; only its own exact expiry wording counts.
  const expired = error instanceof ExpiredMetadataError || (error instanceof Error && /^Unable to load (snapshot metadata|targets) error Error: (snapshot|targets)\.json is expired$/.test(error.message));
  const stage = transport
    ? `Fetch failed for ${role}: ${transport.startsWith('http-') ? `the host answered HTTP ${transport.slice(5)}` : transport === 'deadline' ? 'the time allowed ran out' : 'the host could not be reached in time'}.`
    : expired ? `Expiry: the served ${role} metadata has expired.`
    : `Signature chain failed for ${role}: the served metadata is malformed, unsigned or does not match.`;
  return new LiveCheckError(`${stage} ${timestampText(verified)}`, Boolean(transport) && Date.now() >= deadline);
}

async function checkLiveOnce(publicDirectory: string, trust: { metadataUrl: string; targetsUrl: string }, minimumHours: number, minimumVersion: number, deadline: number, retries: number) {
  const cache = await mkdtemp(join(tmpdir(), 'tether-hosting-check-'));
  try {
    await copyFile(join(publicDirectory, 'bootstrap/update-root.json'), join(cache, 'root.json'));
    const fetcher = new DeadlineFetcher(deadline, retries);
    const updater = new Updater({ metadataDir: cache, metadataBaseUrl: trust.metadataUrl, targetBaseUrl: trust.targetsUrl, fetcher });
    try { await updater.refresh(); } catch (error) { throw describeFailure(error, updater, fetcher, deadline); }
    if (Date.now() > deadline) throw new LiveCheckError('Fetch failed: the time allowed ran out before verification finished. Timestamp version and expiry unavailable.', true);
    const timestamp = describeTimestamp(JSON.parse(await readFile(join(cache, 'timestamp.json'), 'utf8')).signed);
    if (!timestamp) throw new LiveCheckError('Signature chain failed for timestamp: its version or expiry is malformed.');
    if (timestamp.version < minimumVersion) throw new LiveCheckError(`Not yet deployed: expected timestamp version ${minimumVersion}. ${timestampText(timestamp)}`);
    if (Date.parse(timestamp.expires) - Date.now() < minimumHours * 3600000) throw new LiveCheckError(`Expiry margin: under ${minimumHours} hours remain. ${timestampText(timestamp)} Refresh and deploy update metadata.`);
    return { verified: true, timestampVersion: timestamp.version, expires: timestamp.expires };
  } finally { await rm(cache, { recursive: true, force: true }); }
}

/**
 * An independent, read-only check of the deployed signature chain and expiry margin.
 * With `waitMs`, it is the check after a deployment: it requires the timestamp just deployed
 * from `publicDirectory` and retries until the host serves it. Requests, retries and waits
 * all end within `waitMs`; a single check ends within a minute.
 */
export async function checkLiveMetadata(publicDirectory: string, expectedRoot: string, options: { minimumHours?: number; waitMs?: number; intervalMs?: number } = {}) {
  const { minimumHours = 24, waitMs = 0, intervalMs = 30000 } = options;
  if (!Number.isFinite(minimumHours) || minimumHours < 0) throw new LiveCheckError('Invalid expiry margin.');
  const deadline = Date.now() + (waitMs > 0 ? waitMs : singleShotMs);
  let trust;
  try { ({ trust } = await bootstrap(publicDirectory, expectedRoot)); }
  catch { throw new LiveCheckError('Pinned root failed: the bootstrap root does not match the pinned hash, has expired, or names invalid hosting URLs. Timestamp version and expiry unavailable.'); }
  let minimumVersion = 0;
  if (waitMs > 0) {
    let deployed;
    try { deployed = describeTimestamp(JSON.parse(await readFile(join(publicDirectory, 'metadata/timestamp.json'), 'utf8'))?.signed); } catch {}
    if (!deployed) throw new LiveCheckError('Deployed timestamp unreadable: the local timestamp has no valid version to wait for. Timestamp version and expiry unavailable.');
    minimumVersion = deployed.version;
  }
  let last: LiveCheckError | undefined;
  for (;;) {
    try { return await checkLiveOnce(publicDirectory, trust, minimumHours, minimumVersion, deadline, waitMs > 0 ? 0 : 1); }
    catch (caught) {
      const error = caught instanceof LiveCheckError ? caught : new LiveCheckError('Live check failed for an unexpected reason. Timestamp version and expiry unavailable.');
      // An attempt the deadline cut short says less than the one before it.
      if (error.outOfTime) throw last ?? error;
      last = error;
      const remaining = deadline - Date.now();
      if (waitMs <= 0 || remaining <= 0) throw error;
      console.error(`${error.message} Retrying.`);
      await Bun.sleep(Math.min(intervalMs, remaining));
    }
  }
}

if (import.meta.main) {
  const [command, directory, rootHash, flag] = process.argv.slice(2);
  try {
    if (!directory || !rootHash || !['refresh', 'check', 'assets'].includes(command ?? '') || (flag !== undefined && !(command === 'check' && flag === '--wait'))) throw new Error('Usage: update-hosting.ts refresh|check|assets <directory> <root-sha256> [--wait, after check]');
    const result = command === 'refresh' ? await refreshHostedMetadata(resolve(directory), rootHash, process.env.TETHER_UPDATE_SERVICE_KEYS ?? '') : command === 'assets' ? await checkHostedTargets(resolve(directory), rootHash) : await checkLiveMetadata(resolve(directory), rootHash, { waitMs: flag ? 300000 : 0 });
    console.log(JSON.stringify({ ok: true, result }));
  } catch (error) {
    // Only live-check messages are shown: they are built here from public metadata alone.
    if (error instanceof LiveCheckError) console.error(`Update hosting verification failed. ${error.message} No credential contents were logged.`);
    else console.error('Update hosting verification failed. Check service-key configuration, pinned trust, signatures, expiry, and network availability. No credential contents were logged.');
    process.exitCode = 1;
  }
}
