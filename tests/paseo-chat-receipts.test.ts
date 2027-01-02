import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { hasCompletedReceipt, receiptDigest, receiptRequest } from "../integrations/paseo/chat/receipts";
import type { Submission } from "../integrations/paseo/chat/model";

const cleanup: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => { for (const step of cleanup.splice(0).reverse()) await step(); });

const CREATE_TABLE = `
  CREATE TABLE IF NOT EXISTS message_receipts (
    receipt_key TEXT PRIMARY KEY,
    agent_id TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    state TEXT NOT NULL,
    updated_at_ms INTEGER NOT NULL
  )
`;

async function makeHome(hostId = "paseo-host") {
  const home = await realpath(await mkdtemp("/tmp/tether-receipts-"));
  cleanup.push(() => rm(home, { recursive: true, force: true }));
  await writeFile(join(home, "server-id"), `${hostId}\n`);
  return home;
}

function writeReceipt(home: string, row: { key: string; agentId: string; fingerprint: string; state: string; updatedAtMs?: number }) {
  const db = new Database(join(home, "paseo.db"));
  try {
    db.run(CREATE_TABLE);
    db.prepare("INSERT OR REPLACE INTO message_receipts (receipt_key, agent_id, fingerprint, state, updated_at_ms) VALUES (?, ?, ?, ?, ?)")
      .run(row.key, row.agentId, row.fingerprint, row.state, row.updatedAtMs ?? Date.now());
  } finally {
    db.close();
  }
}

function makeSubmission(wire: string, overrides: Partial<Submission> = {}): Submission {
  return {
    id: "sub-1",
    messageId: "msg-1",
    text: "hello",
    prose: "hello",
    state: "dispatching",
    attachments: [],
    draftIds: [],
    wire,
    ...overrides,
  };
}

test("queries completed receipts read-only from paseo.db and rejects non-completed, mismatched, or wrong-host entries", async () => {
  const home = await makeHome("host-1");
  const wire = JSON.stringify({ text: "Ship it", options: { messageId: "msg-1", activeTurnBehavior: "steer" } });
  const submission = makeSubmission(wire);
  const key = receiptDigest(["send", "agent-1", "msg-1"]);
  const fingerprint = receiptDigest(await receiptRequest(wire, home));

  // Missing paseo.db returns false and never creates the database file.
  expect(await hasCompletedReceipt(home, "host-1", "agent-1", submission)).toBe(false);
  expect(existsSync(join(home, "paseo.db"))).toBe(false);

  // Non-completed states return false.
  for (const state of ["pending", "running", "failed"]) {
    writeReceipt(home, { key, agentId: "agent-1", fingerprint, state });
    expect(await hasCompletedReceipt(home, "host-1", "agent-1", submission)).toBe(false);
  }

  // Completed receipt matches host, agent, and fingerprint.
  writeReceipt(home, { key, agentId: "agent-1", fingerprint, state: "completed" });
  expect(await hasCompletedReceipt(home, "host-1", "agent-1", submission)).toBe(true);

  // Wrong host, wrong agent, fingerprint mismatch, or non-dispatching state return false.
  expect(await hasCompletedReceipt(home, "other-host", "agent-1", submission)).toBe(false);
  expect(await hasCompletedReceipt(home, "host-1", "other-agent", submission)).toBe(false);
  expect(await hasCompletedReceipt(home, "host-1", "agent-1", makeSubmission(wire.replace("Ship it", "Changed")))).toBe(false);
  expect(await hasCompletedReceipt(home, "host-1", "agent-1", makeSubmission(wire, { state: "prepared" }))).toBe(false);
  expect(await hasCompletedReceipt(home, "host-1", "agent-1", makeSubmission(wire, { messageId: undefined }))).toBe(false);

  // Receipt stored for another agent under the same key is rejected.
  writeReceipt(home, { key, agentId: "different-agent", fingerprint, state: "completed" });
  expect(await hasCompletedReceipt(home, "host-1", "agent-1", submission)).toBe(false);
});

