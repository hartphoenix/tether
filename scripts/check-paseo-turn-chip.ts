/** Exercise the real registered Go timeline renderer at the React/host boundary. */
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { chromium, webkit } from 'playwright';
import { PrivateStore } from '../src/storage/private-store';
import { ChatStore } from '../src/chat/store';
import { captureTurnAnnotations } from '../src/server/turn-annotations';
import { builtInDesign } from '../src/shared/themes';

const scratch = await mkdtemp('/tmp/tether-turn-chip-'), owner = new PrivateStore(), store = new ChatStore(owner.db);
const doc = '00000000-0000-4000-8000-000000000001';
store.operate({host:'host',agent:'agent',operation:{kind:'save',draft:{id:'annotation',from:'assistant',quote:'A **selected** passage.',feedback:'Feedback on the passage.'}}});
const captured = captureTurnAnnotations(store,{host:'host',agent:'agent'},'signal',`<tether-turn path="/docs/design.md" document-id="${doc}" signal-id="signal" />`);
const entry = `
import React from ${JSON.stringify(resolve('node_modules/react/index.js'))};
import { createRoot } from ${JSON.stringify(resolve('node_modules/react-dom/client.js'))};
import { registerTurnChip } from ${JSON.stringify(resolve('integrations/paseo/client/turn-chip.tsx'))};
import { setState } from ${JSON.stringify(resolve('integrations/paseo/client/state.ts'))};
import { startSubmittedAnnotations } from ${JSON.stringify(resolve('integrations/paseo/chat/submitted-ui.ts'))};
window.paseoDesktop = {};
let role = {agentId:'role',receiverId:'paseo:agent',name:'Builder',icon:'flame',colorSlot:2,state:'ready'};
const row = () => ({documentId:${JSON.stringify(doc)},path:'/docs/design.md',name:'Design',directory:'/docs',repository:null,pinned:false,missing:false,attentionCount:0,openedAt:1,agents:[role]});
const calls = []; let renderer, transformer, revision = 1, hidden = false;
window.host = {agents:{ref:() => ({refresh:async()=>({agent:{workspaceId:'workspace'}})})}};
window.fixtureRpc = async (name,input) => {
 calls.push({name,input});
 if(name === 'tether.agent-documents') return {rows:hidden?[]:[row()]};
 if(name === 'tether.agent-menu' && input.action === 'chat-available') return {available:true};
 if(name === 'tether.agent-menu' && input.action === 'reach') return {groups:[],create:false};
 return {queued:true};
};
registerTurnChip({addTimelineRenderer(value){renderer=value;return()=>{};},addTimelineTransformer(value){transformer=value;return()=>{};}});
const root = createRoot(document.getElementById('chip'));
const state = {connection:{generation:'generation',tetherPath:'/tether',profile:'test'},folioRevision:revision,status:{connected:true,tether:'daemon',error:null}};
setState(state);
const decorator = startSubmittedAnnotations(); let nativeStopped = false;
window.fixture = {
 calls,
 render(text) {
  const item = transformer.transform({item:{text}}).items[0];
  root.render(React.createElement(renderer.Component,{agentId:'agent',item,theme:{colors:{foreground:'var(--colors-foreground)',border:'var(--colors-border)'}}}));
 },
 role(){role={...role,name:'Reviewer',icon:'cake-slice',colorSlot:5};setState({folioRevision:++revision});},
 missing(){hidden=true;setState({folioRevision:++revision});},
 stopNative(){decorator.dispose();nativeStopped=true;},
 stop(){root.unmount();if(!nativeStopped)decorator.dispose();},
};
`;
const build = await Bun.build({entrypoints:['fixture:turn-chip'],target:'browser',jsx:{runtime:'automatic',development:false},plugins:[{name:'host',setup(builder){
 builder.onResolve({filter:/^fixture:/},args=>({path:args.path,namespace:'fixture'}));
 builder.onLoad({filter:/.*/,namespace:'fixture'},()=>({contents:entry,loader:'tsx',resolveDir:process.cwd()}));
 builder.onResolve({filter:/^react(?:\/jsx-(?:dev-)?runtime)?$/},args=>({path:resolve(args.path === 'react' ? 'node_modules/react/index.js' : `node_modules/${args.path}.js`)}));
 builder.onResolve({filter:/^react-native$/},()=>({path:'view',namespace:'host'}));
 builder.onResolve({filter:/^@getpaseo\/plugin(?:\/client)?$/},args=>({path:args.path.endsWith('/client')?'client':'contracts',namespace:'host'}));
 builder.onLoad({filter:/.*/,namespace:'host'},args=>({contents:args.path==='contracts'?'export const defineRpc=x=>x;export const defineSettings=x=>x;':args.path==='client'?'export const usePaseo=()=>window.host;export const useRpc=contract=>input=>window.fixtureRpc(contract.name,input);':`import React from ${JSON.stringify(resolve('node_modules/react/index.js'))};export const View=React.forwardRef((props,ref)=>React.createElement('div',{...props,ref}));export const Text=props=>React.createElement('span',props);export const Pressable=props=>React.createElement('button',props);export const Platform={OS:'web'};`,loader:'js'}));
}}]});
assert(build.success,String(build.logs));
const source = await build.outputs[0]!.text();
const server = Bun.serve({hostname:'127.0.0.1',port:0,fetch:request=>new URL(request.url).pathname==='/app.js'?new Response(source,{headers:{'content-type':'text/javascript'}}):new Response('<!doctype html><style>body{margin:40px;background:var(--colors-surface0);color:var(--colors-foreground);font:16px/1.5 system-ui} #chip,#native{margin-bottom:30px;max-width:540px}</style><div id="chip" data-testid="user-message" data-message-id="go"></div><div data-testid="agent-chat-scroll"><div id="native" data-testid="user-message"><span data-message-text="true"></span></div></div><script type="module" src="/app.js"></script>',{headers:{'content-type':'text/html'}})});
const screenshots = process.env.TETHER_TURN_SCREENSHOTS;
if(screenshots) await mkdir(screenshots,{recursive:true});
try {
 for(const [name,engine] of Object.entries({chromium,webkit})) {
  const browser=await engine.launch();
  try {
   const page=await browser.newPage({viewport:{width:850,height:850}}),errors:string[]=[];
   page.on('pageerror',error=>errors.push(error.message));
   await page.goto(server.url.href);
   await page.evaluate(({wire,annotations})=>{(window as any).fixture.render(wire);document.querySelector('#native [data-message-text]')!.textContent=annotations;},{wire:captured.text,annotations:captured.annotations!});
   const chip=page.getByRole('button',{name:'Open Tether document: /docs/design.md',exact:true});
   await chip.locator('.tether-go-docs-badge[aria-label="Builder"]').waitFor();
   assert.equal(await page.locator('#chip [data-tether-submitted] strong').textContent(),'selected');
   assert.equal(await page.locator('#chip .tether-submitted-feedback').textContent(),'Feedback on the passage.');
   assert(!await page.locator('#chip').innerText().then(text=>text.includes('<chat-selection')));
   assert.equal(await page.locator('#chip [data-tether-submitted]').innerHTML(),await page.locator('#native [data-tether-submitted]').innerHTML(),'Go uses exactly the ordinary sent annotation rendering');
   for(const theme of ['tether','tether-dark','paseo-midnight','custom']) {
    const colors={...builtInDesign(theme==='custom'?'tether':theme as any)!.colors,...(theme==='custom'?{background:'#f6f0fa',annotation:'#a84667'}:{})};
    await page.evaluate(({colors,dark})=>{for(const [key,value] of Object.entries({surface0:colors.background,surface1:colors.surface,surface2:colors['surface-low'],foreground:colors['on-background'],'foreground-muted':colors['on-surface-variant'],accent:colors.primary,border:colors.outline}))document.documentElement.style.setProperty('--colors-'+key,value);document.documentElement.style.setProperty('--tc-annotation',colors.annotation);document.documentElement.dataset.tetherChatScheme=dark?'dark':'light';},{colors,dark:theme==='tether-dark'||theme==='paseo-midnight'});
    const palette=await chip.evaluate(button=>{const badge=button.querySelector('svg')!;const probe=document.createElement('span');probe.style.color='var(--tether-agent-2)';document.body.append(probe);const result=[getComputedStyle(button).color,getComputedStyle(badge).color,getComputedStyle(probe).color];probe.remove();return result;});
    assert.equal(palette[0],palette[2]);assert.equal(palette[1],palette[2]);
    if(screenshots&&name==='chromium')await page.screenshot({path:join(screenshots,`${theme}-go-annotation.png`)});
   }
   await chip.click();
   assert(await page.evaluate(()=>(window as any).fixture.calls.some((call: {name:string;input:Record<string,unknown>})=>call.name==='tether.open'&&call.input.documentId==='00000000-0000-4000-8000-000000000001'&&call.input.workspaceId==='workspace')));
   await chip.click({button:'right'});
   await page.getByRole('menuitem',{name:'Rename agent…'}).waitFor();
   await page.keyboard.press('Escape');
   await page.evaluate(()=>(window as any).fixture.role());
   await chip.locator('[aria-label="Reviewer"]').waitFor();
   assert.equal(await chip.evaluate(button=>button.style.getPropertyValue('--tether-turn-color')),'var(--tether-agent-5)');
   // Disposing native message decoration must not remove the Go item's shared styles.
   await page.evaluate(()=>(window as any).fixture.stopNative());
   assert.equal(await page.locator('#chip blockquote').evaluate(el=>getComputedStyle(el).borderLeftWidth),'2px');
   await page.evaluate(()=>(window as any).fixture.missing());
   await page.waitForFunction(()=>!document.querySelector('#chip .tether-go-docs-badge'));
   await chip.click();
   assert.equal(await page.locator('#chip .tether-submitted-feedback').textContent(),'Feedback on the passage.');
   await page.evaluate(()=>(window as any).fixture.render('<tether-turn path="/docs/design.md" />'));
   await page.waitForFunction(()=>!document.querySelector('#chip [data-tether-submitted]'));
   await page.evaluate(()=>(window as any).fixture.stop());
   assert.deepEqual(errors,[]);
   console.log(`PASS ${name}: captured Go annotations, shared formatting, role badge/palette, document open, agent menu, live identity, fallback and teardown`);
  } finally {await browser.close();}
 }
} finally {server.stop(true);owner.close();await rm(scratch,{recursive:true,force:true});}
