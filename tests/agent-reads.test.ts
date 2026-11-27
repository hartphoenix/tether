import { describe, expect, test } from "bun:test";
import { AgentReads, CHANGES_MISSING, type AgentPageOptions } from "../src/documents/agent-reads";
import { bodyRevision, createAnchor, type AnnotationEvent } from "../src/core/index";
import { PrivateStore, REVIEW_CURSOR_LIFETIME_MS } from "../src/storage/private-store";

const path="/tmp/agent-read.md",body="# Heading\n\nA unique passage.\n",revision=bodyRevision(body);
function fixture(text="A question",replyCount=0) {
  const store=new PrivateStore();store.ensureDocument(path);
  const anchor=createAnchor("Heading\nA unique passage.",8,24,revision);
  const events:AnnotationEvent[]=[{type:"comment",id:"comment-1",seq:1,actor:"hart",createdAt:new Date().toISOString(),anchor,body:text}];
  for(let i=0;i<replyCount;i++)events.push({type:"reply",id:`reply-${i}`,seq:i+2,actor:i%2?"assistant":"hart",createdAt:new Date().toISOString(),threadId:"comment-1",body:`Reply ${i}`});
  store.replaceEvents(path,events);return {store,reads:new AgentReads(store)};
}
const size=(value:unknown)=>Buffer.byteLength(JSON.stringify(value));
/** Acknowledge the last review shown to the agent, as `acknowledge` with no cursor does. */
const ack=(store:PrivateStore,consumer="assistant")=>store.acknowledge(path,consumer,consumer,store.lastObservation(path,consumer)!);
/** Record a version as Tether stores what it reads and saves. */
const version=(store:PrivateStore,text:string,author:string|null=null,baseline:string|null=null)=>store.bodyRevisions.record(store.document(path)!.id,text,author,Date.now(),null,baseline);
const now=()=>new Date().toISOString();
const reviewOf=(reads:AgentReads,text:string,options:Partial<Parameters<AgentReads["shownReview"]>[2]>={})=>reads.shownReview(path,text,{actor:"assistant",...options});
const threadOf=(reads:AgentReads,text:string|null,id:string,options:AgentPageOptions={})=>reads.thread(path,text,id,{actor:"assistant",...options});
/** The changed lines from `from` to `to`, as the agent's next review shows them after it reviewed `from`. */
const changesFrom=(store:PrivateStore,reads:AgentReads,from:string,to:string)=>{store.reviewedBody(path,"assistant",bodyRevision(from));return reads.review(path,to,{actor:"assistant"}).result.changes;};
function replace(store:PrivateStore,events:AnnotationEvent[]){store.db.query("DELETE FROM annotation_events").run();store.replaceEvents(path,events);}
describe("review",()=>{
  test("open threads carry new messages after the one they follow; resolved and deleted threads are one line",()=>{
    const {store,reads}=fixture("Question",3);
    reviewOf(reads,body);ack(store);
    const events=store.events(path),stamp={createdAt:now()};
    events.push({...stamp,type:"reply",id:"new-1",seq:5,actor:"hart",threadId:"comment-1",body:"Follow-up"});
    events.push({...stamp,type:"comment",id:"comment-2",seq:6,actor:"hart",anchor:(events[0] as any).anchor,body:"Second"});
    events.push({...stamp,type:"resolve",id:"resolve-2",seq:7,actor:"hart",threadId:"comment-2"});
    events.push({...stamp,type:"comment",id:"comment-3",seq:8,actor:"hart",anchor:(events[0] as any).anchor,body:"Third"});
    events.push({...stamp,type:"delete",id:"delete-3",seq:9,actor:"hart",threadId:"comment-3",targetId:"comment-3"});
    replace(store,events);
    const review=reviewOf(reads,body);
    expect(review.threads).toEqual([
      {id:"comment-1",quote:"A unique passage",earlier:3,messages:[{author:"hart",body:"Reply 2"},{author:"hart",body:"Follow-up"}]},
      {id:"comment-2",status:"resolved"},
      {id:"comment-3",status:"deleted"},
    ]);
    expect(review).not.toHaveProperty("continuation");
    expect(JSON.stringify(review)).not.toContain("Second");
    store.close();
  });
  test("the agent's own events are not new; an edit to an older message is, marked as edited",()=>{
    const {store,reads}=fixture("Question",2);
    reviewOf(reads,body);ack(store);
    const events=store.events(path);
    events.push({type:"reply",id:"own",seq:4,actor:"assistant",createdAt:now(),threadId:"comment-1",body:"Mine"});
    replace(store,events);
    expect(reviewOf(reads,body).threads).toEqual([]);
    events.push({type:"edit",id:"edit-1",seq:5,actor:"hart",createdAt:now(),threadId:"comment-1",targetId:"comment-1",body:"Revised question"});
    replace(store,events);
    expect((reviewOf(reads,body).threads[0] as any).messages).toEqual([{author:"hart",body:"Revised question",edited:true},{author:"hart",body:"Reply 0"},{author:"assistant",body:"Reply 1"},{author:"assistant",body:"Mine"}]);
    store.close();
  });
  test("a reopened thread with no new message shows its last message",()=>{
    const {store,reads}=fixture("Question",2);
    const events=store.events(path);events.push({type:"resolve",id:"r",seq:4,actor:"hart",createdAt:now(),threadId:"comment-1"});replace(store,events);
    reviewOf(reads,body);ack(store);
    events.push({type:"reopen",id:"o",seq:5,actor:"hart",createdAt:now(),threadId:"comment-1"});replace(store,events);
    expect(reviewOf(reads,body).threads).toEqual([{id:"comment-1",quote:"A unique passage",earlier:2,messages:[{author:"assistant",body:"Reply 1"}]}]);
    store.close();
  });
  test("pages hold whole threads; a page's cursor covers only threads it showed",()=>{
    const {store,reads}=fixture("Question");const events=store.events(path);
    for(let i=2;i<=4;i++)events.push({...events[0]!,id:`comment-${i}`,seq:i,body:"x".repeat(900)} as AnnotationEvent);
    replace(store,events);
    const first=reviewOf(reads,body,{maxBytes:2048});
    expect(size(first)).toBeLessThanOrEqual(2048);expect(first.continuation).toStartWith("p-");
    const shown=first.threads.length;expect(shown).toBeLessThan(4);
    ack(store);
    expect(store.acknowledgement(path,"assistant")?.throughSeq).toBe(shown);
    const next=reviewOf(reads,body,{maxBytes:2048,continuation:first.continuation!});
    expect((next.threads[0] as any).id).toBe(`comment-${shown+1}`);
    expect(()=>reviewOf(reads,body,{actor:"different",continuation:first.continuation!})).toThrow("belongs to another call");
    expect(()=>reviewOf(reads,body+"changed",{continuation:first.continuation!})).toThrow("document changed since");
    expect(reviewOf(reads,body,{limit:1}).threads).toHaveLength(1);
    store.close();
  });
  test("a long message is cut with a mark in the review, and whole in thread",()=>{
    const text='😀 \\"\n'.repeat(3000),{store,reads}=fixture(text);
    const shown=reviewOf(reads,body,{maxBytes:2048});expect(size(shown)).toBeLessThanOrEqual(2048);
    expect((shown.threads[0] as any).messages[0]).toMatchObject({author:"hart",truncated:true});
    expect(threadOf(reads,body,"comment-1",{maxBytes:2048}).messages[0]).toEqual({author:"hart",body:text});
    expect(store.acknowledgement(path,"assistant")).toBeNull();store.close();
  });
  test("the review carries no revision, review state, sequence or cursor",()=>{
    const {store,reads}=fixture("Question");
    const shown=reviewOf(reads,body);
    expect(Object.keys(shown)).toEqual(["threads"]);
    expect(JSON.stringify(shown)).not.toMatch(/bodyRevision|reviewState|sequence|cursor|sha256|status|selection|projection/);
    store.close();
  });
});

