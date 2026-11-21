import { describe, expect, test } from "bun:test";
import { AgentReads, CHANGES_MISSING } from "../src/documents/agent-reads";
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
function replace(store:PrivateStore,events:AnnotationEvent[]){store.db.query("DELETE FROM annotation_events").run();store.replaceEvents(path,events);}
describe("review",()=>{
  test("open threads carry new messages after the one they follow; resolved and deleted threads are one line",()=>{
    const {store,reads}=fixture("Question",3);
    reads.pending(path,body);ack(store);
    const events=store.events(path),stamp={createdAt:now()};
    events.push({...stamp,type:"reply",id:"new-1",seq:5,actor:"hart",threadId:"comment-1",body:"Follow-up"});
    events.push({...stamp,type:"comment",id:"comment-2",seq:6,actor:"hart",anchor:(events[0] as any).anchor,body:"Second"});
    events.push({...stamp,type:"resolve",id:"resolve-2",seq:7,actor:"hart",threadId:"comment-2"});
    events.push({...stamp,type:"comment",id:"comment-3",seq:8,actor:"hart",anchor:(events[0] as any).anchor,body:"Third"});
    events.push({...stamp,type:"delete",id:"delete-3",seq:9,actor:"hart",threadId:"comment-3",targetId:"comment-3"});
    replace(store,events);
    const review=reads.pending(path,body);
    expect(review.threads).toEqual([
      {id:"comment-1",status:"open",selection:expect.any(Object),earlier:3,messages:[{id:"reply-2",actor:"hart",body:"Reply 2"},{id:"new-1",actor:"hart",body:"Follow-up"}]},
      {id:"comment-2",status:"resolved"},
      {id:"comment-3",status:"deleted"},
    ]);
    expect(review).not.toHaveProperty("continuation");
    expect(JSON.stringify(review)).not.toContain("Second");
    store.close();
  });
  test("the agent's own events are not new; an edit to an older message is, marked as edited",()=>{
    const {store,reads}=fixture("Question",2);
    reads.pending(path,body);ack(store);
    const events=store.events(path);
    events.push({type:"reply",id:"own",seq:4,actor:"assistant",createdAt:now(),threadId:"comment-1",body:"Mine"});
    replace(store,events);
    expect(reads.pending(path,body).threads).toEqual([]);
    events.push({type:"edit",id:"edit-1",seq:5,actor:"hart",createdAt:now(),threadId:"comment-1",targetId:"comment-1",body:"Revised question"});
    replace(store,events);
    expect((reads.pending(path,body).threads[0] as any).messages).toEqual([{id:"comment-1",actor:"hart",body:"Revised question",edited:true},{id:"reply-0",actor:"hart",body:"Reply 0"},{id:"reply-1",actor:"assistant",body:"Reply 1"},{id:"own",actor:"assistant",body:"Mine"}]);
    store.close();
  });
  test("a reopened thread with no new message shows its last message",()=>{
    const {store,reads}=fixture("Question",2);
    const events=store.events(path);events.push({type:"resolve",id:"r",seq:4,actor:"hart",createdAt:now(),threadId:"comment-1"});replace(store,events);
    reads.pending(path,body);ack(store);
    events.push({type:"reopen",id:"o",seq:5,actor:"hart",createdAt:now(),threadId:"comment-1"});replace(store,events);
    expect(reads.pending(path,body).threads).toEqual([{id:"comment-1",status:"open",selection:expect.any(Object),earlier:2,messages:[{id:"reply-1",actor:"assistant",body:"Reply 1"}]}]);
    store.close();
  });
  test("pages hold whole threads; a page's cursor covers only threads it showed",()=>{
    const {store,reads}=fixture("Question");const events=store.events(path);
    for(let i=2;i<=4;i++)events.push({...events[0]!,id:`comment-${i}`,seq:i,body:"x".repeat(900)} as AnnotationEvent);
    replace(store,events);
    const first=reads.pending(path,body,{maxBytes:2048});
    expect(size(first)).toBeLessThanOrEqual(2048);expect(first.continuation).toStartWith("p-");
    const shown=first.threads.length;expect(shown).toBeLessThan(4);
    ack(store);
    expect(store.acknowledgement(path,"assistant")?.throughSeq).toBe(shown);
    const next=reads.pending(path,body,{maxBytes:2048,continuation:first.continuation!});
    expect((next.threads[0] as any).id).toBe(`comment-${shown+1}`);
    expect(()=>reads.pending(path,body,{actor:"different",continuation:first.continuation!})).toThrow("does not match");
    expect(()=>reads.pending(path,body+"changed",{continuation:first.continuation!})).toThrow("document changed");
    expect(reads.pending(path,body,{limit:1}).threads).toHaveLength(1);
    store.close();
  });
  test("a long message is cut with a mark, and read whole by event offset",()=>{
    const text='😀 \\"\n'.repeat(3000),{store,reads}=fixture(text);
    const review=reads.pending(path,body,{maxBytes:2048});expect(size(review)).toBeLessThanOrEqual(2048);
    expect((review.threads[0] as any).messages[0]).toMatchObject({id:"comment-1",truncated:true});
    let offset:number|null=0,joined="";
    while(offset!==null){const {event}=reads.event(path,"comment-1",{maxBytes:2048,offset});joined+=event.body;offset=event.truncated?event.offset:null;}
    expect(joined).toBe(text);expect(store.acknowledgement(path,"assistant")).toBeNull();store.close();
  });
  test("the review carries no revision, review state, sequence or cursor",()=>{
    const {store,reads}=fixture("Question");
    const review=reads.pending(path,body);
    expect(Object.keys(review)).toEqual(["threads"]);
    expect(JSON.stringify(review)).not.toMatch(/bodyRevision|reviewState|sequence|cursor|sha256/);
    store.close();
  });
});

