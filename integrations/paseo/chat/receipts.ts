import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, readFile, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import type { Submission } from "./model";

/** Read-only adapter for Paseo's durable receipts (0.11.2 through 0.18.2). Never retries a send. */
export function receiptDigest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value, (_key, candidate) => candidate !== null && typeof candidate === "object" && !Array.isArray(candidate)
    ? Object.fromEntries(Object.entries(candidate).sort(([a], [b]) => a.localeCompare(b))) : candidate)).digest("hex");
}
type UploadedImage = { id: string; fileName: string; mimeType: string; size: number; path: string };
/** Paseo 0.18.2 `readUploadedImageFile`: only a regular file whose real path is inside `<home>/uploads`. */
async function readUploadedImage(home: string, image: UploadedImage) {
  const root = await realpath(join(home, "uploads")), path = await realpath(image.path.trim());
  const rel = relative(root, path);
  if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new Error("Uploaded image is outside the uploads directory.");
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    if (!(await handle.stat()).isFile()) throw new Error("Uploaded image is not a regular file.");
    const bytes = await handle.readFile();
    return { data: bytes.toString("base64"), uploaded: { ...image, size: bytes.byteLength, path } };
  } finally { await handle.close(); }
}
/** The request Paseo fingerprints. Since 0.18.2, uploaded images are read back from `home` into the prompt and listed with their resolved paths. */
export async function receiptRequest(wire: string, home: string): Promise<unknown> {
  const { text, options } = JSON.parse(wire);
  if (typeof text !== "string" || !options) throw new Error("Missing dispatch payload.");
  const images: { data: string; mimeType: string }[] = [...options.images ?? []];
  const uploadedImages: UploadedImage[] = [];
  const attachments: Record<string, unknown>[] = [];
  for (const a of options.attachments ?? []) {
    if (a.type !== "uploaded_file" || a.role !== "image") { attachments.push(a); continue; }
    const { data, uploaded } = await readUploadedImage(home, { id: a.id, fileName: a.fileName, mimeType: a.mimeType, size: a.size, path: a.path });
    images.push({ data, mimeType: a.mimeType }); uploadedImages.push(uploaded);
  }
  const history = attachments.filter(a => a.type === "text" && a.contextKind === "chat_history");
  const others = attachments.filter(a => !(a.type === "text" && a.contextKind === "chat_history"));
  const prompt = images.length || attachments.length ? [...history, ...(text.trim() ? [{ type: "text", text: text.trim() }] : []), ...images.map(i => ({ type: "image", data: i.data, mimeType: i.mimeType })), ...others] : text.trim();
  return { prompt, ...(uploadedImages.length ? { uploadedImages } : {}), activeTurnBehavior: options.activeTurnBehavior ?? "interrupt" };
}
export async function hasCompletedReceipt(home: string, host: string, agent: string, submission: Submission): Promise<boolean> {
  if (!submission.messageId || !submission.wire || submission.state !== "dispatching") return false;
  try {
    // A remote host's receipt must never be inferred from this daemon's files.
    if ((await readFile(join(home, "server-id"), "utf8")).trim() !== host) return false;
    const key = receiptDigest(["send", agent, submission.messageId]);
    const receipt = JSON.parse(await readFile(join(home, "agent-requests", `${key}.json`), "utf8"));
    return receipt.state === "completed" && receipt.agentId === agent && receipt.fingerprint === receiptDigest(await receiptRequest(submission.wire, home));
  } catch { return false; } // Missing, unreadable or changed receipts are uncertainty, never rejection.
}
