import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";
import { parseChatRequest, type ChatState, type ChatRequest } from "./model";
const input = z.unknown().transform(value => parseChatRequest(value));
export const chatRpc = defineRpc({ name: "tether.chat", input, output: z.custom<ChatState>() });
export const reconcileRpc = defineRpc({ name: "tether.chat-reconcile", input: z.object({ generation: z.string().min(1).max(256), host: z.string().min(1).max(256), agent: z.string().min(1).max(256) }), output: z.object({ accepted: z.boolean(), state: z.custom<ChatState>() }) });
/** A composer's chat: an event each time it may have changed, so the composer reads it; nothing while it doesn't change. */
export const chatEvents = defineSubscription({ name: "tether.chat-events", input: z.object({ generation: z.string().min(1).max(256), host: z.string().min(1).max(256), agent: z.string().min(1).max(256) }), event: z.object({ revision: z.string().max(256).nullable() }) });
export type { ChatRequest };