describe("history reads",()=>{
  test("thread messages paginate and include current edits, suppress deleted replies",()=>{
    const {store,reads}=fixture("Question",4);
    const events=store.events(path);events.push({type:"edit",id:"edit-1",seq:6,actor:"hart",createdAt:now(),threadId:"comment-1",targetId:"reply-0",body:"Edited"});
    events.push({type:"delete",id:"delete-1",seq:7,actor:"assistant",createdAt:now(),threadId:"comment-1",targetId:"reply-1"});
    replace(store,events);
    const first=reads.thread(path,body,"comment-1",{limit:2,maxBytes:2048});expect(first.messages[1]).toEqual({id:"reply-0",actor:"hart",body:"Edited",edited:true});
    expect(JSON.stringify(first)).not.toMatch(/bodyRevision|sequence|"seq"|sha256/);
    expect(first.messages[0]).not.toHaveProperty("selectedText");
    const next=reads.thread(path,body,"comment-1",{limit:2,maxBytes:2048,continuation:first.continuation!});expect(next.messages.map(v=>(v as {id:string}).id)).toEqual(["reply-2","reply-3"]);
    expect(next).not.toHaveProperty("continuation");
    expect(reads.thread(path,body,"comment-1",{beforeSequence:2}).messages).toHaveLength(1);store.close();
  });
  test("thread summaries are sorted by last event and contain no full messages",()=>{
    const {store,reads}=fixture("long ".repeat(1000),3);
    const events=store.events(path);events.push({...events[0]!,id:"comment-2",seq:5} as AnnotationEvent);events.push({type:"resolve",id:"resolve-1",seq:6,actor:"hart",createdAt:now(),threadId:"comment-1"});
    replace(store,events);
    const result=reads.threads(path,body,{limit:1,maxBytes:2048});expect(result.threads[0]?.id).toBe("comment-1");expect(result.threads[0]?.excerpt.length).toBeLessThanOrEqual(160);expect(size(result)).toBeLessThanOrEqual(2048);
    const next=reads.threads(path,body,{limit:1,maxBytes:2048,continuation:result.continuation!});expect(next.threads[0]?.id).toBe("comment-2");expect(next.continuation).toBeNull();
    expect(reads.threads(path,body,{status:"open"}).threads.map(t=>t.id)).toEqual(["comment-2"]);store.close();
  });
  test("context locates current text; a version that wasn't kept is named, with no headings",()=>{
    const {store,reads}=fixture();expect(reads.context(path,body,"comment-1").anchorStatus).toBe("located");expect(reads.context(path,"Removed","comment-1").anchorStatus).toBe("orphaned");
    expect(reads.outline(path,body).headings).toEqual([{level:1,title:"Heading",line:1,anchor:"heading"}]);
    const missing=reads.diff(path,("# title\n".repeat(1000)),"sha256:"+"0".repeat(64),{maxBytes:2048});expect(missing.status).toBe("revision_unavailable");expect(missing).not.toHaveProperty("fallback");store.close();
  });
  test("outline anchors follow GitHub duplicates, formatting and Unicode across pages",()=>{
    const {store,reads}=fixture();
    const source='---\ntitle: Test\n---\n# Hello, **world**!\n# Hello, world!\n# Hello, world!-1\n# Café 中文\n';
    const headings=reads.outline(path,source).headings;
    expect(headings.map(h=>h.anchor)).toEqual(['hello-world','hello-world-1','hello-world-1-1','café-中文']);
    expect(headings[0]?.line).toBe(4);
    expect(reads.outline(path,source,{offset:2}).headings).toEqual(headings.slice(2));
    store.close();
  });
  test("same-sequence observations cannot regress reviewed body even when timestamps are equal",()=>{
    const {store}=fixture();const stamp=Date.now();const old=store.observe(path,"assistant",1,"old",stamp),newer=store.observe(path,"assistant",1,"new",stamp);
    store.acknowledge(path,"assistant","assistant",newer.cursor,stamp);expect(()=>store.acknowledge(path,"assistant","assistant",old.cursor,stamp)).toThrow("older observation");
    expect(store.acknowledgement(path,"assistant")?.bodyRevision).toBe("new");store.close();
  });
  test("cursor expiry is explicit; missing receipts don't claim nonapplication",()=>{
    const {store}=fixture();const stamp=Date.now(),old=store.observe(path,"assistant",1,revision,stamp-REVIEW_CURSOR_LIFETIME_MS-1);
    expect(()=>store.observation(path,"assistant",old.cursor,stamp)).toThrow("expired");expect(store.lookupMutation(path,"unknown").outcome).toBe("outcome_unknown");store.observe(path,"assistant",1,revision,stamp);
    expect(store.db.query("SELECT COUNT(*) AS count FROM review_observations").get()).toEqual({count:1});store.close();
  });
});

