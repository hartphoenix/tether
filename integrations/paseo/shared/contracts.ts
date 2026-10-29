import { goDocumentActions } from "../../../src/shared/folio-document-actions";
import { defineRpc, defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

const pathSchema = z.string().min(1).max(32768);
const idSchema = z.string().min(1).max(256);
// Missing generations are accepted by validation only to return a useful reload error.
const generationInput = { generation: z.string().max(128).optional() };
export const connectionSchema = z.object({ generation: z.string(), tetherPath: z.string(), profile: z.string(), shared: z.boolean().optional(), libraryId: z.string().uuid().optional(), sharedOrigin: z.string().url().optional() });
export type Connection = z.infer<typeof connectionSchema>;

/** The subset of a Tether Folio entry the plugin renders. */
export const folioEntrySchema = z.object({
  documentId: z.string().uuid().optional(),
  machineId: z.string().optional(),
  path: z.string(),
  name: z.string(),
  directory: z.string(),
  repository: z.string().nullable(),
  pinned: z.boolean(),
  missing: z.boolean(),
  attentionCount: z.number(),
  view: z.enum(["active", "archive"]).optional(),
  hasConversation: z.boolean().optional(),
  agents: z.array(z.object({ agentId: idSchema, receiverId: idSchema, name: z.string(), icon: z.string().nullable(), colorSlot: z.number().nullable(), state: z.string(), label: z.string().optional(), reason: z.string().optional() })).optional(),
  seen: z.object({ bodyRevision: z.string(), threadSequence: z.number().int().min(0) }).nullable().optional(),
  unread: z.boolean().optional(),
  openedAt: z.number(),
});
export type FolioEntry = z.infer<typeof folioEntrySchema>;

/** This address has already been authorized against the local receiver's connection. */
export const sharedReaderSchema = z.object({ origin: z.string(), documentId: z.string().uuid(), url: z.string() }).refine(value => {
  try {
    const url = new URL(value.url);
    return url.protocol === "https:" && url.origin === value.origin && !url.username && !url.password && !url.search && !url.hash
      && url.pathname === `/reader/d/${value.documentId}/` && url.href === value.url;
  } catch { return false; }
}, "Invalid shared reader address");
export type SharedReader = z.infer<typeof sharedReaderSchema>;

/** A reader tab for a client that can open tabs, resolved to its Paseo workspace. */
export const documentIntentSchema = z.object({
  kind: z.literal("document").optional(),
  id: z.string(),
  url: z.string(),
  workspaceId: z.string(),
  sharedReader: sharedReaderSchema.optional(),
  documentId: z.string().uuid().optional(),
  /** Legacy daemons identify reader panels by canonical path. */
  path: z.string().optional(),
});
export const agentChatIntentSchema = z.object({ kind: z.literal("agent-chat"), id: idSchema, workspaceId: idSchema, roleId: idSchema, documentId: z.string().uuid() });
export const intentSchema = z.union([documentIntentSchema, agentChatIntentSchema]);
export type DocumentIntent = z.infer<typeof documentIntentSchema>;
export type Intent = z.infer<typeof intentSchema>;

/** A document announced to one workspace's header button. */
export const noticeSchema = z.object({ path: z.string().optional(), name: z.string(), documentId: z.string().uuid().optional(), machineId: z.string().optional(), sharedReader: sharedReaderSchema.optional() });
export type Notice = z.infer<typeof noticeSchema>;

export const statusSchema = z.object({
  connected: z.boolean(),
  tether: z.string().nullable(),
  error: z.string().nullable(),
});
export type HubStatus = z.infer<typeof statusSchema>;

export const pumpBatchSchema = z.object({
  connection: connectionSchema.nullable(),
  revision: z.number(),
  folioRevision: z.number().optional(),
  intents: z.array(intentSchema),
  folio: z.array(folioEntrySchema).nullable(),
  notices: z.record(z.string(), noticeSchema),
  /** Whether the Tether header button is shown at all. */
  buttons: z.boolean(),
  /** Whether readers open as plugin panels instead of browser tabs. */
  readerPanels: z.boolean().optional(),
  status: statusSchema,
});
export type PumpBatch = z.infer<typeof pumpBatchSchema>;

/** Resolves when the hub changes past `revision`, or with executor work, or after at most 25 s. */
export const pumpRpc = defineRpc({
  name: "tether.pump",
  input: z.object({ revision: z.number().int().min(-1).max(Number.MAX_SAFE_INTEGER), executor: z.boolean(), agentChat: z.boolean().optional(), generation: z.string().max(128).nullable().optional() }),
  output: pumpBatchSchema,
});

/** Resolve immediately before navigation, never when the user queues the intent. */
export const agentChatRpc = defineRpc({
  name: "tether.agent-chat",
  input: z.object({ ...generationInput, roleId: idSchema, documentId: z.string().uuid() }),
  output: z.object({ agentId: idSchema, hostId: idSchema }),
});

export const ackRpc = defineRpc({
  name: "tether.ack",
  input: z.object({ ...generationInput, ids: z.array(idSchema).max(256) }),
  output: z.object({ acknowledged: z.number() }),
});

/** Ask Tether to open a document for the user in a workspace; the tab arrives as an intent. */
export const openRpc = defineRpc({
  name: "tether.open",
  input: z.object({ ...generationInput, path: pathSchema.optional(), documentId: z.string().uuid().optional(), workspaceId: idSchema, openThreads: z.boolean().optional() }).refine(value => Boolean(value.documentId || value.path)),
  output: z.object({ queued: z.boolean() }),
});

/** A human chooses a notice already held by this workspace; callers cannot supply URLs. */
export const openNoticeRpc = defineRpc({
  name: "tether.open-notice",
  input: z.object({ ...generationInput, documentId: z.string().uuid(), workspaceId: idSchema }),
  output: z.object({ queued: z.boolean() }),
});

export const pinRpc = defineRpc({
  name: "tether.pin",
  input: z.object({ ...generationInput, path: pathSchema.optional(), documentId: z.string().uuid().optional(), pinned: z.boolean() }).refine(value => Boolean(value.documentId || value.path)),
  output: z.object({ pinned: z.boolean() }),
});

export const folioViewSchema = z.object({ url: z.string().url(), expiresAt: z.number().finite(), sharedOrigin: z.string().url().optional() });
export type FolioView = z.infer<typeof folioViewSchema>;

/** Expected settings bind the launch to the client's cached connection, not a new executable. */
export const folioViewRpc = defineRpc({
  name: "tether.folio-view",
  input: z.object({ ...generationInput, workspaceId: idSchema, tetherPath: z.string().max(32768), profile: idSchema }),
  output: folioViewSchema,
});

export const tetherSettings = defineSettings({
  id: "tether",
  scope: "host",
  version: 1,
  schema: z.object({
    tetherPath: z.string().trim().max(32768).default(""),
    profile: z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/, "Use 1–64 letters, numbers, underscores or hyphens").default("preview"),
    sharedConnection: z.string().trim().max(32768).default(""),
    buttons: z.boolean().default(true),
    readerPanels: z.boolean().default(true),
  }),
});
export type TetherSettings = z.infer<typeof tetherSettings.schema>;

