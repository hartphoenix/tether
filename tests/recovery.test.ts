import { afterEach, expect, test } from 'bun:test';
import { mkdtemp, readFile, realpath, rm, writeFile, rename, mkdir, symlink, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { createDaemon as createLegacyDaemon, startDaemon as startLegacyDaemon, type TetherDaemon } from '../src/server/server';
import { resolveConfig } from '../src/server/config';
import { controlRequest, controlRecentsLaunch } from '../src/server/lifecycle';
import { anchorForQuote } from '../src/server/quote-anchor';
import { bodyRevision } from '../src/core/annotation-ledger';
import { ViewStore } from '../src/server/view-store';
import { Database } from 'bun:sqlite';
// Retain ticket/cookie compatibility checks for unchecked listeners.
const createDaemon = (options: Parameters<typeof createLegacyDaemon>[0]) => createLegacyDaemon({ accountCheck: { status: "not_applicable" }, ...options });
const startDaemon = (options: Parameters<typeof startLegacyDaemon>[0]) => startLegacyDaemon({ accountCheck: { status: "not_applicable" }, ...options });
const directories:string[]=[]; const daemons:TetherDaemon[]=[];
afterEach(async()=>{for(const d of daemons.splice(0))await d.stop();for(const p of directories.splice(0))await rm(p,{recursive:true,force:true});});
async function fixture(){const directory=await mkdtemp('/tmp/tether-recovery-');directories.push(directory);const path=join(directory,'document.md');await writeFile(path,'# Target\n\nOriginal body.\n');const config=resolveConfig({profile:'test',runtimeDir:join(directory,'runtime'),configDir:join(directory,'config')});return {directory,path:await realpath(path),config};}
async function launch(daemon:TetherDaemon,path:string){const grant=await daemon.service.open(path);const response=await fetch(daemon.mintTicket(grant).url,{redirect:'manual'});return {grant,location:response.headers.get('location')!,setCookie:response.headers.get('set-cookie')!,cookie:response.headers.get('set-cookie')!.split(';')[0]};}
function post(d:TetherDaemon,location:string,cookie:string,route:string,body:unknown){return fetch(new URL(route,d.origin+location),{method:'POST',headers:{cookie,origin:d.origin,'content-type':'application/json'},body:JSON.stringify(body)});}

test('restart retains scoped reader and Folio access, draft, position, and private review',async()=>{
 const f=await fixture();let daemon=await startDaemon({config:f.config,web:()=>new Response('reader')});daemons.push(daemon);
 const s=await launch(daemon,f.path);const doc=await daemon.service.read(s.grant);
 expect(s.setCookie).toContain('Max-Age=34560000');
 expect(s.setCookie).toContain('HttpOnly; SameSite=Strict');
 await daemon.service.appendComment({session:s.grant,actor:'hart',body:'Private note',anchor:anchorForQuote(doc.body,'Target',doc.bodyRevision),expectedBodyRevision:doc.bodyRevision});
 expect((await post(daemon,s.location,s.cookie,'api/draft',{body:'Recovered body',baseRevision:doc.bodyRevision,scroll:123})).status).toBe(200);
 expect((await post(daemon,s.location,s.cookie,'api/position',{scroll:123,zoom:175})).status).toBe(200);
 expect((await post(daemon,s.location,s.cookie,'api/position',{scroll:456})).status).toBe(200);
 expect((await post(daemon,s.location,s.cookie,'api/position',{scroll:999,zoom:176})).status).toBe(400);
 const folio=await controlRecentsLaunch(f.config);const exchange=await fetch(folio.url,{redirect:'manual'});const fl=exchange.headers.get('location')!,fc=exchange.headers.get('set-cookie')!.split(';')[0];
 expect(exchange.headers.get('set-cookie')).toContain('Max-Age=34560000');
 const beforeOrigin=daemon.origin;
 const views=daemon.service.store.db.query('SELECT verifier FROM reader_views').all();expect(JSON.stringify(views)).not.toContain(s.cookie.split('=')[1]);
 await daemon.stop();
 daemon=await startDaemon({config:f.config,web:()=>new Response('reader')});daemons.push(daemon);
 expect(daemon.origin).toBe(beforeOrigin);
 const response=await fetch(new URL('api/bootstrap',daemon.origin+s.location),{headers:{cookie:s.cookie}});expect(response.status).toBe(200);
 expect(response.headers.get('set-cookie')).toContain(s.cookie+';');
 expect(response.headers.get('set-cookie')).toContain('Max-Age=34560000');
 const data=await response.json() as any;
 expect(data.draft.body).toBe('Recovered body');expect(data.scroll).toBe(456);expect(data.zoom).toBe(175);expect(data.document.annotations.threads[0].comment.body).toBe('Private note');
 expect((await fetch(new URL('api/bootstrap',daemon.origin+s.location))).status).toBe(401);
 const folioRestored=await fetch(new URL('api/snapshot',daemon.origin+fl),{headers:{cookie:fc}});
 expect(folioRestored.status).toBe(200);
 expect(folioRestored.headers.get('set-cookie')).toContain(fc+';');
 expect(folioRestored.headers.get('set-cookie')).toContain('Max-Age=34560000');
 expect(await readFile(f.path,'utf8')).toBe(doc.body);
});

test('restored routes wait for startup instead of rejecting valid saved cookies', async () => {
 const f=await fixture(); const before=await startDaemon({config:f.config,web:()=>new Response('reader')});daemons.push(before);
 const reader=await launch(before,f.path);
 const folio=await controlRecentsLaunch(f.config);const exchange=await fetch(folio.url,{redirect:'manual'});
 const folioUrl=new URL(exchange.headers.get('location')!,before.origin);
 const cookie=exchange.headers.get('set-cookie')!.split(';')[0]!;
 await before.stop();
 const after=createDaemon({config:f.config,port:before.port,persistentViews:true,web:()=>new Response('reader')});daemons.push(after);
 let release!:()=>void;
 const pause=new Promise<void>(resolve=>{release=resolve});
 after.service.recoverMoves=()=>pause;
 let completed=0;
 const requests=[fetch(new URL('api/bootstrap',after.origin+reader.location),{headers:{cookie:reader.cookie}}),fetch(folioUrl,{headers:{cookie}})].map(p=>p.then(r=>{completed++;return r}));
 await Bun.sleep(30);expect(completed).toBe(0);
 release();await after.ready;
 for(const response of await Promise.all(requests))expect(response.status).toBe(200);
 const denied=await fetch(new URL('api/bootstrap',after.origin+reader.location));
 expect(denied.status).toBe(401);expect(denied.headers.get('set-cookie')).toBeNull();
});

test('immediate archive invalidates a live view rather than resurrecting deleted data',async()=>{
 const f=await fixture();const daemon=await startDaemon({config:f.config,web:()=>new Response('reader')});daemons.push(daemon);const s=await launch(daemon,f.path);
 const pending=daemon.mintTicket(await daemon.service.open(f.path));
 await controlRequest(f.config,'/control/folio/settings',{retention:{mode:'immediate'},confirmed:true});
 await controlRequest(f.config,'/control/folio/archive',{paths:[f.path],confirmed:true});
 expect((await post(daemon,s.location,s.cookie,'api/lease',{clientId:'test'})).status).toBe(401);
 expect((await fetch(pending.url,{redirect:'manual'})).status).toBe(401);
 const list=await controlRequest<any>(f.config,'/control/folio/list',{view:'all'});expect(list.files).toHaveLength(0);
 expect(await readFile(f.path,'utf8')).toContain('Original body');
});

test('start fresh clears conversation while retaining file, Folio entry, and active reader',async()=>{
 const f=await fixture();const daemon=await startDaemon({config:f.config,web:()=>new Response('reader')});daemons.push(daemon);const s=await launch(daemon,f.path);const doc=await daemon.service.read(s.grant);
 await daemon.service.appendComment({session:s.grant,actor:'hart',body:'Private note',anchor:anchorForQuote(doc.body,'Target',doc.bodyRevision),expectedBodyRevision:doc.bodyRevision});
 await post(daemon,s.location,s.cookie,'api/draft',{body:'Unsaved document work',baseRevision:doc.bodyRevision,scroll:17});
 await controlRequest(f.config,'/control/folio/start-fresh',{paths:[f.path],confirmed:true});
 const list=await controlRequest<any>(f.config,'/control/folio/list',{view:'active'});expect(list.files).toHaveLength(1);
 const response=await fetch(new URL('api/bootstrap',daemon.origin+s.location),{headers:{cookie:s.cookie}});expect(response.status).toBe(200);const recovered=await response.json() as any;expect(recovered.document.annotations.threads).toHaveLength(0);expect(recovered.draft.body).toBe('Unsaved document work');
});

test('comment retry returns its receipt after the quoted text changes',async()=>{
 const f=await fixture();const daemon=await startDaemon({config:f.config,web:()=>new Response('reader')});daemons.push(daemon);
 const request={path:f.path,actor:'assistant',body:'A note',quote:'Target',operationId:'stable-comment'};
 const first=await controlRequest<any>(f.config,'/control/review/comment',request);
 await writeFile(f.path,'Completely different document\n');
 const replay=await controlRequest<any>(f.config,'/control/review/comment',request);
 expect(replay.mutation.appliedEventId).toBe(first.mutation.appliedEventId);expect(replay.mutation.replayed).toBe(true);
});

test('quote anchoring ignores Markdown decorations and rejects ambiguous quotations',()=>{
 const body='# A title\n\nA **strong** word.\n\n```ts\nconst n = 1;\n```\n';
 expect(anchorForQuote(body,'strong',bodyRevision(body)).projectionStart).toBe(10);
 expect(()=>anchorForQuote('same\n\nsame\n','same',bodyRevision('same\n\nsame\n'))).toThrow('more than once');
});


test('restored viewers follow authorized paths across device and parent changes but reject symlinks', async () => {
  for (const replacement of ['device', 'parent', 'symlink', 'parent-symlink']) {
    const f = await fixture();
    const docs = join(f.directory, 'docs'); await mkdir(docs);
    const path = await realpath(docs) + '/nested.md'; await writeFile(path, 'Original');
    let daemon = await startDaemon({config: f.config, web: () => new Response('reader')}); daemons.push(daemon);
    const view = await launch(daemon, path);
    if (replacement === 'device') {
      // Simulate a saved device number from before a reboot/remount.
      daemon.service.store.db.exec('ALTER TABLE reader_views ADD COLUMN parent_dev INTEGER; ALTER TABLE reader_views ADD COLUMN parent_ino INTEGER;');
      daemon.service.store.db.query('UPDATE reader_views SET parent_dev=-1, parent_ino=-1 WHERE path=?').run(path);
    }
    await daemon.stop();
    if (replacement === 'symlink') { await unlink(path); await symlink(f.path, path); }
    else if (replacement === 'parent-symlink') { const moved = join(f.directory, 'old-docs'); await rename(docs, moved); await symlink(moved, docs); }
    else if (replacement === 'parent') { await rename(docs, join(f.directory, 'old-docs')); await mkdir(docs); await writeFile(path, 'Replacement at authorized path'); }
    daemon = await startDaemon({config: f.config, web: () => new Response('reader')}); daemons.push(daemon);
    const response = await fetch(new URL('api/bootstrap', daemon.origin + view.location), {headers: {cookie: view.cookie}});
    expect(response.status).toBe(replacement.includes('symlink') ? 401 : 200);
    if (!replacement.includes('symlink')) {
      const data = await response.json() as any;
      expect(data.document.body).toBe(replacement === 'parent' ? 'Replacement at authorized path' : 'Original');
    }
    expect((await fetch(new URL('api/bootstrap', daemon.origin + view.location))).status).toBe(401);
  }
});

test('default document zoom is captured once and leaves saved reader zoom unchanged', async () => {
 const f=await fixture();const daemon=await startDaemon({config:f.config,web:()=>new Response('reader')});daemons.push(daemon);
 const first=await launch(daemon,f.path);
 const bootstrap=async (s:typeof first)=>(await fetch(new URL('api/bootstrap',daemon.origin+s.location),{headers:{cookie:s.cookie}})).json() as Promise<{zoom:number}>;
 const setDefault=async (zoom:number)=>fetch(new URL('api/preferences',daemon.origin+first.location),{method:'PUT',headers:{cookie:first.cookie,origin:daemon.origin,'content-type':'application/json'},body:JSON.stringify({defaultDocumentZoom:zoom})});
 expect((await bootstrap(first)).zoom).toBe(100);
 expect((await setDefault(150)).status).toBe(200);
 expect((await bootstrap(first)).zoom).toBe(100);
 const second=await launch(daemon,f.path);
 expect((await bootstrap(second)).zoom).toBe(150);
 expect((await post(daemon,second.location,second.cookie,'api/position',{scroll:0,zoom:125})).status).toBe(200);
 expect((await setDefault(75)).status).toBe(200);
 expect((await bootstrap(first)).zoom).toBe(100);
 expect((await bootstrap(second)).zoom).toBe(125);
 expect((await bootstrap(await launch(daemon,f.path))).zoom).toBe(75);
 expect((await setDefault(176)).status).toBe(400);
});

test('saved views ignore legacy parent identity columns when reading and updating', () => {
  const db = new Database(':memory:');
  try {
    let store = new ViewStore(db);
    const view = { id: 'legacy', kind: 'document' as const, path: '/unmounted/document.md', verifier: 'v', createdAt: 1 };
    store.put(view);
    db.exec('ALTER TABLE reader_views ADD COLUMN parent_dev INTEGER; ALTER TABLE reader_views ADD COLUMN parent_ino INTEGER;');
    db.query('UPDATE reader_views SET parent_dev=123, parent_ino=456').run();
    store = new ViewStore(db);
    expect(store.get(view.id)).toEqual(view);
    store.put({ ...view, verifier: 'updated' });
    expect(store.list()).toEqual([{ ...view, verifier: 'updated' }]);
  } finally { db.close(); }
});

test('a restored view keeps the launch surface that decides how its reader opens links', () => {
  const store = new ViewStore(new Database(':memory:'));
  store.put({ id: 'panel-view', kind: 'folio', path: null, verifier: 'v', createdAt: 1, target: { host: 'paseo', hostId: 'paseo-server', workspaceId: 'w1', surface: 'panel', unrelated: 'dropped' } });
  expect(store.list().find(view => view.id === 'panel-view')?.target).toEqual({ host: 'paseo', hostId: 'paseo-server', workspaceId: 'w1', surface: 'panel' });
});
