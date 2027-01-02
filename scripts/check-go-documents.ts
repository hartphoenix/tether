import "./no-system-browser";
import { installedPaseo } from './fixtures/installed-paseo';
/** Desktop composer host boundary: real pill, row renderer, menus and live invalidations. */
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright';
import { builtInDesign } from '../src/shared/themes';

// Validate contributions with the installed host: SDK types do not reject empty labels.
const { source: host, ids } = await installedPaseo(process.argv[2]);
const directory = await mkdtemp('/tmp/tether-go-documents-');
const entry = join(directory, 'fixture.tsx');
await writeFile(entry, `
import React from ${JSON.stringify(resolve('node_modules/react/index.js'))};
import { createRoot } from ${JSON.stringify(resolve('node_modules/react-dom/client.js'))};
import { startGoDocuments } from ${JSON.stringify(resolve('integrations/paseo/client/go-docs-pill.tsx'))};
import { setState } from ${JSON.stringify(resolve('integrations/paseo/client/state.ts'))};
import { registerComposerPill } from ${JSON.stringify(resolve('integrations/paseo/client/composer-pills.ts'))};
import { styleComposerPillIcon } from ${JSON.stringify(resolve('integrations/paseo/chat/pill-style.ts'))};
window.paseoDesktop = {};
const role = { agentId:'role', receiverId:'paseo:agent', name:'Builder', icon:'flame', colorSlot:2, state:'ready' };
const row = (id, name, state) => ({ documentId:id, path:'/Users/me/notes/'+name+'.md', name, directory:'/project/docs', repository:null, pinned:false, missing:false, attentionCount:12, openedAt:1, unread:true, view:'active', hasConversation:true, agents:[{...role,agentId:'other-role',receiverId:'paseo:other',name:'Other agent',colorSlot:3,state:'ready'},{...role,state}] });
let revealFiles = true, failing = false;
let rows = [row('00000000-0000-4000-8000-000000000001','Design','ready'), row('00000000-0000-4000-8000-000000000002','Notes','underway')];
const registrations = [], calls = [], registrationErrors = [];
const validate = button => {
  try { return window.__r(${ids.validator}).validateButton(button, {parseIcon: icon => icon}, text => text); }
  catch (error) { registrationErrors.push(error.message); throw error; }
};
let observer, opened = null, revision = 1;
const root = createRoot(document.getElementById('root'));
const draw = () => root.render(<>{registrations.filter(r=>!r.removed && r.button.visible).map(r => <div key={r.id}>
  <button className="host-pill" onClick={()=>{opened=opened===r.id?null:r.id;draw();}}><div style={{width:16,height:16,overflow:"hidden"}}>{React.createElement(r.button.icon)}</div><span>{r.button.label}</span><span data-testid="plugin-button-chevron" style={{display:"inline-block",width:12,height:12,flexShrink:0}} /></button>
  {opened===r.id && <div className="host-popover"><header>{r.button.title}</header><div className="host-canvas">{React.createElement(r.button.behavior.Content,{context:'agent', agentId:r.agentId,workspaceId:'workspace',host:{id:'host'}, close:()=>{opened=null;draw();}})}</div></div>}
</div>)}</>);
const client = {
  paseo:{ agents:{ async list(){return {subscription:{subscribe(value){observer=value;},release(){}}};} } },
  async rpc(contract,input){calls.push({name:contract.name,input});
    if(contract.name==='tether.agent-documents') { if(failing) throw new Error("Tether didn't answer in time. Try again; if it keeps happening, restart Tether."); return {rows:structuredClone(rows),revealFiles}; }
    if(contract.name==='tether.document-menu') { if(input.action==='archive' && !input.confirmed) return {confirmationRequired:true}; return {}; }
    if(contract.name==='tether.agent-menu') {
      if(input.action==='chat-available') return {available:true};
      if(input.action==='rename') {rows=rows.map(row=>({...row,agents:row.agents.map(a=>({...a,name:input.name}))})); goAgent={...goAgent,name:input.name}; setState({goAgents:{'paseo:agent':goAgent},folioRevision:++revision}); return {};}
      if(input.action==='reach') return {groups:[],create:false};
      if(input.action==='prompt') return {prompt:'handoff'};
    }
    return {queued:true};
  },
  addComposerPill(input){const registration={...input,button:validate(input.button)};registrations.push(registration);draw();return {update(patch){registration.button=validate({...registration.button,...patch});draw();},remove(){registration.removed=true;draw();}};}
};
let goAgent = { agentId:'role', receiverId:'paseo:agent', name:'Builder', icon:'flame', colorSlot:2 };
setState({connection:{generation:'generation',tetherPath:'/tether',profile:'test'},folioRevision:1,status:{connected:true,tether:'daemon',error:null},goAgents:{'paseo:agent':goAgent}});
const AnnotationIcon = () => { const ref=React.useRef(null); React.useEffect(()=>styleComposerPillIcon(ref.current),[]); return <div ref={ref}/>; };
const annotation = registerComposerPill(client, {id:'tether-annotations',workspaceId:'workspace',agentId:'agent',button:{title:'Annotations',label:'2',visible:true,icon:AnnotationIcon,behavior:{kind:'popover',Content:()=>null}}});
const stop = startGoDocuments(client);
await Promise.resolve(); await Promise.resolve();
observer.snapshot({entries:[{agent:{id:'agent',workspaceId:'workspace'}}]});
window.fixture = { calls, registrationErrors, noReveal(){revealFiles=false;setState({folioRevision:++revision});}, fileState(patch){rows=rows.map((r,i)=>i===0?{...r,...patch}:r);setState({folioRevision:++revision});}, reset(){setState({folioRevision:++revision});}, many(n){const first=rows[0];rows=Array.from({length:n},(_,i)=>({...first,documentId:'00000000-0000-4000-8000-'+String(100+i).padStart(12,'0'),name:'Doc '+i,path:'/Users/me/notes/Doc '+i+'.md'}));setState({folioRevision:++revision});}, update(){rows=rows.slice(0,1).map(r=>({...r,agents:r.agents.map(a=>({...a,state:'underway'}))}));setState({folioRevision:++revision});},remove(){rows=[];setState({goAgents:{},folioRevision:++revision});},fail(on){failing=on;},offline(on){setState({status:on?{connected:false,tether:'daemon',error:'Tether could not be reached. Check the connection in plugin settings.'}:{connected:true,tether:'daemon',error:null}});},stop };
`);
const build = await Bun.build({ entrypoints: [entry], target: 'browser', jsx: { runtime: 'automatic', development: false }, plugins: [{ name: 'host-boundary', setup(builder) {
  builder.onResolve({ filter: /^react(?:\/jsx-(?:dev-)?runtime)?$/ }, args => ({ path: resolve(args.path === 'react' ? 'node_modules/react/index.js' : `node_modules/${args.path}.js`) }));
  builder.onResolve({ filter: /^react-native$/ }, () => ({ path: 'view', namespace: 'host' }));
  builder.onResolve({ filter: /^@getpaseo\/plugin$/ }, () => ({ path: 'contracts', namespace: 'host' }));
  builder.onLoad({ filter: /.*/, namespace: 'host' }, args => ({ contents: args.path === 'view'
    ? `import React from ${JSON.stringify(resolve('node_modules/react/index.js'))}; export const View=React.forwardRef((props,ref)=>React.createElement('div',{...props,ref})); export const Platform={OS:'web'};`
    : 'export const defineRpc = x => x; export const defineSettings = x => x; export const defineSubscription = x => x;', loader: 'js' }));
} }] });
if (!build.success) throw new Error(build.logs.join('\n'));
const bundle = await build.outputs[0]!.text();
const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: request => new URL(request.url).pathname === '/host.js' ? new Response(host, { headers: { 'content-type': 'text/javascript' } }) : new URL(request.url).pathname === '/app.js'
  ? new Response(bundle, { headers: { 'content-type': 'text/javascript' } })
  : new Response('<!doctype html><style>#root{display:flex;gap:8px;align-items:flex-start}.host-popover{position:absolute;left:40px;top:68px}body{margin:40px;background:var(--wm-color-background);color:var(--wm-color-on-background);font:14px system-ui}.host-pill{display:flex;align-items:center;gap:8px;border:1px solid var(--wm-color-outline);border-radius:20px;padding:6px 12px;background:var(--wm-color-surface);color:inherit}.host-popover{margin-top:16px;padding:8px 12px;width:384px;box-sizing:border-box;overflow:hidden;border-radius:10px;background:var(--wm-color-surface-low)}.host-canvas{max-height:440px;overflow:hidden}</style><div id="root"></div><script src="/host.js"></script><script type="module" src="/app.js"></script>', { headers: { 'content-type': 'text/html' } }) });