test("includes optional providerSwitch in receiptRequest when defined and verifies its fingerprint", async () => {
  const home = await makeHome("host-1");
  const providerSwitch = { provider: "anthropic", model: "claude-sonnet-4-6", modeId: "default", thinkingOptionId: "high" };
  const wireWithSwitch = JSON.stringify({
    text: "Continue on Claude",
    options: { messageId: "msg-sw", activeTurnBehavior: "queue", providerSwitch },
  });
  const wireWithoutSwitch = JSON.stringify({
    text: "Continue on Claude",
    options: { messageId: "msg-sw", activeTurnBehavior: "queue" },
  });

  expect(await receiptRequest(wireWithSwitch, home)).toEqual({
    prompt: "Continue on Claude",
    activeTurnBehavior: "queue",
    providerSwitch,
  });
  expect(await receiptRequest(wireWithoutSwitch, home)).toEqual({
    prompt: "Continue on Claude",
    activeTurnBehavior: "queue",
  });

  const key = receiptDigest(["send", "agent-1", "msg-sw"]);
  const fingerprint = receiptDigest(await receiptRequest(wireWithSwitch, home));
  writeReceipt(home, { key, agentId: "agent-1", fingerprint, state: "completed" });

  expect(await hasCompletedReceipt(home, "host-1", "agent-1", makeSubmission(wireWithSwitch, { messageId: "msg-sw" }))).toBe(true);
  expect(await hasCompletedReceipt(home, "host-1", "agent-1", makeSubmission(wireWithoutSwitch, { messageId: "msg-sw" }))).toBe(false);
});

test("fingerprints uploaded images inside <home>/uploads and rejects paths outside uploads", async () => {
  const home = await makeHome("host-1");
  const uploads = join(home, "uploads");
  await mkdir(uploads, { recursive: true });
  const imgPath = join(uploads, "diagram.png");
  const bytes = Buffer.from("png-bytes");
  await writeFile(imgPath, bytes);
  const outsidePath = join(home, "secret.png");
  await writeFile(outsidePath, bytes);

  const wireFor = (path: string) => JSON.stringify({
    text: "Look at this",
    options: {
      messageId: "msg-img",
      activeTurnBehavior: "interrupt",
      attachments: [{ type: "uploaded_file", role: "image", id: "u1", fileName: "diagram.png", mimeType: "image/png", size: 1, path }],
    },
  });

  const request = await receiptRequest(wireFor(imgPath), home);
  expect(request).toEqual({
    prompt: [
      { type: "text", text: "Look at this" },
      { type: "image", data: bytes.toString("base64"), mimeType: "image/png" },
    ],
    uploadedImages: [{ id: "u1", fileName: "diagram.png", mimeType: "image/png", size: bytes.byteLength, path: imgPath }],
    activeTurnBehavior: "interrupt",
  });

  const key = receiptDigest(["send", "agent-1", "msg-img"]);
  writeReceipt(home, { key, agentId: "agent-1", fingerprint: receiptDigest(request), state: "completed" });
  expect(await hasCompletedReceipt(home, "host-1", "agent-1", makeSubmission(wireFor(imgPath), { messageId: "msg-img" }))).toBe(true);
  expect(await hasCompletedReceipt(home, "host-1", "agent-1", makeSubmission(wireFor(outsidePath), { messageId: "msg-img" }))).toBe(false);
});

test("works under Node via node:sqlite DatabaseSync read-only path", async () => {
  const versionCheck = Bun.spawnSync(["node", "--version"]);
  if (versionCheck.exitCode !== 0) return;
  const home = await makeHome("host-node");
  const missingHome = await makeHome("host-node");
  const wire = JSON.stringify({ text: "Node check", options: { messageId: "msg-node", activeTurnBehavior: "steer" } });
  const key = receiptDigest(["send", "agent-node", "msg-node"]);
  const fingerprint = receiptDigest(await receiptRequest(wire, home));
  writeReceipt(home, { key, agentId: "agent-node", fingerprint, state: "completed" });

  const moduleUrl = pathToFileURL(resolve(import.meta.dir, "../integrations/paseo/chat/receipts.ts")).href;
  const script = `
    const { hasCompletedReceipt } = await import(${JSON.stringify(moduleUrl)});
    const sub = { id: "s", messageId: "msg-node", text: "Node check", prose: "Node check", state: "dispatching", attachments: [], draftIds: [], wire: ${JSON.stringify(wire)} };
    const matched = await hasCompletedReceipt(${JSON.stringify(home)}, "host-node", "agent-node", sub);
    const wrongHost = await hasCompletedReceipt(${JSON.stringify(home)}, "other", "agent-node", sub);
    const missing = await hasCompletedReceipt(${JSON.stringify(missingHome)}, "host-node", "agent-node", sub);
    process.stdout.write(JSON.stringify({ bun: typeof globalThis.Bun, matched, wrongHost, missing }));
  `;
  const proc = Bun.spawnSync(["node", "--no-warnings", "--input-type=module", "-e", script]);
  expect(proc.exitCode).toBe(0);
  expect(JSON.parse(proc.stdout.toString())).toEqual({ bun: "undefined", matched: true, wrongHost: false, missing: false });
  expect(existsSync(join(missingHome, "paseo.db"))).toBe(false);
});
