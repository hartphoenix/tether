import { afterEach, expect, test } from "bun:test";
import { mkdtemp, readFile, realpath, rm, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { bodyRevision } from "../src/core/index";
import { DocumentService, FileAccessError, LocalFileAccess, PrivateStore, } from "../src/documents/index";
import { RecentsRegistry } from "../src/recents/registry";

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, {recursive:true,force:true}); });
async function fixture() {
  const root = await mkdtemp("/tmp/tether-machines-"); roots.push(root);
  const path = join(root,"doc.md"); await writeFile(path,"Body\n");
  return {root,path:await realpath(path)};
}
function anchor() { return {exact:"Body",prefix:"",suffix:"\n",projectionStart:0,projectionEnd:4,bodyRevision:bodyRevision("Body\n")}; }

test("identical paths on different machines have separate reviews and ID-scoped Folio mutations", async () => {
  const {root,path} = await fixture(), service = new DocumentService({fileAccess:new Map([["remote",new LocalFileAccess()]])});
  const local = await service.open(path), remote = await service.openLocation("remote",path);
  expect(remote.documentId).not.toBe(local.documentId);
  await service.appendEvent({ type: "comment", documentId: remote.documentId,actor:"human",body:"Remote review",anchor:anchor(),expectedBodyRevision:bodyRevision("Body\n")});
  expect((await service.read(local.documentId)).annotations.events).toHaveLength(0);
  expect((await service.read(remote.documentId)).annotations.events).toHaveLength(1);
  const registry = new RecentsRegistry({path:join(root,"recents.json"),database:service.store.db});
  await registry.archive([{documentId:remote.documentId}]);
  expect(service.store.documentById(local.documentId)!.active).toBe(1);
  expect(service.store.documentById(remote.documentId)!.active).toBe(0);
  expect((await registry.listFolio({view:"archive"}))[0]).toMatchObject({id:remote.documentId,machineId:"remote",missing:false,fileIssue:{code:"connector_disconnected"}});
  await expect(service.openLocation("remote",path)).rejects.toMatchObject({code:"restore_required"});
  expect(service.store.listDocuments()).toHaveLength(2);
  expect((await service.read(remote.documentId)).body).toBe("Body\n");
  expect((await service.openById(remote.documentId,{restoreArchived:true})).documentId).toBe(remote.documentId);
  service.store.close();
});

test("relink refuses a save aimed at the old file and preserves central reviews when the original file is missing", async () => {
  const {root,path} = await fixture(), service = new DocumentService();
  const session = await service.open(path), target = join(root,"replacement.md");
  await service.appendEvent({ type: "comment", documentId: session.documentId,actor:"human",body:"Keep",anchor:anchor(),expectedBodyRevision:bodyRevision("Body\n")});
  await writeFile(target,"Replacement\n"); await unlink(path);
  const linked = await service.relink(session.documentId,service.store.localMachineId,target);
  expect(linked.documentId).toBe(session.documentId);
  expect(linked.locationVersion).toBeGreaterThan(session.locationVersion);
  expect((await service.read(linked.documentId)).annotations.events).toHaveLength(1);
  // The new file's body revision matches; only the locator generation keeps an old view's edit out of it.
  await expect(service.saveBody({documentId:session.documentId,body:"Wrong\n",expectedBodyRevision:bodyRevision("Replacement\n"),expectedLocationVersion:session.locationVersion})).rejects.toMatchObject({code:"stale_location",details:{outcome:"not_applied"}});
  expect(await readFile(target,"utf8")).toBe("Replacement\n");
  service.store.close();
});

test("registered remote history remains readable without current file bytes", async () => {
  const {path} = await fixture(), store = new PrivateStore(), remote = store.ensureLocation("offline",path);
  store.appendEvent({path:{documentId:remote.id},event:{type:"comment",id:"comment",seq:1,actor:"human",createdAt:new Date().toISOString(),body:"History",anchor:anchor()},operationId:"op",payloadHash:"hash"});
  const service = new DocumentService({store}), session = await service.openById(remote.id);
  await expect(service.read(session.documentId)).rejects.toMatchObject({code:"connector_disconnected"});
  const history = service.history(remote.id);
  expect(history).toMatchObject({documentId:remote.id,bodyRevision:null,anchorContext:"unavailable"});
  expect("threads" in history && history.threads[0]!.excerpt).toBe("History");
  expect("body" in history).toBe(false);
  store.close();
});

