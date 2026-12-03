import "./no-system-browser";
/** Execute the relevant unmodified functions from a pinned Paseo source checkout. */
import { mkdtemp, mkdir, readFile, writeFile, cp, symlink, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import assert from "node:assert/strict";
import { isBatchCarrier, queuedBatch, stripBatchCarrier } from "../integrations/paseo/chat/queue";
import { hasCompletedReceipt } from "../integrations/paseo/chat/receipts";
const source = process.argv[2] ?? "/tmp/tether-paseo-v0182-probe";
const revision = Bun.spawnSync(["git", "-C", source, "rev-parse", "HEAD"]);
assert.equal(revision.stdout.toString().trim(), "7762ce06398a365a31befd507da9319d0175b6b6", "Use the reviewed Paseo 0.18.2 checkout.");
const scratch = await mkdtemp("/tmp/tether-chat-native-");
function functionSource(source: string, start: string, end: string) { const begin = source.indexOf(start); const finish = source.indexOf(end, begin); assert.ok(begin >= 0 && finish > begin); return source.slice(begin, finish); }
try {
  await symlink(resolve("integrations/paseo/node_modules"), join(scratch, "node_modules"));
  await mkdir(join(scratch, "receipts"));
  await cp(join(source, "packages/server/src/server/message-receipts/index.ts"), join(scratch, "receipts/index.ts"));
  await cp(join(source, "packages/server/src/server/atomic-file.ts"), join(scratch, "atomic-file.ts"));
  const attachmentSource = await readFile(join(source, "packages/app/src/composer/attachments/submit.ts"), "utf8");
  const workspaceSource = await readFile(join(source, "packages/app/src/attachments/workspace-attachment-utils.ts"), "utf8");
  const actions = await readFile(join(source, "packages/app/src/composer/actions.ts"), "utf8");
  const promptSource = await readFile(join(source, "packages/server/src/server/agent/prompt-attachments.ts"), "utf8");
  const uploadSource = await readFile(join(source, "packages/server/src/server/file-upload/index.ts"), "utf8");
  // Remove type-only imports; unused forge/resource paths explicitly fail if invoked.
  const workspace = workspaceSource.slice(workspaceSource.indexOf("export function isPullRequestContextAttachment"));
  const split = attachmentSource.slice(attachmentSource.indexOf("export function splitComposerAttachmentsForSubmit"));
  const dispatch = functionSource(actions, "export async function dispatchComposerAgentMessage", "export interface QueueComposerMessageInput");
  // Find the next declaration after the function's opening, rather than its own export.
  const sendStart = actions.indexOf("export async function sendQueuedComposerMessageNow");
  const sendEnd = actions.indexOf("\nexport ", sendStart + 1);
  await writeFile(join(scratch, "native.ts"), `const unavailable=()=>{throw Error('Unexpected attachment branch')}; const buildLegacyGitHubAttachmentFromSearchItem=unavailable, buildForgeAttachmentFromSearchItem=unavailable, workspaceFileAttachmentToAgentAttachment=unavailable, pluginResourceAttachmentToAgentAttachment=unavailable; const generateMessageId=()=>crypto.randomUUID(); const createUserMessage=(x:any)=>x; const i18n={t:(x:string)=>x}; import { constants } from 'node:fs'; import { open, realpath } from 'node:fs/promises'; import { isAbsolute, join, relative, sep } from 'node:path'; const prepareImageAttachmentsForSend=async({client,images}:any)=>images?.length?{attachments:await client.uploadImages(images)}:{};\n${workspace}\n${split}\n${dispatch}\n${actions.slice(sendStart, sendEnd)}\n${functionSource(uploadSource, "export const MAX_UPLOADED_IMAGE_BYTES", "export interface ResolvedUploadedImageFile")}\n${functionSource(uploadSource, "export async function readUploadedImageFile", "interface FileUploadStoreOptions")}\n${functionSource(promptSource, "export function buildAgentPrompt", "export function renderPromptAttachmentAsText")}`);
  const native = await import(join(scratch, "native.ts"));
  const { MessageReceipts } = await import(join(scratch, "receipts/index.ts"));
  const pending = { id: "durable-batch", prose: "", text: '<chat-selection>\n  text: "quote"\n  feedback: ""\n</chat-selection>', attachments: [{ kind: "file", attachment: { type: "uploaded_file", id: "file", path: "/fixture" } }, { kind: "image", metadata: { id: "picture", fileName: "picture.png", mimeType: "image/png" } }], draftIds: ["draft"], messageId: null, wire: null, state: "prepared" as const };
  const receiptHome = join(scratch, "home"); await mkdir(join(receiptHome, "uploads"), { recursive: true }); await writeFile(join(receiptHome, "server-id"), "host\n");
  // Paseo 0.18.2 uploads composer images into <home>/uploads and sends them as image-role file attachments.
  const uploadImages = async (images: any[]) => Promise.all(images.map(async image => { const path = join(receiptHome, "uploads", image.fileName); await writeFile(path, "png bytes"); return { type: "uploaded_file", role: "image", id: image.id, fileName: image.fileName, mimeType: image.mimeType, size: 9, path }; }));
  const receipts = new MessageReceipts(join(receiptHome, "agent-requests"));
  // Both ways Paseo sends a queued row: the composer's Send now, and the host runtime's idle drain, which writes the store through its own writer.
  const sessionQueues = new Map<string, any[]>();
  const composerWriter = { read: (id: string) => sessionQueues.get(id) ?? [], write: (update: any) => { const next = update(sessionQueues); sessionQueues.set("agent", next.get("agent")); } };
  const drainWriter = { read: (id: string) => sessionQueues.get(id) ?? [], write: (update: any) => { const next = update(new Map(sessionQueues)); sessionQueues.set("agent", next.get("agent")); } };
  for (const [path, queue, activeTurnBehavior] of [["send now", composerWriter, undefined], ["idle drain", drainWriter, "steer"]] as const) {
    const row = JSON.parse(JSON.stringify(queuedBatch(pending, "host", "agent")));
    sessionQueues.set("agent", [row]); let sent: any, optimistic: any, count = 0;
    const result = await native.sendQueuedComposerMessageNow({ agentId: "agent", messageId: row.id, queue, submitMessage: ({ text, attachments }: any) => native.dispatchComposerAgentMessage({ agentId: "agent", text, attachments, ...(activeTurnBehavior ? { activeTurnBehavior } : {}), submission: { begin(_agent: string, message: any) { optimistic = message; }, accept() {}, reject() {} }, client: { uploadImages, async sendAgentMessage(agent: string, text: string, options: any) {
      const carrier = stripBatchCarrier(options); assert.equal(carrier.id, pending.id, path); assert.equal((carrier.options.attachments as any[]).length, 2, path);
      // Paseo 0.18.2 session.ts: the receipt request is the resolved prompt plus the sender fields; undefined ones drop out of the digest.
      const { prompt, uploadedImages } = await native.resolveAgentPrompt({ paseoHome: receiptHome, text, images: carrier.options.images, attachments: carrier.options.attachments }); assert.equal(uploadedImages.length, 1);
      const request = { prompt, uploadedImages, sourceAgentId: undefined, sourceAgentServerId: undefined, sessionMode: undefined, activeTurnBehavior: carrier.options.activeTurnBehavior ?? "interrupt" };
      await receipts.send({ agentId: agent, messageId: options.messageId, request, send: async (beforeDispatch: () => Promise<void>) => { await beforeDispatch(); count++; } });
      sent = { ...pending, messageId: options.messageId, wire: JSON.stringify({ text, options: carrier.options }), state: "dispatching" };
    } } }) });
    // 0.18.2 sends a copy, so the displayed message keeps exactly Tether's carrier; submitted-ui hides that pill.
    assert.deepEqual(optimistic.attachments.map((a: any) => a.id), ["file", `tether-annotation-batch:${pending.id}`], path);
    assert.ok(isBatchCarrier(optimistic.attachments[1]), path);
    assert.equal(result.status, "submitted", path); assert.equal(count, 1, path); assert.deepEqual(sessionQueues.get("agent"), [], path);
    assert.equal(await hasCompletedReceipt(receiptHome, "host", "agent", sent), true, path);
    assert.equal(JSON.stringify(sent).includes("tether-annotation-batch"), false, path);
  }
  console.log("Pinned Paseo 0.18.2 functions passed: native queued send (Send now and idle drain), attachment conversion, carrier on the displayed message, uploaded image, identity removal, prompt fingerprint, durable receipt verification.");
} finally { await rm(scratch, { recursive: true, force: true }); }