try {
  for (const [name, engine] of Object.entries({ chromium, webkit })) {
    const browser = await engine.launch();
    try {
      const page = await browser.newPage({ viewport: { width: 900, height: 600 } });
      const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
      await page.goto(server.url.href);
      await page.waitForFunction(() => (window as any).fixture?.registrationErrors.length || document.querySelector('.tether-go-docs-pill'));
      assert.deepEqual(await page.evaluate(() => (window as any).fixture.registrationErrors), [], 'Paseo accepts the pill registration');
      const pill = page.locator('.tether-go-docs-pill'); await pill.locator('.tether-go-docs-badge').waitFor();
      assert.equal(await pill.innerText(), '');
      assert.deepEqual(await page.locator('.host-pill').evaluateAll(nodes => nodes.map(n => n.classList.contains('tether-go-docs-pill') ? 'go' : 'annotations')), ['go','annotations']);
      assert.equal(await pill.evaluate(node => getComputedStyle(node).backgroundColor), 'rgba(0, 0, 0, 0)');
      // The pill shows from what Tether said over the live connection; its documents load only when it opens.
      const listed = () => page.evaluate(() => (window as any).fixture.calls.filter((c: any) => c.name === 'tether.agent-documents'));
      assert.deepEqual(await listed(), []);
      await page.evaluate(() => (window as any).fixture.reset());
      await page.waitForTimeout(50);
      assert.deepEqual(await listed(), [], 'A Folio change with the menu closed lists nothing');
      // A failed load says what happened with a retry, and keeps the pill.
      await page.evaluate(() => (window as any).fixture.fail(true));
      await pill.click();
      await page.getByRole('alert').filter({ hasText: "Couldn’t load this agent’s documents. Tether didn't answer in time." }).waitFor();
      await page.evaluate(() => (window as any).fixture.fail(false));
      await page.getByRole('button', { name: 'Retry', exact: true }).click();
      await page.locator('.tether-go-docs .file-row').first().waitFor();
      assert.deepEqual((await listed()).map((c: any) => c.input), [{ generation: 'generation', agentId: 'agent' }, { generation: 'generation', agentId: 'agent' }]);
      await pill.click();
      // With Tether unreachable the pill stays, and opening it says why.
      await page.evaluate(() => (window as any).fixture.offline(true));
      await pill.click();
      await page.getByRole('alert').filter({ hasText: 'Tether isn’t connected: Tether could not be reached.' }).waitFor();
      await pill.click();
      await page.evaluate(() => (window as any).fixture.offline(false));
      await pill.click();
      assert.equal(await page.locator('.tether-go-docs .file-row').count(), 2);
      assert.equal(await page.locator('.tether-go-docs .folio-threads:visible').count(), 2);
      assert.equal(await page.locator('.tether-go-docs .is-unread').count(), 2);
      assert.deepEqual(await page.locator('.tether-go-docs .wm-turn-agent:not([data-state=none])').evaluateAll(nodes => nodes.map(n => n.getAttribute('data-state'))), ['ready', 'ready', 'ready', 'underway']);
      await page.locator('.tether-go-docs .file').first().hover();
      assert.equal(await page.locator('.tether-go-docs .file-path').first().isVisible(), true);
      assert.equal(await page.locator('.host-popover header').innerText(), 'Builder');
      assert.match(await page.locator('.tether-go-docs .file-path').first().innerText(), /^~\//);
      assert.equal(await page.locator('.tether-go-docs').evaluate(root => root.scrollWidth <= root.clientWidth), true, 'Long paths fit without horizontal overflow');
      assert.equal(await pill.evaluate(root => {
        const badge = root.querySelector('.tether-go-docs-badge')!;
        const chevron = root.querySelector('[data-testid="plugin-button-chevron"]')!;
        const rect = badge.getBoundingClientRect(), chev = chevron.getBoundingClientRect(), outer = root.getBoundingClientRect();
        const next = document.querySelectorAll('.host-pill')[1]?.getBoundingClientRect();
        return rect.left >= outer.left && rect.right <= outer.right
          && chev.left >= rect.right + 4 && chev.right <= outer.right
          && (!next || next.left >= chev.right + 4)
          && getComputedStyle(badge).borderRadius === '50%';
      }), true, 'Circular badge and disclosure chevron fit cleanly inside pill without overlapping adjacent chip');
      await page.locator('.tether-go-docs .wm-turn-button:visible').first().click({ button: 'right' });
      await page.getByRole('menuitem', { name: 'Go to agent chat', exact: true }).waitFor();
      await page.keyboard.press('Escape');
      const fileButton = page.locator('.tether-go-docs .file').first();
      await fileButton.click({ button: 'right' });
      assert.deepEqual(await page.getByRole('menuitem').allTextContents(), ['Copy file path', 'Reveal in Finder', 'Open in Default App', 'Archive']);
      await page.keyboard.press('End');
      assert.equal(await page.locator(':focus').innerText(), 'Archive');
      await page.keyboard.press('Enter');
      await page.getByRole('dialog', { name: 'Confirm archive' }).waitFor();
      await page.getByRole('button', { name: 'Cancel', exact: true }).click();
      assert.equal(await page.evaluate(() => (window as any).fixture.calls.some((c: any) => c.input.confirmed)), false);
      await fileButton.focus(); await fileButton.press('Shift+F10');
      await page.getByRole('menuitem', {name:'Archive',exact:true}).click();
      await page.getByRole('button', {name:'Confirm',exact:true}).click();
      await page.waitForFunction(() => (window as any).fixture.calls.some((c: any) => c.input.confirmed));
      assert.deepEqual(await page.evaluate(() => (window as any).fixture.calls.find((c: any) => c.input.confirmed).input), { generation:'generation', workspaceId:'workspace', documentId:'00000000-0000-4000-8000-000000000001', action:'archive', confirmed:true });
      await pill.click({ button: 'right' });
      assert.deepEqual(await page.getByRole('menuitem').allTextContents(), ['Rename agent…']);
      await page.keyboard.press('Escape');
      await page.locator('.tether-go-docs .wm-turn-button:visible').nth(1).click({ button: 'right' });
      assert.deepEqual(await page.getByRole('menuitem').allTextContents(), ['Go', 'Add another agent', 'Rename agent…', 'Remove agent', 'Copy role takeover prompt']);
      await page.keyboard.press('Escape');
      const dot = page.locator('.tether-go-docs .wm-turn-button:visible').nth(1);
      await dot.dblclick({delay:100});
      assert.equal(await page.locator('.wm-agent-menu').count(), 0);
      assert.equal(await page.evaluate(() => (window as any).fixture.calls.filter((c: any) => c.input.action === 'go').length), 1);
      await page.evaluate(() => (window as any).fixture.reset());
      await page.locator('.tether-go-docs [data-state=ready]').first().waitFor();
      await page.evaluate(() => (document.activeElement as HTMLElement)?.blur());
      await page.mouse.move(850, 550);
      for (const theme of ['tether', 'tether-dark', 'paseo-claude', 'custom'] as const) {
        const colors = { ...builtInDesign(theme === 'custom' ? 'tether' : theme)!.colors, ...(theme === 'custom' ? { background: '#f6f0fa', primary: '#713a82', annotation: '#a84667' } : {}) };
        await page.evaluate(({ colors, dark }) => { for (const [key, value] of Object.entries(colors)) document.documentElement.style.setProperty('--wm-color-' + key, value); document.documentElement.dataset.wmScheme = dark ? 'dark' : 'light'; }, { colors, dark: theme === 'tether-dark' });
        if (process.env.TETHER_AGENT_MENU_SCREENSHOTS) {
          await mkdir(process.env.TETHER_AGENT_MENU_SCREENSHOTS, { recursive: true });
          await page.screenshot({ path: join(process.env.TETHER_AGENT_MENU_SCREENSHOTS, `${name}-go-docs-${theme}.png`) });
          await page.locator('.tether-go-docs .file').first().hover();
          assert.notEqual(await page.locator('.tether-go-docs .file-row').first().evaluate(node => getComputedStyle(node).boxShadow), 'none');
          await page.screenshot({ path: join(process.env.TETHER_AGENT_MENU_SCREENSHOTS, `${name}-folio-row-hover-${theme}.png`) });
          await page.locator('.tether-go-docs .wm-turn-button:visible').nth(1).hover();
          await page.waitForTimeout(250);
          await page.screenshot({ path: join(process.env.TETHER_AGENT_MENU_SCREENSHOTS, `${name}-folio-dot-hover-${theme}.png`) });
          await pill.click({ button: 'right' });
          await page.screenshot({ path: join(process.env.TETHER_AGENT_MENU_SCREENSHOTS, `${name}-pill-menu-${theme}.png`) });
          await page.keyboard.press('Escape');
          await page.locator('.tether-go-docs .wm-turn-button:visible').nth(1).click({ button: 'right' });
          await page.screenshot({ path: join(process.env.TETHER_AGENT_MENU_SCREENSHOTS, `${name}-document-menu-${theme}.png`) });
          await page.keyboard.press('Escape');
          await page.locator('.tether-go-docs .file').first().click({button:'right'});
          await page.screenshot({ path: join(process.env.TETHER_AGENT_MENU_SCREENSHOTS, `${name}-file-menu-${theme}.png`) });
          await page.keyboard.press('Escape');
          await page.evaluate(() => (document.activeElement as HTMLElement)?.blur());
          await page.mouse.move(850, 550);
        }
      }
      await page.evaluate(() => (window as any).fixture.fileState({view:'archive',missing:true,hasConversation:false}));
      await page.waitForFunction(() => document.querySelector('.tether-go-docs .file')?.classList.contains('missing'));
      await page.locator('.tether-go-docs .file-row').first().click({button:'right',position:{x:3,y:3}});
      assert.deepEqual(await page.getByRole('menuitem').allTextContents(), ['Copy file path', 'Reveal in Finder', 'Open in Default App', 'Locate file', 'Restore to active', 'Remove from Folio']);
      // Where the host can't reveal files, the menu doesn't offer it, as in the Folio.
      await page.keyboard.press('Escape');
      const fetched = await page.evaluate(() => { const f = (window as any).fixture, n = f.calls.filter((c: any) => c.name === 'tether.agent-documents').length; f.noReveal(); return n; });
      await page.waitForFunction(n => (window as any).fixture.calls.filter((c: any) => c.name === 'tether.agent-documents').length > n, fetched);
      await page.waitForTimeout(50);
      await page.locator('.tether-go-docs .file-row').first().click({button:'right',position:{x:3,y:3}});
      assert.deepEqual(await page.getByRole('menuitem').allTextContents(), ['Copy file path', 'Open in Default App', 'Locate file', 'Restore to active', 'Remove from Folio']);
      await page.getByRole('menuitem', {name:'Restore to active',exact:true}).click();
      await page.waitForFunction(() => (window as any).fixture.calls.some((c: any) => c.name === 'tether.document-menu' && c.input.action === 'restore'));
      await page.evaluate(() => (window as any).fixture.fileState({view:'active',missing:false,hasConversation:true}));
      await page.waitForFunction(() => !document.querySelector('.tether-go-docs .file')?.classList.contains('missing'));
      await page.locator('.tether-go-docs .folio-threads').last().click();
      await page.waitForFunction(() => (window as any).fixture.calls.some((c: any) => c.input.openThreads));
      assert.equal(await page.evaluate(() => (window as any).fixture.calls.find((c: any) => c.input.openThreads).input.documentId), '00000000-0000-4000-8000-000000000002');
      await pill.click();
      await page.locator('.tether-go-docs .file').first().click();
      await page.waitForFunction(() => (window as any).fixture.calls.some((c: any) => c.name === 'tether.open'));
      const calls = await page.evaluate(() => (window as any).fixture.calls);
      assert.deepEqual(calls.find((c: any) => c.name === 'tether.open' && !c.input.openThreads).input, { generation: 'generation', workspaceId: 'workspace', documentId: '00000000-0000-4000-8000-000000000001' });
      assert.equal(calls.some((c: any) => c.name.includes('turn') || c.input.action === 'send'), false);
      assert.equal(calls.filter((c: any) => c.input.action === 'go').length, 1);
      await pill.click();
      await page.locator('.tether-go-docs .wm-turn-button:visible').nth(1).click({ button: 'right' });
      await page.getByRole('menuitem', { name: 'Go', exact: true }).click();
      await page.waitForFunction(() => (window as any).fixture.calls.filter((c: any) => c.name === 'tether.agent-menu' && c.input.action === 'go').length === 2);
      const goCall = await page.evaluate(() => (window as any).fixture.calls.find((c: any) => c.input.action === 'go'));
      assert.equal(goCall.input.documentId, '00000000-0000-4000-8000-000000000001');
      assert.equal(goCall.input.agentId, 'role');
      await pill.click({ button: 'right' });
      assert.deepEqual(await page.getByRole('menuitem').allTextContents(), ['Rename agent…']);
      assert.equal(await page.locator('.tether-menu-hint').count(), 0);
      await page.getByRole('menuitem', { name: 'Rename agent…' }).click();
      await page.getByRole('textbox', { name: 'Agent name' }).fill('Reviewer');
      await page.getByRole('textbox', { name: 'Agent name' }).press('Enter');
      await page.locator('.host-popover header').filter({hasText:'Reviewer'}).waitFor();
      // Paseo 0.20's popover clips at 440 px and doesn't scroll: the list scrolls itself, so the last of many is reachable.
      await page.evaluate(() => (window as any).fixture.many(20));
      await page.waitForFunction(() => document.querySelectorAll('.tether-go-docs .file-row').length === 20);
      const list = page.locator('.tether-go-docs');
      assert.equal(await list.evaluate(root => root.scrollHeight > root.clientHeight && root.getBoundingClientRect().height <= 440), true, 'The list is bounded within the popover and scrolls');
      await list.evaluate(root => { root.scrollTop = root.scrollHeight; });
      const reachable = await page.evaluate(() => {
        const canvas = document.querySelector('.host-canvas')!.getBoundingClientRect(), rows = document.querySelectorAll('.tether-go-docs .file-row');
        const last = rows[rows.length - 1]!.getBoundingClientRect();
        return last.top >= canvas.top && last.bottom <= canvas.bottom + 0.5;
      });
      assert.equal(reachable, true, 'The last document scrolls into view inside the popover');
      await page.evaluate(() => (window as any).fixture.update());
      await page.waitForFunction(() => document.querySelectorAll('.tether-go-docs .file-row').length === 1); await page.locator('.tether-go-docs [data-state=underway]').first().waitFor();
      const badge = page.locator('.tether-go-docs .wm-turn-button:visible').last(); await badge.focus(); await badge.press('Shift+F10');
      await page.getByRole('menuitem', { name: 'Copy role takeover prompt' }).waitFor(); await page.keyboard.press('Escape');
      await page.evaluate(() => (window as any).fixture.remove()); await pill.waitFor({ state: 'detached' });
      assert.deepEqual(errors, []);
      console.log(`PASS ${name}: Go-docs circular badge, Folio rows, four themes, open without Go, shared menus, live state and membership`);
    } finally { await browser.close(); }
  }
} finally { server.stop(true); await rm(directory, { recursive: true, force: true }); }