describe("diff",()=>{
  const lines=(count:number)=>Array.from({length:count},(_,i)=>`Paragraph ${i} is unchanged prose.\n`).join("\n");
  const changed=(result:any)=>(result.diff as string).split("\n").filter(line=>/^[-+]/.test(line));
  test("an edit to one line yields one changed line, with a line of context",()=>{
    const {store,reads}=fixture(),from=lines(40);version(store,from);
    const to=from.replace("Paragraph 20 is","Paragraph 20 was");
    const result=reads.diff(path,to,bodyRevision(from));
    expect(result).toMatchObject({status:"changed",bodyRevision:bodyRevision(to),fromRevision:bodyRevision(from)});
    expect(result).not.toHaveProperty("truncated");
    expect((result as any).diff).toBe("@@ -39,5 +39,5 @@\n Paragraph 19 is unchanged prose.\n \n-Paragraph 20 is unchanged prose.\n+Paragraph 20 was unchanged prose.\n \n Paragraph 21 is unchanged prose.\n");
    store.close();
  });
  test("two distant edits omit the text between them",()=>{
    const {store,reads}=fixture(),from=lines(200);version(store,from);
    const to=from.replace("Paragraph 3 is","Paragraph 3 was").replace("Paragraph 190 is","Paragraph 190 was");
    const result=reads.diff(path,to,bodyRevision(from)) as any;
    expect(changed(result)).toHaveLength(4);expect(result.diff).not.toContain("Paragraph 100");
    store.close();
  });
  test("a reader save's respelling is left out; a respelled line the user also changed shows",()=>{
    const {store,reads}=fixture(),from="* one\n* two\n\n***\n\nKeep this.\n\n* three\n";version(store,from);
    const baseline="- one\n- two\n\n---\n\nKeep this.\n\n- three\n";
    const saved=baseline.replace("Keep this.","Keep that.").replace("- two","- two, revised");
    version(store,saved,"human",baseline);
    const result=reads.diff(path,saved,bodyRevision(from)) as any;
    expect(changed(result)).toEqual(["-* two","+- two, revised","-Keep this.","+Keep that."]);
    // Respelled lines appear only as context, in their current spelling.
    expect(result.diff).not.toContain("* three");expect(result.diff).not.toContain("***");
    store.close();
  });
  test("across several saves, only lines the user changed show; a write with no save shows as it is",()=>{
    const {store,reads}=fixture(),from="* a\n\nb\n\n* c\n";version(store,from);
    const v1="- a\n\nb\n\n- c\n";version(store,v1,"human",v1);
    expect(reads.diff(path,v1,bodyRevision(from))).toEqual({bodyRevision:bodyRevision(v1),fromRevision:bodyRevision(from),status:"unchanged"});
    const v2="- a\n\nB\n\n- c\n";version(store,v2,"human",v1);
    const v3="- a\n\nB\n\n- c\n\nd\n";version(store,v3);
    expect(changed(reads.diff(path,v3,bodyRevision(from)))).toEqual(["-b","+B","+d","+"]);
    // A write found on disk shows as it is, and the saves' respellings before it stay left out.
    const outside="- a\n\nB\n\n- c\n\ne\n";
    expect(changed(reads.diff(path,outside,bodyRevision(from)))).toEqual(["-b","+B","+e","+"]);
    store.close();
  });
  test("a diff over its budget keeps whole hunks and marks what it left out",()=>{
    const {store,reads}=fixture(),from=lines(400);version(store,from);
    const to=from.replaceAll(" is "," was ");
    const result=reads.diff(path,to,bodyRevision(from),{maxBytes:2048}) as any;
    expect(size(result)).toBeLessThanOrEqual(2048);expect(result.truncated).toBe(true);
    expect(result.diff.endsWith("\n")).toBe(true);
    // Versions are stored, not cached: a restarted service still has them.
    expect(new AgentReads(store).diff(path,to,bodyRevision(from)).status).toBe("changed");
    store.close();
  });
});

