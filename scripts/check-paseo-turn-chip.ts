import "./no-system-browser";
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
import { flushSync } from ${JSON.stringify(resolve('node_modules/react-dom/index.js'))};
import { registerTurnChip } from ${JSON.stringify(resolve('integrations/paseo/client/turn-chip.tsx'))};
import { setState } from ${JSON.stringify(resolve('integrations/paseo/client/state.ts'))};
import { startSubmittedAnnotations } from ${JSON.stringify(resolve('integrations/paseo/chat/submitted-ui.ts'))};
window.paseoDesktop = {};
let role = {agentId:'role',receiverId:'paseo:agent',name:'Builder',icon:'flame',colorSlot:2,state:'ready'};
let title = 'Design';
const row = () => ({documentId:${JSON.stringify(doc)},path:'/docs/design.md',name:title,directory:'/docs',repository:null,pinned:false,missing:false,attentionCount:0,openedAt:1,agents:[{...role,agentId:'other-role',receiverId:'paseo:other',name:'Unrelated agent',icon:'notebook-pen',colorSlot:8},role]});
const calls = []; let renderer, transformer, revision = 1, hidden = false;
window.host = {agents:{ref:() => ({refresh:async()=>({agent:{workspaceId:'workspace'}})})}};
window.fixtureRpc = async (name,input) => {
 calls.push({name,input});
 if(name === 'tether.agent-documents') return {rows:hidden?[]:[row()],revealFiles:true};
 if(name === 'tether.agent-menu' && input.action === 'chat-available') return {available:true};
 if(name === 'tether.agent-menu' && input.action === 'reach') return {groups:[],create:false};
 return {queued:true};
};
registerTurnChip({addTimelineRenderer(value){renderer=value;return()=>{};},addTimelineTransformer(value){transformer=value;return()=>{};}});
const root = createRoot(document.getElementById('chip'));
// The agents with Go documents, as Tether sends them over the plugin's live connection.
const goAgents = () => ({'paseo:agent':{agentId:role.agentId,receiverId:role.receiverId,name:role.name,icon:role.icon,colorSlot:role.colorSlot}});
const state = {connection:{generation:'generation',tetherPath:'/tether',profile:'test'},folioRevision:revision,status:{connected:true,tether:'daemon',error:null},goAgents:goAgents()};
setState(state);
const decorator = startSubmittedAnnotations(); let nativeStopped = false;
window.fixture = {
 calls,
 render(text) {
  const item = transformer.transform({item:{text}}).items[0];
  // Rendered at once, effects included, so a check never reads the chip the previous item left.
  flushSync(()=>root.render(React.createElement(renderer.Component,{agentId:'agent',item,theme:{colors:{foreground:'var(--colors-foreground)',border:'var(--colors-border)'}}})));
 },
 names(agentName){role={...role,name:agentName};setState({goAgents:goAgents()});},
 role(){role={...role,name:'Reviewer',icon:'cake-slice',colorSlot:5};setState({goAgents:goAgents()});},
 missing(){hidden=true;setState({goAgents:{}});},
 // K more chips for the same agent, in their own roots.
 renderMany(text,count){
  for(let index=0;index<count;index++){const mount=document.createElement('div');mount.className='extra-chip';document.body.append(mount);
   const item=transformer.transform({item:{text}}).items[0];createRoot(mount).render(React.createElement(renderer.Component,{agentId:'agent',item,theme:{colors:{foreground:'var(--colors-foreground)',border:'var(--colors-border)'}}}));}
 },
 bump(){setState({folioRevision:++revision});},
 lists(){return calls.filter(call=>call.name==='tether.agent-documents').length;},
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
 builder.onLoad({filter:/.*/,namespace:'host'},args=>({contents:args.path==='contracts'?'export const defineRpc=x=>x;export const defineSettings=x=>x;export const defineSubscription=x=>x;':args.path==='client'?'export const usePaseo=()=>window.host;export const useRpc=contract=>input=>window.fixtureRpc(contract.name,input);':`import React from ${JSON.stringify(resolve('node_modules/react/index.js'))};export const View=React.forwardRef((props,ref)=>React.createElement('div',{...props,ref}));export const Text=props=>React.createElement('span',props);export const Pressable=props=>React.createElement('button',props);export const Platform={OS:'web'};`,loader:'js'}));
}}]});
assert(build.success,String(build.logs));
const source = await build.outputs[0]!.text();
const server = Bun.serve({hostname:'127.0.0.1',port:0,fetch:request=>new URL(request.url).pathname==='/app.js'?new Response(source,{headers:{'content-type':'text/javascript'}}):new Response('<!doctype html><style>body{margin:40px;background:var(--colors-surface0);color:var(--colors-foreground);font:16px/1.5 system-ui} #chip,#native{margin-bottom:30px;width:100%}.native-user-bubble{box-sizing:border-box;width:fit-content;max-width:100%;margin-left:auto;background:var(--colors-surface3);border-radius:16px 2px 16px 16px;padding:16px}</style><div id="chip" data-testid="user-message" data-message-id="go"></div><div data-testid="agent-chat-scroll"><div id="native" data-testid="user-message"><div class="native-user-bubble"><span data-message-text="true"></span></div></div></div><script type="module" src="/app.js"></script>',{headers:{'content-type':'text/html'}})});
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
   // A Go from an older Tether carries no title: the chip names the file until its menu loads the row. Its agent
   // comes from what Tether sent: it lists nothing.
   assert.equal(await chip.locator(':scope > span:last-child').textContent(),'Builder → design');
   assert.deepEqual(await chip.locator(':scope > span:last-child strong').allTextContents(),['Builder','design']);
   assert.equal(await page.locator('#chip [data-tether-submitted] strong').textContent(),'selected');
   assert.equal(await page.locator('#chip .tether-submitted-feedback').textContent(),'Feedback on the passage.');
   assert(!await page.locator('#chip').innerText().then(text=>text.includes('<chat-selection')));
   assert.equal(await page.locator('#chip [data-tether-submitted]').innerHTML(),await page.locator('#native [data-tether-submitted]').innerHTML(),'Go uses exactly the ordinary sent annotation rendering');
   for(const theme of ['tether','tether-dark','paseo-midnight','custom']) {
    const colors={...builtInDesign(theme==='custom'?'tether':theme as any)!.colors,...(theme==='custom'?{background:'#f6f0fa',annotation:'#a84667'}:{})};
    // Tether custom themes map inline-area to Paseo's control surface.
    const surface3 = theme === 'paseo-midnight' ? '#3c3e4c' : colors['inline-area'];
    await page.evaluate(({colors,dark,surface3})=>{for(const [key,value] of Object.entries({surface0:colors.background,surface1:colors.surface,surface2:colors['surface-low'],surface3,foreground:colors['on-background'],'foreground-muted':colors['on-surface-variant'],accent:colors.primary,border:colors.outline}))document.documentElement.style.setProperty('--colors-'+key,value);document.documentElement.style.setProperty('--tc-annotation',colors.annotation);document.documentElement.dataset.tetherChatScheme=dark?'dark':'light';},{colors,surface3,dark:theme==='tether-dark'||theme==='paseo-midnight'});
    const palette=await chip.evaluate(button=>{const badge=button.querySelector('svg')!;const probe=document.createElement('span');probe.style.color='var(--tether-agent-2)';document.body.append(probe);const result=[getComputedStyle(button).color,getComputedStyle(badge).color,getComputedStyle(probe).color];probe.remove();return result;});
    assert.equal(palette[0],palette[2]);assert.equal(palette[1],palette[2]);
    const presentation = await page.evaluate(() => {
      const bubble = document.querySelector<HTMLElement>('#chip .tether-chat-user-turn')!;
      const native = document.querySelector<HTMLElement>('#native .native-user-bubble')!;
      const button = bubble.querySelector<HTMLButtonElement>('button')!;
      const label = button.lastElementChild!.getBoundingClientRect(), badge = button.firstElementChild!.getBoundingClientRect();
      const box = bubble.getBoundingClientRect(), chip = button.getBoundingClientRect();
      const metrics = (el: HTMLElement) => { const css = getComputedStyle(el); return [css.backgroundColor, css.paddingTop, css.paddingRight, css.borderTopLeftRadius, css.borderTopRightRadius, css.borderBottomRightRadius]; };
      return { actual: metrics(bubble), expected: metrics(native), right: box.right, parentRight: document.querySelector('#chip')!.getBoundingClientRect().right,
        enclosed: [...bubble.children].every(el => { const rect = el.getBoundingClientRect(); return rect.left >= box.left && rect.right <= box.right && rect.top >= box.top && rect.bottom <= box.bottom; }),
        centered: Math.abs((label.top + label.bottom) / 2 - (badge.top + badge.bottom) / 2) < .6 && Math.abs((label.top + label.bottom) / 2 - (chip.top + chip.bottom) / 2) < .6 };
    });
    assert.notEqual(presentation.actual[0],'rgba(0, 0, 0, 0)',`${theme}: user bubble must have a background`);
    assert.deepEqual(presentation.actual,presentation.expected,`${theme}: Go turn matches the native user bubble`);
    assert(Math.abs(presentation.right - presentation.parentRight) < 1,`${theme}: Go turn must align right`);
    assert(presentation.enclosed,`${theme}: annotations and chips must be inside the user bubble`);
    assert(presentation.centered,`${theme}: chip label must be vertically centered with its badge`);
    assert((await chip.locator('strong').evaluateAll(nodes=>nodes.map(node=>Number(getComputedStyle(node).fontWeight)))).every(weight=>weight>=600),`${theme}: both names must render bold`);
    if(screenshots&&name==='chromium')await page.screenshot({path:join(screenshots,`${theme}-go-annotation.png`)});
    const agentName = 'Research coordinator with a very long registered agent name';
    await page.evaluate(agentName => (window as any).fixture.names(agentName), agentName);
    await chip.getByText(agentName,{exact:true}).waitFor();
    assert.deepEqual(await chip.locator('strong').allTextContents(),[agentName,'design']);
    for (const width of [360,220,160,96]) {
      await page.locator('#chip').evaluate((el,width) => { (el as HTMLElement).style.width = width+'px'; (el as HTMLElement).style.marginLeft = 'auto'; },width);
      const layout = await chip.evaluate(button => {
        const label = button.querySelector<HTMLElement>('.tether-turn-label')!, badge = button.querySelector<HTMLElement>('.tether-go-docs-badge')!;
        const box = button.getBoundingClientRect(), frame = button.closest('.tether-chat-user-turn')!.getBoundingClientRect(), icon = badge.getBoundingClientRect();
        const css = getComputedStyle(label);
        return {chipFits:box.left >= frame.left && box.right <= frame.right, badgeFits:icon.left >= box.left && icon.right <= box.right,
          clipped:label.scrollWidth > label.clientWidth, ellipsis:css.textOverflow, hidden:css.overflowX,
          bold:[...label.querySelectorAll('strong')].every(el => Number(getComputedStyle(el).fontWeight)>=600), pageFits:document.documentElement.scrollWidth<=innerWidth};
      });
      assert(layout.chipFits && layout.badgeFits && layout.pageFits,`${theme} ${width}px: entire chip and badge must fit: ${JSON.stringify(layout)}`);
      assert(layout.clipped && layout.ellipsis==='ellipsis' && layout.hidden==='hidden' && layout.bold,`${theme} ${width}px: truncate the composite label while keeping both names bold`);
      if(screenshots&&name==='chromium'&&width===220)await page.screenshot({path:join(screenshots,`${theme}-long-go-chip.png`)});
    }
    await page.locator('#chip').evaluate(el => { (el as HTMLElement).style.width = ''; (el as HTMLElement).style.marginLeft = ''; });
    await page.evaluate(() => (window as any).fixture.names('Builder'));
    await chip.getByText('Builder',{exact:true}).waitFor();

   }
   // A Go with a request: the chip becomes a card holding the request's full text, with no label.
   const request = "this study is ready to become a build spec. let's clean up conversational residue, and make sure all decisions show their reasoning";
   const requestWire = (value: string | string[]) => `<tether-review>${JSON.stringify({request:value}).replaceAll('<','\\u003c')}</tether-review>\n\n<tether-turn path="/docs/design.md" document-id="${doc}" signal-id="signal-request" />`;
   for(const theme of ['tether','tether-dark']) {
    const colors=builtInDesign(theme as any)!.colors;
    await page.evaluate(({colors,dark})=>{for(const [key,value] of Object.entries({surface0:colors.background,surface1:colors.surface,surface2:colors['surface-low'],surface3:colors['inline-area'],foreground:colors['on-background'],'foreground-muted':colors['on-surface-variant'],accent:colors.primary,border:colors.outline}))document.documentElement.style.setProperty('--colors-'+key,value);document.documentElement.dataset.tetherChatScheme=dark?'dark':'light';},{colors,dark:theme==='tether-dark'});
    // A press carrying a request the agent didn't receive shows both, the earlier first.
    for(const [label,value] of [['short','tighten section 2'],['long',request],['carried',['the earlier note, from a Go that failed','tighten section 2']]] as const) {
     const texts=typeof value==='string'?[value]:[...value];
     await page.evaluate(wire=>(window as any).fixture.render(wire),requestWire(value as string | string[]));
     const card=page.locator('#chip button.tether-turn-card');
     await card.locator('.tether-go-docs-badge[aria-label="Builder"]').waitFor();
     assert.deepEqual(await card.locator('.tether-turn-request').allTextContents(),texts);
     assert(!/request/i.test(await card.innerText().then(value=>texts.reduce((rest,text)=>rest.replace(text,''),value))),'the card does not label the request');
     const notes=await card.locator('.tether-turn-request').evaluateAll(nodes=>nodes.map(node=>node.getBoundingClientRect()).map(rect=>({left:rect.left,top:rect.top,bottom:rect.bottom})));
     assert(notes.every((note,index)=>Math.abs(note.left-notes[0]!.left)<.6&&(index===0||note.top>=notes[index-1]!.bottom-.5)),`${theme} ${label}: notes stack in order, aligned`);
     const layout=await card.evaluate(button=>{
      const label=button.querySelector('.tether-turn-label')!.getBoundingClientRect(),body=button.querySelector('.tether-turn-request')!.getBoundingClientRect(),badge=button.querySelector('.tether-go-docs-badge')!.getBoundingClientRect(),box=button.getBoundingClientRect(),frame=button.closest('.tether-chat-user-turn')!.getBoundingClientRect();
      const css=getComputedStyle(button),probe=document.createElement('span');probe.style.color='var(--tether-agent-2)';document.body.append(probe);const agent=getComputedStyle(probe).color;probe.remove();
      return {aligned:Math.abs(label.left-body.left)<.6,below:body.top>=label.bottom-.5,badgeFirst:badge.right<=label.left,inside:body.right<=box.right&&box.left>=frame.left&&box.right<=frame.right,border:css.borderTopColor===agent,lines:Math.round(body.height/parseFloat(getComputedStyle(button.querySelector('.tether-turn-request')!).lineHeight||'20'))};
     });
     assert(layout.aligned&&layout.below&&layout.badgeFirst&&layout.inside&&layout.border,`${theme} ${label}: the request sits below the label, aligned with it, inside the agent-colored card: ${JSON.stringify(layout)}`);
     if(screenshots&&name==='chromium')await page.locator('#chip').screenshot({path:join(screenshots,`${theme}-go-request-${label}.png`)});
    }
   }
   // A Go without a request keeps the pill.
   await page.evaluate(wire=>(window as any).fixture.render(wire),captured.text);
   await chip.locator('.tether-go-docs-badge[aria-label="Builder"]').waitFor();
   assert.equal(await page.locator('#chip .tether-turn-card, #chip .tether-turn-request').count(),0);
   // A Go carries its document's title, which the chip shows without listing anything.
   const lists = await page.evaluate(()=>(window as any).fixture.lists());
   await page.evaluate(wire=>(window as any).fixture.render(wire),`<tether-turn path="/docs/design.md" document-id="${doc}" signal-id="signal-titled" agent="Builder" title="Design &amp; build plan" />`);
   await page.locator('#chip').getByText('Design & build plan',{exact:true}).waitFor();
   assert.equal(await page.evaluate(()=>(window as any).fixture.lists()),lists,'A carried title needs no list');
   await page.evaluate(wire=>(window as any).fixture.render(wire),captured.text);
   await chip.locator('.tether-go-docs-badge[aria-label="Builder"]').waitFor();
   // Mounting chips and Folio changes list nothing; opening one chip's menu lists that agent's documents once,
   // and menus opened together share the one load.
   await page.evaluate(wire=>{(window as any).fixture.renderMany(wire,4);for(let n=0;n<5;n++)(window as any).fixture.bump();},captured.text);
   await page.locator('.extra-chip .tether-go-docs-badge').nth(3).waitFor();
   await page.waitForTimeout(100);
   assert.equal(await page.evaluate(()=>(window as any).fixture.lists()),0,'No chip lists documents to draw itself');
   await page.evaluate(()=>{for(const button of [...document.querySelectorAll<HTMLButtonElement>('.extra-chip button')].slice(0,2))button.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,clientX:20,clientY:20}));});
   await page.getByRole('menuitem',{name:'Rename agent…'}).first().waitFor();
   assert.equal(await page.evaluate(()=>(window as any).fixture.lists()),1,'Two menus opened together share one load');
   await page.keyboard.press('Escape');
   await page.evaluate(()=>{for(const mount of document.querySelectorAll('.extra-chip'))mount.remove();});
   await chip.click();
   assert(await page.evaluate(()=>(window as any).fixture.calls.some((call: {name:string;input:Record<string,unknown>})=>call.name==='tether.open'&&call.input.documentId==='00000000-0000-4000-8000-000000000001'&&call.input.workspaceId==='workspace')));
   await chip.click({button:'right'});
   await page.getByRole('menuitem',{name:'Rename agent…'}).waitFor();
   // The menu's load gave the older Go its title.
   await chip.getByText('Design',{exact:true}).waitFor();
   assert.equal(await page.getByRole('menuitem', {name:'Go to agent chat'}).count(),0);
   await page.keyboard.press('Escape');
   await page.evaluate(()=>(window as any).fixture.role());
   await chip.locator('[aria-label="Reviewer"]').waitFor();
   assert.equal(await chip.locator(':scope > span:last-child').textContent(),'Reviewer → Design');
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
   assert.equal(await page.locator('#chip .tether-chat-user-turn button').count(),1,'Go without staged annotations retains its user bubble');
   await page.evaluate(()=>(window as any).fixture.stop());
   assert.deepEqual(errors,[]);
   console.log(`PASS ${name}: captured Go annotations, shared formatting, role badge/palette, document open, agent menu, live identity, fallback and teardown`);
  } finally {await browser.close();}
 }
} finally {server.stop(true);owner.close();await rm(scratch,{recursive:true,force:true});}
