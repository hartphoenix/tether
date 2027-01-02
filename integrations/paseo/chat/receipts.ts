import { createHash } from "node:crypto";
import { constants, existsSync } from "node:fs";
import { open, readFile, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import type { Submission } from "./model";

/** Read-only adapter for Paseo's durable receipts in `paseo.db` (0.23.0+). Never retries a send. */
export function receiptDigest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value, (_key, candidate) => candidate !== null && typeof candidate === "object" && !Array.isArray(candidate)
    ? Object.fromEntries(Object.entries(candidate).sort(([a], [b]) => a.localeCompare(b))) : candidate)).digest("hex");
}
type UploadedImage = { id: string; fileName: string; mimeType: string; size: number; path: string };
type ReceiptRow = { agent_id: unknown; fingerprint: unknown; state: unknown };
type SqliteHandle = { prepare(sql: string): { get(...params: unknown[]): unknown }; close(): void };

/** Paseo `readUploadedImageFile`: only a regular file whose real path is inside `<home>/uploads`. */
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

/** The request Paseo fingerprints. Uploaded images are read back from `home` into the prompt and listed with their resolved paths. */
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
  return {
    prompt,
    ...(uploadedImages.length ? { uploadedImages } : {}),
    ...(options.sourceAgentId !== undefined ? { sourceAgentId: options.sourceAgentId } : {}),
    ...(options.sourceAgentServerId !== undefined ? { sourceAgentServerId: options.sourceAgentServerId } : {}),
    ...(options.sessionMode !== undefined ? { sessionMode: options.sessionMode } : {}),
    activeTurnBehavior: options.activeTurnBehavior ?? (options.sourceAgentId ? "steer" : "interrupt"),
    ...(options.providerSwitch ? { providerSwitch: options.providerSwitch } : {}),
  };
}

/** Read one `message_receipts` row read-only without creating `paseo.db`. Supports Bun (`bun:sqlite`) and Node 24+ (`node:sqlite`). */
async function readReceiptRow(dbPath: string, key: string): Promise<ReceiptRow | undefined> {
  if (!existsSync(dbPath)) return undefined;
  let db: SqliteHandle | undefined;
  try {
    if (typeof (globalThis as { Bun?: unknown }).Bun !== "undefined") {
      const specifier = "bun" + ":sqlite";
      const { Database } = await import(specifier) as { Database: new (path: string, options: { readonly: true }) => SqliteHandle };
      db = new Database(dbPath, { readonly: true });
    } else {
      const specifier = "node" + ":sqlite";
      const { DatabaseSync } = await import(specifier) as { DatabaseSync: new (path: string, options: { readOnly: true }) => SqliteHandle };
      db = new DatabaseSync(dbPath, { readOnly: true });
    }
    const row = db.prepare("SELECT agent_id, fingerprint, state FROM message_receipts WHERE receipt_key = ?").get(key);
    return row && typeof row === "object" ? row as ReceiptRow : undefined;
  } finally {
    try { db?.close(); } catch {}
  }
}

export async function hasCompletedReceipt(home: string, host: string, agent: string, submission: Submission): Promise<boolean> {
  if (!submission.messageId || !submission.wire || submission.state !== "dispatching") return false;
  try {
    // A remote host's receipt must never be inferred from this daemon's files.
    if ((await readFile(join(home, "server-id"), "utf8")).trim() !== host) return false;
    const key = receiptDigest(["send", agent, submission.messageId]);
    const row = await readReceiptRow(join(home, "paseo.db"), key);
    if (!row || row.state !== "completed" || row.agent_id !== agent) return false;
    return row.fingerprint === receiptDigest(await receiptRequest(submission.wire, home));
  } catch { return false; } // Missing, unreadable or changed receipts are uncertainty, never rejection.
}