export const themeRpc = defineRpc({
  name: "tether.theme",
  input: z.object({ ...generationInput, clientId: z.string().uuid(), theme: z.string().max(128).nullable(), tetherPath: z.string().max(32768), profile: idSchema }),
  output: z.object({ updated: z.boolean() }),
});

export const turnBehaviorRpc = defineRpc({ name: "tether.turn-behavior", input: z.object({ generation: z.string(), hostId: z.string(), agentId: z.string(), behavior: z.enum(["steer", "interrupt", "queue"]) }), output: z.object({ updated: z.boolean() }) });

export const turnStatusRpc = defineRpc({ name: "tether.turn-status", input: z.object({}), output: z.object({ connected: z.boolean(), stage: z.string().optional(), connections: z.number().optional(), hostId: z.string().optional() }) });

/** Registrations follow the role's current receiver; the pump supplies invalidations. */
export const agentDocumentsRpc = defineRpc({ name: "tether.agent-documents",
  input: z.object({ ...generationInput, agentId: idSchema }), output: z.object({ rows: z.array(folioEntrySchema) }) });

/** The same scoped agent actions used by reader and Folio menus. */
export const agentMenuRpc = defineRpc({ name: "tether.agent-menu",
  input: z.object({ ...generationInput, workspaceId: idSchema, documentId: z.string().uuid(),
    action: z.enum(["prompt", "rename", "remove", "go", "reach", "send", "chat-available", "chat"]),
    agentId: idSchema.optional(), name: z.string().max(80).optional(), additional: z.boolean().optional(),
    create: z.boolean().optional(), operationId: idSchema.optional() }),
  output: z.unknown() });

/** Deliberately narrower than the Folio HTTP action endpoint. */
export const documentMenuRpc = defineRpc({ name: "tether.document-menu",
  input: z.object({ ...generationInput, workspaceId: idSchema, documentId: z.string().uuid(),
    action: z.enum(goDocumentActions), confirmed: z.boolean().optional() }).strict(),
  output: z.object({ copiedPath: z.string().optional(), confirmationRequired: z.boolean().optional() }) });
