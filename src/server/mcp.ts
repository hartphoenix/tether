import { recipientInstruction } from "../shared/agent-identity";
import { operations, operationArguments, checkOperationArguments, mcpCommand } from "../shared/operations";
import { invalidRequest, INPUT_LIMITS } from "../shared/control-input";
import { createHash } from "node:crypto";
import { reviewContext } from "./review-context";
import { withErrorFacts } from "../shared/errors";

type ObjectValue = Record<string, any>;
type Dispatch = (route: string, body: ObjectValue) => Promise<any>;
const object = (value: unknown): value is ObjectValue => !!value && typeof value === "object" && !Array.isArray(value);
const versions = ["2025-03-26", "2025-06-18", "2025-11-25"];
/** Review mechanics for agents; the tether-review skill keeps only judgment. */
export const mcpInstructions = [
  "Tether review tools. `doc` is a Markdown path or id:UUID. Tools that take `actor` (review_start, reply, set_status, comment, acknowledge) need the same role name every time. Pass the agent_id that turn assign or takeover returned (recipientId). When a result includes `agent` with `issued: true`, pass `agent.id` as `agent_id` on every later call to those tools; when `agent.name` differs from your actor, the human renamed you: use that name.",
  "Start with review_start. Pages hold whole items. Each `next` entry is a complete call: make each one before acknowledging. A long message arrives cut, with `truncated: true`; its `next` entry reads the rest.",
  "Thread messages carry current text. For more, read `context` for a thread's passage, `outline` for headings, or `diff` with `from`; read `body` only when you need the whole document. When `reviewState` is `changed`, read `diff` from `acknowledgedBodyRevision`; when it is `never_reviewed`, read the relevant content.",
  "reply, set_status and comment take `operation_id`: choose a unique one before calling, and if the result is lost or uncertain, retry with the same ID and identical arguments, never a new one. Pass `expected_sequence` (the thread's `sequence`) to refuse a stale reply. folio_add and acknowledge are safe to repeat.",
  "comment: `quote` is exact rendered text, without Markdown syntax. If it repeats, add the two or three words just before it as `prefix` or just after it as `suffix`; on `quote_ambiguous`, use a returned candidate's prefix and suffix.",
  "acknowledge takes the `cursor` of the last review_start page you fully handled, including every thread and any body review. Continuation tokens are not cursors. Reading never acknowledges; never start a fresh review_start only to get a newer cursor.",
  "Errors set `isError` and `error.code`; `error.details.outcome` says whether anything applied, and `error.details.retrySafe` whether repeating the identical call is harmless.",
].join("\n");
export const mcpTools = operations.map(operation => ({
  name: operation.name, description: operation.description,
  inputSchema: { type: "object", properties: Object.fromEntries(operation.arguments.map(name => [name, operationArguments[name]!.schema])), required: operation.required, additionalProperties: false },
  annotations: { readOnlyHint: operation.readOnly },
}));

