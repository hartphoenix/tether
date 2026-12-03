import "./no-system-browser";
import { EditorView } from '@codemirror/view';
import { JSDOM } from 'jsdom';
import { renderNoteBody } from '../src/web/note-body';
const html=await Bun.file('./src/web/index.html').text();
const dom=new JSDOM(html,{url:'http://localhost/s/test/',pretendToBeVisual:true,runScripts:'outside-only'});
const w=dom.window;
Object.defineProperty(w.HTMLDialogElement.prototype, 'showModal', { value() { this.open = true; } });
Object.defineProperty(w.HTMLDialogElement.prototype, 'close', { value() { this.open = false; this.dispatchEvent(new w.Event('close')); } });
for(const key of ['window','document','navigator','Node','NodeFilter','Element','HTMLElement','HTMLInputElement','HTMLTextAreaElement','HTMLDivElement','HTMLButtonElement','DocumentFragment','MutationObserver','DOMParser','getComputedStyle','Event','KeyboardEvent','MouseEvent','Range','ShadowRoot','SVGElement','location','history']) (globalThis as any)[key]=key==='window'?w:(w as any)[key];
for(const key of ['requestAnimationFrame','cancelAnimationFrame','addEventListener','removeEventListener']) (globalThis as any)[key]=(w as any)[key].bind(w);
(globalThis as any).ResizeObserver=class{observe(){} unobserve(){} disconnect(){}};
(globalThis as any).IntersectionObserver=class{
 constructor(private callback: IntersectionObserverCallback) {}
 observe(target: Element){queueMicrotask(()=>this.callback([{target,isIntersecting:true} as IntersectionObserverEntry],this as any));}
 unobserve(){} disconnect(){}
};
(w as any).matchMedia=()=>({matches:true,addEventListener(){},removeEventListener(){}});
Object.defineProperty(w.document,'fonts',{value:{ready:Promise.resolve(),addEventListener(){},removeEventListener(){}}});
(w.navigator as any).sendBeacon=()=>true;
Range.prototype.getBoundingClientRect=()=>({left:0,right:0,top:0,bottom:0,width:0,height:0} as DOMRect);
Range.prototype.getClientRects=()=>[] as any;
w.HTMLElement.prototype.scrollTo = function(options?: ScrollToOptions | number, y?: number) {
 this.scrollTop = typeof options === 'number' ? y ?? 0 : options?.top ?? this.scrollTop;
 this.scrollLeft = typeof options === 'number' ? options : options?.left ?? this.scrollLeft;
};
let doc={path:'/tmp/workflow.md',body:'---\ntitle: Test\n---\n\n# Heading\r\n\n[Guide](guide.md) and `code`.\n\nA \\$100 stock costs **only** \\$3.\n\n- list\n',bodyRevision:'sha256:original',ledgerRevision:'empty',annotations:{threads:[]}};
let preferences={theme:'tether',customThemes:[],uiScale:1,noteTextSize:16};
const writes:string[]=[];
const openedLinks: unknown[] = [];
let revisionChain: unknown = { base: null, revisions: [] };
const reviewed: string[] = [];
(globalThis as any).fetch=async(url:string,options:any={})=>{
 const path=new URL(url,w.location.href).pathname;
 if(path.endsWith('/open')){const link=JSON.parse(options.body);openedLinks.push(link);if(link.target==='archived.md'&&!link.restoreArchived)return Response.json({error:{message:'Restore required',code:'restore_required'}},{status:409});return Response.json({});}
 if(path.endsWith('/revisions'))return Response.json(revisionChain);
 if(path.endsWith('/identities'))return Response.json({identities:[{id:'author',name:'Builder',icon:'balloon',colorSlot:2,kind:'agent'}],identityRevision:1});
 if(path.endsWith('/reviewed')){reviewed.push(JSON.parse(options.body).bodyRevision);return Response.json({saved:true});}
 if(path.endsWith('/bootstrap'))return Response.json({document:doc,preferences,capabilities:{},scroll:0,zoom:100});
 if(path.endsWith('/preferences'))return Response.json(preferences);
 if(path.endsWith('/file')){if(options.method==='PUT'){const request=JSON.parse(options.body);if(request.expectedBodyRevision!==doc.bodyRevision)return Response.json({error:{message:'Conflict'}},{status:409});writes.push(request.content);doc={...doc,body:request.content,bodyRevision:'sha256:'+writes.length};}return Response.json(doc);}
 if(path.endsWith('/annotations'))return Response.json({...doc,annotations:{threads:[]}});
 if(path.endsWith('/draft')||path.endsWith('/position'))return Response.json({});
 return Response.json({});
};
const build=await Bun.build({entrypoints:['./src/web/app.ts'],target:'browser',format:'iife'});
if(!build.success)throw new Error(String(build.logs));
(w as any).fetch=globalThis.fetch;
(w as any).structuredClone=structuredClone;
// The reader's event socket: it sends the document's state on opening, and again on `announce()`.
const sockets: any[] = [];
const documentEvent = () => JSON.stringify({type:'document',path:doc.path,bodyRevision:doc.bodyRevision,ledgerRevision:doc.ledgerRevision,acknowledgementRevision:'',identityRevision:1});
(w as any).WebSocket = class {
 onopen?: () => void; onmessage?: (message: { data: string }) => void; onclose?: () => void;
 constructor() { sockets.push(this); setTimeout(() => { this.onopen?.(); this.onmessage?.({ data: documentEvent() }); }, 0); }
 close() { sockets.splice(sockets.indexOf(this), 1); setTimeout(() => this.onclose?.(), 0); }
};
const announce = () => { for (const socket of sockets) socket.onmessage?.({ data: documentEvent() }); };
(w as any).TextEncoder=TextEncoder;
(w as any).TextDecoder=TextDecoder;
(w as any).ResizeObserver=(globalThis as any).ResizeObserver;
(w as any).IntersectionObserver=(globalThis as any).IntersectionObserver;
w.eval(await build.outputs.find(x=>x.path.endsWith('.js'))!.text());
const wait=async(check:()=>boolean)=>{for(let i=0;i<500;i++){if(check())return;await Bun.sleep(20);}throw new Error('Timed out: '+document.querySelector('#notice')?.textContent);};
await wait(()=>!!document.querySelector('.ProseMirror')&&!(document.querySelector('#editor') as HTMLElement)?.inert);
// Same-document navigation scrolls without resetting the host tab's URL state.
let scrolled = false;
const heading = document.querySelector<HTMLElement>('#heading')!;
heading.scrollIntoView = () => { scrolled = true; };
const anchorLink = document.createElement('a');
anchorLink.href = '#heading';
document.querySelector('#editor')!.append(anchorLink);
const beforeUrl = w.location.href;
anchorLink.click();
anchorLink.remove();
if (!scrolled || w.location.href !== beforeUrl) throw new Error('Heading link failed to scroll without navigating');
// Notes are portaled outside the editor in drawers, viewers and floating windows.
// They must enter the very same local-link handler as document links.
for (const className of ['wm-annotation-rail', 'wm-diagram-viewer', 'wm-note-popover']) {
 const surface = document.createElement('div'); surface.className = className;
 const body = renderNoteBody('[[notes.md|Notes]] [PDF](report.pdf) [heading](#heading)');
 surface.append(body); document.body.append(surface);
 const links = body.querySelectorAll('a');
 links[0]!.click(); links[1]!.click();
 scrolled = false; links[2]!.click();
 if (!scrolled || w.location.href !== beforeUrl) throw new Error('Note heading link navigated instead of scrolling');
 surface.remove();
}
await wait(() => openedLinks.length === 6);
if (JSON.stringify(openedLinks) !== JSON.stringify(Array.from({length:3}, () => [
 {target:'notes.md|Notes',format:'wikilink'}, {target:'report.pdf',format:'markdown'},
]).flat())) throw new Error('Notes did not reuse document link opening');
// Archived links must never restore on cancellation or dismissal.
for (const outcome of ['confirm', 'cancel', 'escape', 'close', 'remove', 'backdrop']) {
 const body = renderNoteBody('[Archived](archived.md)'); document.body.append(body);
 const link = body.querySelector('a')!; link.focus(); link.click();
 await wait(() => !!document.querySelector('dialog[open]'));
 const dialog = document.querySelector<HTMLDialogElement>('dialog')!;
 if (dialog.querySelector('p')!.textContent !== 'This document has been archived. Restore it?') throw new Error('Restore wording changed');
 const before = openedLinks.filter((link: any) => link.restoreArchived).length;
 const confirm = dialog.querySelector<HTMLButtonElement>('button')!;
 if (outcome === 'confirm') confirm.click();
 else if (outcome === 'cancel') dialog.querySelectorAll<HTMLButtonElement>('button')[1]!.click();
 else if (outcome === 'escape') dialog.dispatchEvent(new w.Event('cancel', {cancelable:true}));
 else if (outcome === 'close') dialog.close('confirm');
 else if (outcome === 'remove') dialog.remove();
 else dialog.dispatchEvent(new w.MouseEvent('click', {clientX:-1,clientY:-1}));
 if (outcome !== 'confirm') confirm.click();
 await Bun.sleep(0);
 const restores = openedLinks.filter((link: any) => link.restoreArchived);
 if (restores.length !== before + (outcome === 'confirm' ? 1 : 0)) throw new Error(`Restore requires explicit confirm: ${outcome}`);
 if (document.activeElement !== link) throw new Error(`Restore dialog lost trigger focus: ${outcome}`);
 if (document.querySelector('dialog')) throw new Error('Restore dialog was not removed');
 body.remove();
}
(document.querySelector('#source') as HTMLButtonElement).click();
await wait(()=>!!document.querySelector('.wm-source-editor'));
const input=EditorView.findFromDOM(document.querySelector('.wm-source-editor')!)!;
if(input.state.sliceDoc()!==doc.body||writes.length)throw new Error('Opening source rewrote bytes');
const sourceSpans=[...input.contentDOM.querySelectorAll('span')];
for(const token of ['#','**','guide.md','`']) {
 if(!sourceSpans.some(span=>span.textContent===token&&span.className))throw new Error('Missing source color: '+token);
}
if(sourceSpans.some(span=>span.textContent==='Heading'||span.textContent==='only'))throw new Error('Source coloring styled ordinary prose');
const originalSource=input.state.sliceDoc();
input.dispatch({changes:{from:input.state.doc.length,insert:'\nSource edit with \\$42.\n'}});
const changedSource=input.state.sliceDoc();
input.contentDOM.dispatchEvent(new w.KeyboardEvent('keydown',{key:'z',code:'KeyZ',ctrlKey:true,bubbles:true,cancelable:true}));
if(input.state.sliceDoc()!==originalSource)throw new Error('Source undo failed');
input.contentDOM.dispatchEvent(new w.KeyboardEvent('keydown',{key:'y',code:'KeyY',ctrlKey:true,bubbles:true,cancelable:true}));
if(input.state.sliceDoc()!==changedSource)throw new Error('Source redo failed');
await wait(()=>writes.length===1);
if(writes[0]!==input.state.sliceDoc())throw new Error('Source save normalized the body');
(document.querySelector('#source') as HTMLButtonElement).click();
await wait(()=>!document.querySelector('.wm-source-editor'));
if(writes.length!==1)throw new Error('Returning to reader rewrote source');
// Reviewing external changes never rewrites them: the reader adopts the disk body and Done only ends review.
const external='## Updated heading\n\nA \\$5 **price**.\n\n- [ ] Keep unchecked\n\n```js\nconst value = 1;\n```\n\n| a | b |\n|---|---|\n| 1 | 2 |\n';
revisionChain={base:{bodyRevision:doc.bodyRevision,body:doc.body},revisions:[{bodyRevision:'sha256:external',parentRevision:doc.bodyRevision,body:external,authorId:'author',open:false}]};
doc={...doc,body:external,bodyRevision:'sha256:external'};
announce();
await wait(()=>!document.querySelector<HTMLButtonElement>('#save-review')!.hidden);
await wait(()=>[...document.querySelectorAll<HTMLElement>('.tether-review-inserted')].some(node=>node.getAttribute('style')?.includes('--tether-agent-2')));
const bodyEditor = document.querySelector<HTMLElement>('.ProseMirror')!;
bodyEditor.focus();
const bodyBeforeAttempt = bodyEditor.textContent;
const focusBeforeAttempt = document.activeElement;
for (const event of [
 new w.KeyboardEvent('keydown', {key:'q', bubbles:true, cancelable:true}),
 new w.KeyboardEvent('keydown', {key:'Backspace', bubbles:true, cancelable:true}),
 new w.KeyboardEvent('keydown', {key:'z', metaKey:true, bubbles:true, cancelable:true}),
 new w.Event('beforeinput', {bubbles:true, cancelable:true}),
 new w.Event('compositionstart', {bubbles:true, cancelable:true}),
 new w.Event('paste', {bubbles:true, cancelable:true}),
 new w.Event('cut', {bubbles:true, cancelable:true}),
 new w.Event('drop', {bubbles:true, cancelable:true}),
]) {
 bodyEditor.dispatchEvent(event);
 if (!event.defaultPrevented) throw new Error('Review did not block '+event.type);
}
const checkbox = bodyEditor.querySelector<HTMLElement>('.label-wrapper:has(.unchecked)')!;
if (!checkbox) throw new Error('Missing task checkbox');
checkbox.dispatchEvent(new w.MouseEvent('pointerdown', {bubbles:true, cancelable:true}));
const formatting = document.querySelector<HTMLElement>('.top-bar-item')!;
formatting.dispatchEvent(new w.MouseEvent('pointerdown', {bubbles:true, cancelable:true}));
const nestedCode = bodyEditor.querySelector<HTMLElement>('.cm-content')!;
if (!nestedCode) throw new Error('Missing nested code editor');
const codeInput = new w.KeyboardEvent('keydown', {key:'x', bubbles:true, cancelable:true});
nestedCode.dispatchEvent(codeInput);
if (!codeInput.defaultPrevented || bodyEditor.textContent !== bodyBeforeAttempt || !checkbox.querySelector('.unchecked')) throw new Error('Blocked edit changed the document');
if (document.activeElement !== focusBeforeAttempt) throw new Error('Blocked edit stole focus');
const instruction = document.querySelector<HTMLElement>('.wm-review-editing')!;
if (instruction.hidden || instruction.textContent !== 'Finish reviewing or mark all as seen to edit.') throw new Error('Missing review editing instruction');
// A count refresh must not erase the persistent instruction.
(document.querySelector('#next-change') as HTMLButtonElement).click();
if (instruction.hidden) throw new Error('Review navigation erased the instruction');
const finishInline = instruction.querySelector<HTMLButtonElement>('button')!;
if (finishInline.title !== 'Mark all remaining changes as seen' || !finishInline.style.cursor.includes('data:image/svg+xml')) throw new Error('Inline finish lost acceptance feedback');
finishInline.click();
await wait(()=>document.querySelector<HTMLElement>('#conflict')!.hidden);
if (document.activeElement !== bodyEditor || !instruction.hidden) throw new Error('Finishing review did not restore editing focus');
await wait(()=>reviewed.includes('sha256:external'));
await new Promise(resolve=>setTimeout(resolve,800));
if(writes.length!==1)throw new Error('Reviewing external changes wrote the file: '+JSON.stringify(writes.slice(1)));
(document.querySelector('#source') as HTMLButtonElement).click();
await wait(()=>!!document.querySelector('.wm-source-editor'));
const conflictedSource=EditorView.findFromDOM(document.querySelector('.wm-source-editor')!)!;
doc={...doc,body:'Newer disk content\n',bodyRevision:'sha256:newer'};
conflictedSource.dispatch({changes:{from:conflictedSource.state.doc.length,insert:'Unsaved local change'}});
await wait(()=>!document.querySelector<HTMLElement>('#conflict')!.hidden);
if(Number(writes.length)!==1||!conflictedSource.state.sliceDoc().endsWith('Unsaved local change'))throw new Error('Source conflict lost a draft or overwrote disk');
console.log('Reader workflows passed: exact source saves, attributed review without rewrites, review retention, and source conflicts.');
w.dispatchEvent(new w.Event('pagehide'));dom.window.close();