test("service relocation registers local files under the selected machine rather than old schema defaults", async () => {
  const {root,path} = await fixture(), database = join(root,"private.sqlite");
  let store = new PrivateStore(database);
  const original = store.ensureDocument(path), newMachineId = crypto.randomUUID();
  store.db.query("UPDATE settings SET value=? WHERE key='local_machine_id'").run(newMachineId); store.close();
  store = new PrivateStore(database);
  const registry = new RecentsRegistry({path:join(root,"recents.json"),database:store.db});
  await registry.add(path);
  expect(store.documentForPath(path)?.machine_id).toBe(newMachineId);
  expect(store.documentById(original.id)?.machine_id).toBe(original.machine_id);
  expect(store.listDocuments()).toHaveLength(2);
  store.close();
});

test("body-free history retains bounded pagination for large review messages", async () => {
  const {path} = await fixture(), service = new DocumentService(), session = await service.open(path);
  const snapshot = await service.appendEvent({ type: "comment", documentId: session.documentId,actor:"human",body:"Review ".repeat(1200),anchor:anchor(),expectedBodyRevision:bodyRevision("Body\n")});
  const threadId = (snapshot.annotations.events[0] as {id:string}).id;
  await service.appendEvent({documentId:session.documentId,event:{type:"reply",actor:"human",threadId,body:"Second"},expectedBodyRevision:bodyRevision("Body\n")});
  await unlink(path);
  // Pages hold whole messages: the long first message is cut, and the reply waits for the next page.
  const first = service.history(session.documentId,{threadId,maxBytes:2048,limit:1});
  expect(Buffer.byteLength(JSON.stringify(first))).toBeLessThanOrEqual(2048);
  expect("messages" in first && first.messages).toEqual([expect.objectContaining({truncated:true})]);
  expect(first.continuation).toBeString();
  const second = service.history(session.documentId,{threadId,maxBytes:2048,limit:1,continuation:first.continuation!});
  expect(second.bodyRevision).toBeNull();
  expect("messages" in second && second.messages).not.toEqual("messages" in first && first.messages);
  service.store.close();
});

test("failed remote registration does not leave an unverified catalog record", async () => {
  class Refused extends LocalFileAccess { override async inspect(): Promise<never> { throw new FileAccessError("connector_disconnected","Disconnected before inspecting."); } }
  const {path} = await fixture(), service = new DocumentService({fileAccess:new Map([["remote",new Refused()]])});
  await expect(service.openLocation("remote",path)).rejects.toMatchObject({code:"connector_disconnected"});
  expect(service.store.listDocuments()).toHaveLength(0);
  service.store.close();
});

test("relinking an archived document preserves archive state for unchanged and changed locations", async () => {
  const {root,path} = await fixture(), service = new DocumentService(), session = await service.open(path);
  await service.appendEvent({ type: "comment", documentId: session.documentId,actor:"human",body:"Preserve archived review",anchor:anchor(),expectedBodyRevision:bodyRevision("Body\n")});
  const registry = new RecentsRegistry({path:join(root,"recents.json"),database:service.store.db});
  await registry.archive([{documentId:session.documentId}]);
  const archived = service.store.documentById(session.documentId)!;
  const unchanged = await service.relink(session.documentId,session.machineId,path);
  expect(unchanged).toMatchObject({documentId:session.documentId,locationVersion:session.locationVersion,path});
  expect(service.store.documentById(session.documentId)).toMatchObject({active:0,archived_at:archived.archived_at,expires_at:archived.expires_at});
  expect((await service.read(unchanged.documentId)).annotations.events).toHaveLength(1);
  const target = join(root,"relinked.md"); await writeFile(target,"Relinked body\n");
  const changed = await service.relink(session.documentId,session.machineId,target);
  expect(changed).toMatchObject({documentId:session.documentId,path:await realpath(target)});
  expect(changed.locationVersion).toBeGreaterThan(session.locationVersion);
  expect(service.store.documentById(session.documentId)).toMatchObject({active:0,archived_at:archived.archived_at,expires_at:archived.expires_at});
  expect((await service.read(changed.documentId)).annotations.events).toHaveLength(1);
  await expect(service.openById(session.documentId)).rejects.toMatchObject({code:"restore_required"});
  expect(await readFile(path,"utf8")).toBe("Body\n"); expect(await readFile(target,"utf8")).toBe("Relinked body\n");
  service.store.close();
});