async function callTool(name: string, input: unknown, caller: string | null, dispatch: Dispatch) {
  const args = checkOperationArguments(name, input), operation = operations.find(item => item.name === name)!;
  const command = mcpCommand(operation, args);
  for (const key of command.required) {
    if (key === "operation_id" || !operationArguments[key]!.schema) continue;
    if (args[key] === undefined) throw invalidRequest(`${name}${args.mode ? ` with mode "${args.mode}"` : ""} requires ${key}.`);
  }
  const body: ObjectValue = {};
  for (const key of command.arguments) {
    const argument = operationArguments[key]!;
    if (args[key] === undefined) continue;
    if (argument.kind === "document") Object.assign(body, args.doc.startsWith("id:") ? { documentId: args.doc.slice(3) } : { path: args.doc });
    else if (argument.field) body[argument.field] = args[key];
  }
  if (command.arguments.includes("operation_id")) body.operationId ??= crypto.randomUUID();
  if (operation.arguments.includes("actor")) {
    if (caller) body.agentId = `paseo:${caller}`;
    else if (!body.agentId) body.issueAgentId = true;
  }
  const run = async (route: string, value: ObjectValue) => {
    const result = await dispatch(route, { ...value });
    if (result?.agent?.next) result.agent.next = result.agent.issued
      ? recipientInstruction(result.agent.id, true)
      : `The human named you "${result.agent.name}"; use that actor on later Tether tool calls.`;
    return result;
  };
  if (name === "review_start") {
    const { pending, ...context } = await reviewContext(run, body, "whole", read => {
      if (read.kind === "thread") return { tool: "thread", arguments: { doc: args.doc, id: read.id, ...(read.continuation ? { continuation: read.continuation } : {}) } };
      if (read.kind === "event") return { tool: "read", arguments: { doc: args.doc, mode: "event", event: read.id, offset: read.offset } };
      return { tool: name, arguments: { ...args, ...(read.agentId ? { agent_id: read.agentId } : {}), continuation: read.continuation } };
    });
    if (!command.result(pending)) throw new Error("Operation returned an invalid result.");
    return { ...pending, ...context };
  }
  const result = await run(command.httpRoute, { ...body, ...(operation.readOnly ? { pageMode: "whole" } : {}) });
  if (!command.result(result)) throw new Error("Operation returned an invalid result.");
  if (name === "reply" && args.resolve) {
    const status = await run("/control/review/resolve", { ...body, agentId: result.agent?.id ?? body.agentId, issueAgentId: false, expectedThreadSequence: undefined, operationId: `resolve:${createHash("sha256").update(body.operationId).digest("hex")}` });
    return { ...result, status };
  }
  const next: ObjectValue[] = [];
  if (name === "read" && args.mode === "body") {
    if (result.truncated && result.offset !== null) next.push({ tool: name, arguments: { ...args, offset: result.offset } });
    return next.length ? { ...result, next } : result;
  }
  if (name === "read" && args.mode === "event" && result.event?.truncated && result.event.offset !== null) next.push({ tool: name, arguments: { ...args, offset: result.event.offset } });
  if (name === "thread") {
    if (result.continuation) next.push({ tool: name, arguments: { ...args, continuation: result.continuation } });
    for (const message of result.messages) if (message.truncated && message.offset !== null) next.push({ tool: "read", arguments: { doc: args.doc, mode: "event", event: message.id, offset: message.offset } });
  }
  if (next.length) return { ...result, next };
  return result;
}

/** Stateless JSON Streamable HTTP; all document behavior lives behind dispatch. */
export async function handleMcp(request: Request, dispatch: Dispatch, version: string): Promise<Response> {
  if (request.method === "DELETE") return new Response(null, { status: 200 });
  if (request.method !== "POST") return new Response(null, { status: 405, headers: { allow: "POST, DELETE" } });
  let message: ObjectValue;
  try {
    const text = await request.text();
    if (Buffer.byteLength(text) > INPUT_LIMITS.markdown) throw invalidRequest("MCP request exceeds its byte limit.");
    message = JSON.parse(text);
  } catch { return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Invalid JSON." } }, { status: 400 }); }
  if (!object(message) || message.jsonrpc !== "2.0" || typeof message.method !== "string" || message.id !== undefined && typeof message.id !== "string" && typeof message.id !== "number") return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid request." } }, { status: 400 });
  if (message.id === undefined) return new Response(null, { status: 202 });
  const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id: message.id, result });
  const server = { serverInfo: { name: "tether", version }, capabilities: { tools: {} }, instructions: mcpInstructions };
  if (message.method === "initialize") return reply({ ...server, protocolVersion: versions.includes(message.params?.protocolVersion) ? message.params.protocolVersion : versions.at(-1) });
  if (message.method === "server/discover") return reply({ ...server, protocolVersion: "2026-07-28", tools: mcpTools });
  if (message.method === "ping") return reply({});
  if (message.method === "tools/list") return reply({ tools: mcpTools });
  if (message.method !== "tools/call") return Response.json({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found." } });
  let result: ObjectValue, isError = false;
  const call = message;
  try { result = await callTool(message.params?.name, message.params?.arguments ?? {}, new URL(request.url).searchParams.get("callerAgentId"), dispatch); }
  catch (cause) {
    isError = true;
    const error = cause as Error & { code?: string; status?: number; details?: unknown };
    const message = error?.code === "agent_name_taken"
      ? "This actor name is taken. If it's yours, pass the agent_id Tether gave you (for a Go role, the recipientId from turn assign or takeover). A new conversation that no longer has that agent_id should choose another actor."
      : String(error?.message ?? cause).replaceAll("--agent-id", "agent_id").replaceAll("--actor", "actor");
    const tool = operations.find(item => item.name === call.params?.name), args = object(call.params?.arguments) ? call.params.arguments : {};
    result = { error: { code: error?.code ?? "internal_error", message, details: withErrorFacts(error?.status ?? 500, error?.details, { read: tool?.readOnly, replayable: typeof args.operation_id === "string" }) } };
  }
  return reply({ structuredContent: result, content: [{ type: "text", text: JSON.stringify(result) }], ...(isError ? { isError: true } : {}) });
}