describe("history reads",()=>{
  test("thread messages paginate and include current edits, suppress deleted replies",()=>{
    const {store,reads}=fixture("Question",4);
    const events=store.events(path);events.push({type:"edit",id:"edit-1",seq:6,actor:"hart",createdAt:now(),threadId:"comment-1",targetId:"reply-0",body:"Edited"});
    events.push({type:"delete",id:"delete-1",seq:7,actor:"assistant",createdAt:now(),threadId:"comment-1",targetId:"reply-1"});
    replace(store,events);
    const first=threadOf(reads,body,"comment-1",{limit:2,maxBytes:2048});expect(first.messages[1]).toEqual({author:"hart",body:"Edited",edited:true});
    expect(JSON.stringify(first)).not.toMatch(/bodyRevision|sequence|"seq"|sha256/);
    expect(first.messages[0]).not.toHaveProperty("selectedText");
    const next=threadOf(reads,body,"comment-1",{limit:2,maxBytes:2048,continuation:first.continuation!});expect(next.messages.map((v:unknown)=>(v as {body:string}).body)).toEqual(["Reply 2","Reply 3"]);
    expect(next).not.toHaveProperty("continuation");
    expect(threadOf(reads,body,"comment-1",{beforeSequence:2}).messages).toHaveLength(1);store.close();
  });
  test("all adds the threads with nothing new; resolved ones are one line",()=>{
    const {store,reads}=fixture("Question",1);
    const events=store.events(path);events.push({...events[0]!,id:"comment-2",seq:3} as AnnotationEvent);events.push({type:"resolve",id:"resolve-1",seq:4,actor:"hart",createdAt:now(),threadId:"comment-2"});
    replace(store,events);
    reviewOf(reads,body);ack(store);
    expect(reviewOf(reads,body).threads).toEqual([]);
    expect(reviewOf(reads,body,{all:true}).threads).toEqual([{id:"comment-1",quote:"A unique passage",earlier:1,messages:[{author:"hart",body:"Reply 0"}]},{id:"comment-2",status:"resolved"}]);
    store.close();
  });
  test("same-sequence observations cannot regress reviewed body even when timestamps are equal",()=>{
    const {store}=fixture();const stamp=Date.now();const old=store.observe(path,"assistant",1,"old",stamp),newer=store.observe(path,"assistant",1,"new",stamp);
    store.acknowledge(path,"assistant","assistant",newer.cursor,stamp);expect(()=>store.acknowledge(path,"assistant","assistant",old.cursor,stamp)).toThrow("older observation");
    expect(store.acknowledgement(path,"assistant")?.bodyRevision).toBe("new");store.close();
  });
  test("cursor expiry is explicit; missing receipts don't claim nonapplication",()=>{
    const {store}=fixture();const stamp=Date.now(),old=store.observe(path,"assistant",1,revision,stamp-REVIEW_CURSOR_LIFETIME_MS-1);
    expect(()=>store.observation(path,"assistant",old.cursor,stamp)).toThrow("expired");store.observe(path,"assistant",1,revision,stamp);
    expect(store.db.query("SELECT COUNT(*) AS count FROM review_observations").get()).toEqual({count:1});store.close();
  });
});

