import { operations, operationArguments, checkOperationInput, checkOperationArguments, mcpCommand } from "../shared/operations";
import { invalidRequest, validateControlInput, INPUT_LIMITS } from "../shared/control-input";
import { createHash } from "node:crypto";
import { reviewContext } from "./review-context";

type ObjectValue = Record<string, any>;
type Dispatch = (route: string, body: ObjectValue) => Promise<any>;
const object = (value: unknown): value is ObjectValue => !!value && typeof value === "object" && !Array.isArray(value);
const versions = ["2025-03-26", "2025-06-18", "2025-11-25"];
export const mcpTools = operations.map(operation => ({
  name: operation.name, description: operation.description,
  inputSchema: { type: "object", properties: Object.fromEntries(operation.arguments.map(name => [name, operationArguments[name]!.schema])), required: operation.required, additionalProperties: false },
  annotations: { readOnlyHint: operation.readOnly },
}));

async function callTool(name: string, input: unknown, caller: string | null, dispatch: Dispatch) {
  const args = checkOperationArguments(name, input), operation = operations.find(item => item.name === name)!;
  const command = mcpCommand(operation, args);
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
  checkOperationInput(command, body);
  validateControlInput(body, command.httpRoute);
  const run = async (route: string, value: ObjectValue) => dispatch(route, { ...value });
  if (name === "review_start") {
    const { pending, ...context } = await reviewContext(run, body, "whole", read => {
      if (read.kind === "thread") return { tool: "thread", arguments: { doc: args.doc, id: read.id, ...(read.continuation ? { continuation: read.continuation } : {}) } };
      if (read.kind === "event") return { tool: "read", arguments: { doc: args.doc, mode: "event", event: read.id, offset: read.offset } };
      return { tool: name, arguments: { ...args, ...(read.agentId ? { agent_id: read.agentId } : {}), continuation: read.continuation } };
    });
    if (!command.result(pending)) throw new Error("Operation returned an invalid result.");
    return { ...pending, ...context };
  }
  const result = await run(command.httpRoute, { ...body, ...(operation.readOnly ? { pageMode: "whole" } : {}), ...(name === "read" && args.mode === "body" ? { offset: args.offset } : {}) });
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
  const server = { serverInfo: { name: "tether", version }, capabilities: { tools: {} } };
  if (message.method === "initialize") return reply({ ...server, protocolVersion: versions.includes(message.params?.protocolVersion) ? message.params.protocolVersion : versions.at(-1) });
  if (message.method === "server/discover") return reply({ ...server, protocolVersion: "2026-07-28", tools: mcpTools });
  if (message.method === "ping") return reply({});
  if (message.method === "tools/list") return reply({ tools: mcpTools });
  if (message.method !== "tools/call") return Response.json({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found." } });
  let result: ObjectValue, isError = false;
  try { result = await callTool(message.params?.name, message.params?.arguments ?? {}, new URL(request.url).searchParams.get("callerAgentId"), dispatch); }
  catch (cause) {
    isError = true;
    const error = cause as Error & { code?: string; details?: unknown };
    result = { error: { code: error.code ?? "internal_error", message: error.message, ...(error.details ? { details: error.details } : {}) } };
  }
  return reply({ structuredContent: result, content: [{ type: "text", text: JSON.stringify(result) }], ...(isError ? { isError: true } : {}) });
}
