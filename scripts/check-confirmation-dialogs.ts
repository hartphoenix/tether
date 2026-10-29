/** Native dialog events and focus, using the real Fly handlers and shared confirmation. */
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { chromium, webkit } from 'playwright';
// Keep browser drivers isolated: Bun can stall launching WebKit after Chromium teardown.
if (!process.env.TETHER_BROWSER) {
 for (const engine of ['chromium', 'webkit']) {
  const child = Bun.spawn([process.execPath, import.meta.path], { env: { ...process.env, TETHER_BROWSER: engine }, stdout: 'inherit', stderr: 'inherit' });
  const code = await child.exited;
  if (code) process.exit(code);
 }
 process.exit(0);
}
const entry = `
import { mountFlySettings } from ${JSON.stringify(resolve('src/web/fly-settings.ts'))};
import { requestConfirmation } from ${JSON.stringify(resolve('src/web/confirmation-dialog.ts'))};
import { mountComponentStyles } from ${JSON.stringify(resolve('src/web/component-styles.ts'))};
import { settingsStyles } from ${JSON.stringify(resolve('src/web/settings-styles.ts'))};
import { applyDesign } from ${JSON.stringify(resolve('src/web/themes.ts'))};
import { builtInDesign } from ${JSON.stringify(resolve('src/shared/themes.ts'))};
const theme = new URL(location.href).searchParams.get('theme');
const design = builtInDesign(theme==='custom'?'tether':theme);
if(theme==='custom'){design.colors.background='#f6f0fa';design.colors.primary='#713a82';}
applyDesign(document.documentElement,design.base,design);mountComponentStyles(document);
const style=document.createElement('style');style.textContent=settingsStyles;document.head.append(style);
window.confirm=()=>{throw Error('Native confirm must not be used');};
const state={configured:true,enabled:true,localMachineId:'local',machines:[{id:'local',name:'Mac',connected:true,qualifyPaths:false}],clients:[{id:'machine-client',name:'Paseo',kind:'agent',machineId:'local',revokedAt:null},{id:'browser-client',name:'Browser',kind:'browser',revokedAt:null,expiresAt:0}],attempts:[]};
const calls=[];
const dispose=mountFlySettings(document.getElementById('fly-settings'),async(action,body)=>{calls.push({action,body});return action==='status'?structuredClone(state):{};},true);
let restored=0, backgroundEscapes=0;
document.addEventListener('keydown',event=>{if(event.key==='Escape')backgroundEscapes++;});
document.getElementById('restore').onclick=async()=>{if(await requestConfirmation({message:'This document has been archived. Restore it?',title:'Restore document',confirmLabel:'Restore',trigger:document.getElementById('restore')}))restored++;};
window.fixture={calls,dispose,get restored(){return restored;},get backgroundEscapes(){return backgroundEscapes;}};
`;
const build = await Bun.build({entrypoints:['fixture:confirm'],target:'browser',plugins:[{name:'fixture',setup(builder){
 builder.onResolve({filter:/^fixture:/},args=>({path:args.path,namespace:'fixture'}));
 builder.onLoad({filter:/.*/,namespace:'fixture'},()=>({contents:entry,loader:'ts',resolveDir:process.cwd()}));
}}]});
assert(build.success,String(build.logs));
const source=await build.outputs[0]!.text();
const server=Bun.serve({hostname:'127.0.0.1',port:0,fetch:request=>new URL(request.url).pathname==='/app.js'?new Response(source,{headers:{'content-type':'text/javascript'}}):new Response('<!doctype html><style>body{padding:24px;background:var(--wm-color-background);color:var(--wm-color-on-background);font:14px/1.5 system-ui}</style><button id="restore" class="tether-button">Open archived document</button><main id="fly-settings" class="tether-form"></main><script type="module" src="/app.js"></script>',{headers:{'content-type':'text/html'}})});
const screenshots=process.env.TETHER_SCREENSHOTS;
if(screenshots)await mkdir(screenshots,{recursive:true});
try {
 for(const [name,engine] of Object.entries({chromium,webkit})) {
  if(process.env.TETHER_BROWSER && process.env.TETHER_BROWSER!==name)continue;
  const browser=await engine.launch();
  try {
   const context=await browser.newContext({viewport:{width:1100,height:850}});
   const page=await context.newPage(),errors:string[]=[];
   page.on('pageerror',error=>errors.push(error.message));
   for(const theme of ['tether','tether-dark','paseo-midnight','custom']) for(const target of ['machine','client','restore']) for(const outcome of ['confirm','cancel','escape','close','backdrop','remove','dispose']) {
    if(target==='restore'&&outcome==='dispose')continue;
    await page.goto(`${server.url}?theme=${theme}`);
    await page.getByRole('heading',{name:'Tether Fly',exact:true}).waitFor();
    await page.locator('details').evaluateAll(nodes=>nodes.forEach(node=>(node as HTMLDetailsElement).open=true));
    if(target==='machine')await page.getByRole('button',{name:'Edit Mac',exact:true}).click();
    const trigger=target==='machine'?page.getByRole('form',{name:'Edit Mac',exact:true}).getByRole('button',{name:'Revoke access',exact:true}):target==='client'?page.locator('.client-row').getByRole('button',{name:'Revoke access',exact:true}):page.getByRole('button',{name:'Open archived document',exact:true});
    await trigger.click();
    const dialog=page.getByRole('dialog',{name:target==='restore'?'Restore document':'Revoke access',exact:true});
    await dialog.waitFor();
    assert((await dialog.getAttribute('class'))!.includes('tether-dialog'));
    assert.equal(await dialog.locator('p').textContent(),target==='machine'?'Revoke Mac?\nPaseo (agent)':target==='client'?'Revoke Browser?':'This document has been archived. Restore it?');
    assert.equal(await page.evaluate(()=>(window as any).fixture.calls.filter((call: {action:string})=>call.action.startsWith('revoke')).length+(window as any).fixture.restored),0);
    if(screenshots&&name==='chromium'&&outcome==='cancel')await page.screenshot({path:join(screenshots,`${theme}-${target}-confirm.png`)});
    if(outcome==='confirm')await dialog.getByRole('button',{name:target==='restore'?'Restore':'Revoke access',exact:true}).click();
    else if(outcome==='cancel')await dialog.getByRole('button',{name:'Cancel',exact:true}).click();
    else if(outcome==='escape')await page.keyboard.press('Escape');
    else if(outcome==='close')await dialog.evaluate(node=>(node as HTMLDialogElement).close('confirm'));
    else if(outcome==='backdrop')await page.mouse.click(2,2);
    else if(outcome==='remove')await dialog.evaluate(node=>node.remove());
    else await page.evaluate(()=>(window as any).fixture.dispose());
    await page.waitForFunction(()=>!document.querySelector('dialog'));
    // Let the async handler finish, including a possible Fly refresh.
    await page.waitForTimeout(20);
    const actions=await page.evaluate(()=>(window as any).fixture.calls.filter((call: {action:string})=>call.action.startsWith('revoke')));
    const restores=await page.evaluate(()=>(window as any).fixture.restored);
    assert.equal(actions.length,target!=='restore'&&outcome==='confirm'?1:0,`${name} ${target} ${outcome}: revocation requires confirm`);
    assert.equal(restores,target==='restore'&&outcome==='confirm'?1:0,`${name} ${target} ${outcome}: restoration requires confirm`);
    if(actions.length)assert.deepEqual(actions[0],target==='machine'?{action:'revoke-machine',body:{machineId:'local',clientIds:['machine-client'],confirmed:true}}:{action:'revoke',body:{clientId:'browser-client',confirmed:true}});
    if(outcome==='escape')assert.equal(await page.evaluate(()=>(window as any).fixture.backgroundEscapes),0,'Escape must not reach the reader behind the modal');
    if(outcome!=='confirm')assert(await trigger.evaluate(node=>node===document.activeElement),`${name} ${target} ${outcome}: return focus to trigger`);
   }
   assert.deepEqual(errors,[]);
   await context.close();
   console.log(`PASS ${name}: four themes, machine/client revoke and restore confirmations; explicit confirm, cancel, Escape, close, backdrop, removal, disposal and focus`);
  } finally {await browser.close();}
 }
} finally {server.stop(true);}