describe("changes across versions",()=>{
  const lines=(count:number)=>Array.from({length:count},(_,i)=>`Paragraph ${i} is unchanged prose.\n`).join("\n");
  const changed=(changes:string|undefined)=>(changes??"").split("\n").filter(line=>/^[-+]/.test(line));
  test("an edit to one line yields one changed line, with a line of context",()=>{
    const {store,reads}=fixture(),from=lines(40);version(store,from);
    const to=from.replace("Paragraph 20 is","Paragraph 20 was");
    expect(changesFrom(store,reads,from,to)).toBe("@@ -39,5 +39,5 @@\n Paragraph 19 is unchanged prose.\n \n-Paragraph 20 is unchanged prose.\n+Paragraph 20 was unchanged prose.\n \n Paragraph 21 is unchanged prose.\n");
    store.close();
  });
  test("two distant edits omit the text between them",()=>{
    const {store,reads}=fixture(),from=lines(200);version(store,from);
    const to=from.replace("Paragraph 3 is","Paragraph 3 was").replace("Paragraph 190 is","Paragraph 190 was");
    const changes=changesFrom(store,reads,from,to);
    expect(changed(changes)).toHaveLength(4);expect(changes).not.toContain("Paragraph 100");
    store.close();
  });
  test("a reader save's respelling is left out; a respelled line the user also changed shows",()=>{
    const {store,reads}=fixture(),from="* one\n* two\n\n***\n\nKeep this.\n\n* three\n";version(store,from);store.reviewedBody(path,"assistant",bodyRevision(from));
    const baseline="- one\n- two\n\n---\n\nKeep this.\n\n- three\n";
    const saved=baseline.replace("Keep this.","Keep that.").replace("- two","- two, revised");
    version(store,saved,"human",baseline);
    const changes=changesFrom(store,reads,from,saved);
    expect(changed(changes)).toEqual(["-* two","+- two, revised","-Keep this.","+Keep that."]);
    // Respelled lines appear only as context, in their current spelling.
    expect(changes).not.toContain("* three");expect(changes).not.toContain("***");
    store.close();
  });
  test("across several saves, only lines the user changed show; a write with no save shows as it is",()=>{
    const {store,reads}=fixture(),from="* a\n\nb\n\n* c\n";version(store,from);store.reviewedBody(path,"assistant",bodyRevision(from));
    const v1="- a\n\nb\n\n- c\n";version(store,v1,"human",v1);
    expect(changesFrom(store,reads,from,v1)).toBeUndefined();
    const v2="- a\n\nB\n\n- c\n";version(store,v2,"human",v1);
    const v3="- a\n\nB\n\n- c\n\nd\n";version(store,v3);
    expect(changed(changesFrom(store,reads,from,v3))).toEqual(["-b","+B","+d","+"]);
    // A write found on disk shows as it is, and the saves' respellings before it stay left out.
    const outside="- a\n\nB\n\n- c\n\ne\n";
    expect(changed(changesFrom(store,reads,from,outside))).toEqual(["-b","+B","+e","+"]);
    // Versions are stored, not cached: a restarted service still has them.
    expect(changed(changesFrom(store,new AgentReads(store),from,outside))).toEqual(["-b","+B","+e","+"]);
    store.close();
  });
});

