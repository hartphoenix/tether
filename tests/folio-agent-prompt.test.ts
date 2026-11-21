import { expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { createDaemon } from '../src/server/server';
import { resolveConfig } from '../src/server/config';
import { controlRecentsLaunch } from '../src/server/lifecycle';
import { runCli } from '../src/cli/main';

test('Folio prompts target either listed document without granting reader access or accepting arbitrary paths', async () => {
  const directory = await mkdtemp('/tmp/tether-folio-agent-');
  const config = resolveConfig({ profile: 'test', runtimeDir: join(directory, 'runtime'), configDir: join(directory, 'config') });
  const daemon = createDaemon({ accountCheck: { status: "not_applicable" }, config, startupGraceMs: 600_000 });
  await daemon.ready;
  const cli = async (args: string[], agent = 'builder') => (await runCli(args, { config, env: { PASEO_AGENT_ID: agent, TETHER_PASEO_HOST_ID: 'host' } })).response as any;
  try {
    const paths = [join(directory, 'one.md'), join(directory, 'two.md')];
    // The adding agent gets its Go button only while its host is connected.
    daemon.hostTurns.lease('local', 'host', 'test');
    for (const path of paths) { await writeFile(path, `# ${basename(path)}\n`); expect((await cli(['add', path, '--name', 'Builder'])).data.go[0].registered).toBe(true); }
    const ids = (await cli(['folio', 'list'])).data.files.map((file: any) => file.id) as string[];
    expect(ids).toHaveLength(2);
    const launch = await fetch((await controlRecentsLaunch(config)).url, { redirect: 'manual' });
    const cookie = launch.headers.get('set-cookie')!.split(';', 1)[0]!;
    const base = `${daemon.origin}${launch.headers.get('location')!}`;
    const prompt = (query: string, authenticated = true) => fetch(new URL(`api/turn-prompt?${query}`, base), { headers: authenticated ? { cookie } : {} });
    expect((await prompt(`documentId=${ids[0]}&add=1`, false)).status).toBe(401);
    expect((await prompt('add=1')).status).toBe(400);
    expect((await prompt('documentId=missing&add=1')).status).toBe(404);
    expect((await prompt(`path=${encodeURIComponent(paths[0]!)}&add=1`)).status).toBe(400);
    expect((await prompt(`documentId=${ids[0]}&agentId=missing`)).status).toBe(400);
    expect((await prompt(`documentId=${ids[0]}&agentId=paseo:builder&add=1`)).status).toBe(400);
    for (const [index, id] of ids.entries()) {
      const take = await prompt(`documentId=${id}&agentId=paseo:builder`);
      expect(take.ok).toBe(true);
      expect(take.headers.get('cache-control')).toBe('no-store');
      const takeoverText = (await take.json() as any).prompt;
      expect(takeoverText).toContain(' join ');
      const add = await prompt(`documentId=${id}&add=1`);
      expect(add.ok).toBe(true);
      const text = (await add.json() as any).prompt;
      const handoff = /handoff:[a-f0-9-]{36}/.exec(text)![0];
      expect((await cli(['join', handoff], `new-${index}`)).ok).toBe(true);
      expect(daemon.hostTurns.subscriptions().find(s => s.agentId === `paseo:new-${index}`)?.documentId).toBe(id);
      const takeover = await cli(['join', /handoff:[a-f0-9-]{36}/.exec(takeoverText)![0]], `replacement-${index}`);
      expect(takeover.ok).toBe(true);
      expect(takeover.data.news).toContain(daemon.service.store.documentById(id)!.path);
    }
    const grant = await daemon.service.open(paths[0]!);
    const reader = await fetch((await daemon.launchView(grant.documentId)).url, { redirect: 'manual' });
    const readerCookie = reader.headers.get('set-cookie')!.split(';', 1)[0]!;
    const readerBase = `${daemon.origin}${reader.headers.get('location')!}`;
    const otherId = ids.find(id => id !== grant.documentId)!;
    const cross = await fetch(new URL(`api/turn-prompt?documentId=${otherId}&add=1`, readerBase), { headers: { cookie: readerCookie } });
    expect(cross.status).toBe(403);
    const scoped = new URL(`folio/api/turn-prompt?documentId=${otherId}&add=1`, readerBase);
    expect((await fetch(scoped)).status).toBe(401);
    expect((await fetch(scoped, { headers: { cookie: readerCookie } })).status).toBe(200);
    const rename = new URL('folio/api/identities/rename', readerBase);
    expect((await fetch(rename, { method: 'POST', headers: { cookie: readerCookie, origin: 'https://untrusted.example', 'content-type': 'application/json' }, body: JSON.stringify({ documentId: otherId, id: 'paseo:builder', name: 'No' }) })).status).toBe(403);
    expect((await fetch(rename, { method: 'POST', headers: { cookie: readerCookie, origin: daemon.origin, 'content-type': 'application/json' }, body: JSON.stringify({ documentId: otherId, id: 'unregistered', name: 'No' }) })).status).toBe(400);

  } finally { await daemon.stop(); await rm(directory, { recursive: true, force: true }); }
});