describe("selection metadata", () => {
  test("list-item selections retain current and last-known locations across reads", () => {
    const {store, reads} = fixture();
    const source = "# Choices\n\n- First item\n- Second item\n";
    const projection = "Choices\nFirst item\nSecond item";
    const anchor = createAnchor(projection, projection.indexOf("Second"), projection.length, bodyRevision(source));
    const events = store.events(path);
    (events[0] as any).anchor = anchor;
    store.db.query("DELETE FROM annotation_events").run(); store.replaceEvents(path, events);
    const expected = {text: "Second item", truncated: false, status: "located", projectionStart: anchor.projectionStart, projectionEnd: anchor.projectionEnd};
    expect(reads.pending(path,source).threads[0]).toMatchObject({selection: expected});
    expect(reads.threads(path,source).threads[0]).toMatchObject({selection: expected});
    const thread = reads.thread(path,source,"comment-1");
    expect(thread.thread.selection).toEqual(expected);
    const moved = "Intro\n\n" + source;
    expect(reads.thread(path,moved,"comment-1").thread.selection).toMatchObject({status:"located",projectionStart:anchor.projectionStart+6});
    const orphan = {...expected,status:"orphaned",projectionStart:null,projectionEnd:null, lastKnown:{projectionStart:anchor.projectionStart,projectionEnd:anchor.projectionEnd}};
    expect(reads.pending(path,"Removed").threads[0]).toMatchObject({selection:orphan});
    expect(reads.threads(path,"Removed").threads[0]).toMatchObject({selection:orphan});
    expect(reads.thread(path,"Removed","comment-1").thread.selection).toEqual(orphan);
    expect(reads.thread(path,null,"comment-1").thread.selection).toMatchObject({text:"Second item",status:"unavailable",projectionStart:null});
    store.close();
  });
  test("repeated quotes use stored offsets only for the matching revision", () => {
    const {store,reads}=fixture(); const source="Same Same", events=store.events(path);
    if (events[0]?.type !== "comment") throw new Error("Expected comment");
    events[0].anchor={...createAnchor(source,5,9,bodyRevision(source)),prefix:"",suffix:""};
    store.db.query("DELETE FROM annotation_events").run();store.replaceEvents(path,events);
    expect(reads.thread(path,source,"comment-1").thread.selection).toMatchObject({status:"located",projectionStart:5});
    expect(reads.thread(path,source+"!","comment-1").thread.selection).toMatchObject({status:"ambiguous",projectionStart:null,text:"Same"});
    store.close();
  });
  test("latest reanchors replace thread selections without rewriting comment events", () => {
    const {store,reads}=fixture(); const events=store.events(path);
    events.push({type:"reanchor",id:"new-anchor",seq:2,actor:"hart",createdAt:new Date().toISOString(),threadId:"comment-1",
      anchor:createAnchor("Heading\nA unique passage.",0,7,revision)});
    store.db.query("DELETE FROM annotation_events").run();store.replaceEvents(path,events);
    expect(reads.threads(path,body).threads[0]?.selection?.text).toBe("Heading");
    expect(reads.thread(path,body,"comment-1").thread.selection?.text).toBe("Heading");
    expect(reads.pending(path,body).threads[0]).toMatchObject({selection:{text:"Heading"}});
    store.close();
  });
  test("long selections are compact in the review and whole in the stored event",()=>{
    const {store,reads}=fixture(); const text='😀 \"\n'.repeat(3000), source="- "+text;
    const events=store.events(path); (events[0] as any).anchor=createAnchor(text,0,text.length,bodyRevision(source));
    replace(store,events);
    const review=reads.pending(path,source,{maxBytes:2048});
    expect(size(review)).toBeLessThanOrEqual(2048);
    expect(review.threads[0]).toMatchObject({selection:{truncated:true}});
    expect(reads.threads(path,source,{maxBytes:2048}).threads[0]?.selection?.truncated).toBe(true);
    expect(reads.event(path,"comment-1",{maxBytes:65536}).event.anchor.exact).toBe(text);
    store.close();
  });

});