describe("selection metadata", () => {
  test("a passage is quoted; one that can no longer be found is marked orphaned", () => {
    const {store, reads} = fixture();
    const source = "# Choices\n\n- First item\n- Second item\n";
    const projection = "Choices\nFirst item\nSecond item";
    const anchor = createAnchor(projection, projection.indexOf("Second"), projection.length, bodyRevision(source));
    const events = store.events(path);
    (events[0] as any).anchor = anchor;
    replace(store, events);
    expect(reviewOf(reads,source).threads[0]).toEqual({id:"comment-1",quote:"Second item",messages:[{author:"hart",body:"A question"}]});
    expect(threadOf(reads,source,"comment-1")).toMatchObject({id:"comment-1",quote:"Second item"});
    expect(threadOf(reads,"Intro\n\n" + source,"comment-1")).not.toHaveProperty("orphaned");
    expect(reviewOf(reads,"Removed",{all:true}).threads[0]).toMatchObject({quote:"Second item",orphaned:true});
    expect(threadOf(reads,"Removed","comment-1")).toMatchObject({quote:"Second item",orphaned:true});
    store.close();
  });
  test("latest reanchors replace thread selections without rewriting comment events", () => {
    const {store,reads}=fixture(); const events=store.events(path);
    events.push({type:"reanchor",id:"new-anchor",seq:2,actor:"hart",createdAt:new Date().toISOString(),threadId:"comment-1",
      anchor:createAnchor("Heading\nA unique passage.",0,7,revision)});
    store.db.query("DELETE FROM annotation_events").run();store.replaceEvents(path,events);
    expect(threadOf(reads,body,"comment-1").quote).toBe("Heading");
    expect(reviewOf(reads,body).threads[0]).toMatchObject({quote:"Heading"});
    store.close();
  });
  test("long passages are cut in the review",()=>{
    const {store,reads}=fixture(); const text='😀 \"\n'.repeat(3000), source="- "+text;
    const events=store.events(path); (events[0] as any).anchor=createAnchor(text,0,text.length,bodyRevision(source));
    replace(store,events);
    const shown=reviewOf(reads,source,{maxBytes:2048});
    expect(size(shown)).toBeLessThanOrEqual(2048);
    expect((shown.threads[0] as any).quote).toEndWith("…");
    expect(Buffer.byteLength((shown.threads[0] as any).quote)).toBeLessThan(260);
    store.close();
  });

});

describe("changes",()=>{
  // Acknowledge `text` as the agent's last reviewed body, the way a review then acknowledge does.
  const reviewed=(store:PrivateStore,reads:AgentReads,text:string,consumer="assistant")=>{version(store,text);reviewOf(reads,text,{actor:consumer});ack(store,consumer);};
  const changed=(review:{changes?:string})=>(review.changes??"").split("\n").filter(line=>/^[-+]/.test(line));
  test("a one-line reader edit shows; with nothing changed there is no field",()=>{
    const {store,reads}=fixture(),from="# Notes\n\nFirst line.\n\nSecond line.\n";
    reviewed(store,reads,from);
    expect(reviewOf(reads,from)).not.toHaveProperty("changes");
    const to=from.replace("Second line.","Second line, edited.");version(store,to,"human",from);
    expect(changed(reviewOf(reads,to))).toEqual(["-Second line.","+Second line, edited."]);
    store.close();
  });
  test("the agent's own writes don't show; someone else's edit or removal of a line it wrote does",()=>{
    const {store,reads}=fixture(),from="# Notes\n\nIntro.\n";
    reviewed(store,reads,from);
    const own="# Notes\n\nIntro.\n\nThe agent's paragraph.\n\nAnother of its lines.\n";version(store,own,"assistant");
    expect(reviewOf(reads,own)).not.toHaveProperty("changes");
    const human=own.replace("Another of its lines.\n","").replace("The agent's paragraph.","The agent's paragraph, trimmed.");version(store,human,"human",own);
    expect(changed(reviewOf(reads,human)).sort()).toEqual(["+The agent's paragraph, trimmed.","-Another of its lines.","-The agent's paragraph."]);
    store.close();
  });
  test("a write found on disk with no single turn running counts as someone else's",()=>{
    const {store,reads}=fixture(),from="One.\n";
    reviewed(store,reads,from);
    const to="One.\nTwo.\n";version(store,to,null);
    expect(changed(reviewOf(reads,to))).toEqual(["+Two."]);
    store.close();
  });
  test("a version that wasn't kept is named as missing, with no headings",()=>{
    const {store,reads}=fixture(),from="# Kept heading\n\nText.\n";
    reviewed(store,reads,from);
    store.db.query("DELETE FROM body_revisions").run();
    const review=reviewOf(reads,"# Kept heading\n\nNew text.\n");
    expect(review.changes).toBe(CHANGES_MISSING);
    expect(JSON.stringify(review)).not.toContain("Kept heading");
    store.close();
  });
  // Each run of reader saves, with the respelling in a different save, against the same saves with every version kept.
  const respelledRuns:Array<[string,Array<[string,string]>]>=[
    ["the first save",[["- one\n- two\n- three\n","- one\n- two\n"],["- one\n- two\n- three\n- four\n","- one\n- two\n- three\n"],["- one\n- two\n- three\n- four\n- five\n","- one\n- two\n- three\n- four\n"]]],
    ["a later save",[["* one\n* two\n\nzero\n","* one\n* two\n"],["* one\n* two\n\nzero\n\nhalf\n","* one\n* two\n\nzero\n"],["- one\n- two\n\nzero\n\nhalf\n\nthree\n","- one\n- two\n\nzero\n\nhalf\n"],["- one\n- two\n\nzero\n\nhalf\n\nthree\n\nfour\n","- one\n- two\n\nzero\n\nhalf\n\nthree\n"]]],
  ];
  for(const [where,saves] of respelledRuns) test(`a respelling in ${where} of a pruned run of reader saves stays out`,()=>{
    const from="* one\n* two\n",last=saves.at(-1)![0];
    const run=(keepAll:boolean)=>{
      const {store,reads}=fixture();reviewed(store,reads,from);
      saves.forEach(([body,baseline],i)=>{version(store,body,"human",baseline);if(keepAll)store.reviewedBody(path,`keeper-${i}`,bodyRevision(body));});
      const result={changes:changed(reviewOf(reads,last)),kept:(store.db.query("SELECT COUNT(*) AS n FROM body_revisions").get() as {n:number}).n};
      store.close();return result;
    };
    const pruned=run(false),whole=run(true);
    expect(pruned.kept).toBeLessThan(whole.kept);
    expect(pruned.changes).toEqual(whole.changes);
    expect(pruned.changes.some(line=>line.includes(" one"))).toBe(false);
  });
  test("a review shown to an agent keeps its version until acknowledged, through the human's saves meanwhile",()=>{
    const {store,reads}=fixture(),id=store.document(path)!.id,lines=(n:number)=>Array.from({length:n},(_,i)=>`Line ${i}.`).join("\n")+"\n";
    reviewed(store,reads,lines(1));
    // A Go shows H1; the human saves 60 times in the reader during the turn, each his last read.
    const h1=lines(2);version(store,h1,"human",lines(1));store.bodyRevisions.reviewed(id,bodyRevision(h1));
    reviewOf(reads,h1);
    for(let n=3;n<=62;n++){version(store,lines(n),"human",lines(n-1));store.bodyRevisions.reviewed(id,bodyRevision(lines(n)));}
    ack(store);
    expect(changed(reviewOf(reads,lines(62)))).toEqual(Array.from({length:60},(_,i)=>`+Line ${i+2}.`));
    store.close();
  });
  test("a reader save's baseline is stored, so a respelling stays out after a restart",()=>{
    const {store,reads}=fixture(),from="* one\n* two\n";
    reviewed(store,reads,from);
    const baseline="- one\n- two\n",saved="- one\n- two, edited\n";version(store,saved,"human",baseline);
    // A new AgentReads stands for a restarted service: it has only what the store kept.
    expect(changed(reviewOf(new AgentReads(store),saved))).toEqual(["-* two","+- two, edited"]);
    store.close();
  });
});