describe("changes",()=>{
  // Acknowledge `text` as the agent's last reviewed body, the way a review then acknowledge does.
  const reviewed=(store:PrivateStore,reads:AgentReads,text:string,consumer="assistant")=>{version(store,text);reads.pending(path,text,{actor:consumer});ack(store,consumer);};
  const changed=(review:{changes?:string})=>(review.changes??"").split("\n").filter(line=>/^[-+]/.test(line));
  test("a one-line reader edit shows; with nothing changed there is no field",()=>{
    const {store,reads}=fixture(),from="# Notes\n\nFirst line.\n\nSecond line.\n";
    reviewed(store,reads,from);
    expect(reads.pending(path,from)).not.toHaveProperty("changes");
    const to=from.replace("Second line.","Second line, edited.");version(store,to,"human",from);
    expect(changed(reads.pending(path,to))).toEqual(["-Second line.","+Second line, edited."]);
    store.close();
  });
  test("the agent's own writes don't show; someone else's edit or removal of a line it wrote does",()=>{
    const {store,reads}=fixture(),from="# Notes\n\nIntro.\n";
    reviewed(store,reads,from);
    const own="# Notes\n\nIntro.\n\nThe agent's paragraph.\n\nAnother of its lines.\n";version(store,own,"assistant");
    expect(reads.pending(path,own)).not.toHaveProperty("changes");
    const human=own.replace("Another of its lines.\n","").replace("The agent's paragraph.","The agent's paragraph, trimmed.");version(store,human,"human",own);
    expect(changed(reads.pending(path,human)).sort()).toEqual(["+The agent's paragraph, trimmed.","-Another of its lines.","-The agent's paragraph."]);
    store.close();
  });
  test("a write found on disk with no single turn running counts as someone else's",()=>{
    const {store,reads}=fixture(),from="One.\n";
    reviewed(store,reads,from);
    const to="One.\nTwo.\n";version(store,to,null);
    expect(changed(reads.pending(path,to))).toEqual(["+Two."]);
    store.close();
  });
  test("a version that wasn't kept is named as missing, with no headings",()=>{
    const {store,reads}=fixture(),from="# Kept heading\n\nText.\n";
    reviewed(store,reads,from);
    store.db.query("DELETE FROM body_revisions").run();
    const review=reads.pending(path,"# Kept heading\n\nNew text.\n");
    expect(review.changes).toBe(CHANGES_MISSING);
    expect(JSON.stringify(review)).not.toContain("Kept heading");
    store.close();
  });
  test("a reader save's baseline is stored, so a respelling stays out after a restart",()=>{
    const {store,reads}=fixture(),from="* one\n* two\n";
    reviewed(store,reads,from);
    const baseline="- one\n- two\n",saved="- one\n- two, edited\n";version(store,saved,"human",baseline);
    // A new AgentReads stands for a restarted service: it has only what the store kept.
    expect(changed(new AgentReads(store).pending(path,saved))).toEqual(["-* two","+- two, edited"]);
    store.close();
  });
});
