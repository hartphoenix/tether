import { operations, operationArguments, checkOperationInput } from "../shared/operations";
import { invalidRequest, validateControlInput, INPUT_LIMITS } from "../shared/control-input";
import { wholeItem } from "../documents/agent-reads";

type ObjectValue = Record<string, any>;
type Dispatch = (route: string, body: ObjectValue) => Promise<any>;
const object = (value: unknown): value is ObjectValue => !!value && typeof value === "object" && !Array.isArray(value);
const versions = ["2025-03-26", "2025-06-18", "2025-11-25"];
export const mcpTools = operations.map(operation => ({
  name: operation.name, description: operation.description,
  inputSchema: { type: "object", properties: Object.fromEntries(operation.arguments.map(name => [name, operationArguments[name]!.schema])), required: operation.required, additionalProperties: false },
  annotations: { readOnlyHint: operation.readOnly },
}));

function argumentsFor(name: string, args: unknown): ObjectValue {
  const operation = operations.find(item => item.name === name);
  if (!operation) throw invalidRequest("Unknown tool.");
  if (!object(args)) throw invalidRequest("Tool arguments must be an object.");
  for (const required of operation.required) if (!(required in args)) throw invalidRequest(`${name} requires ${required}.`);
  for (const [key, value] of Object.entries(args)) {
    if (!operation.arguments.includes(key)) throw invalidRequest(`Unknown argument: ${key}.`);
    const schema = operationArguments[key]!.schema!;
    const valid = schema.type === "integer" ? Number.isSafeInteger(value) && value >= Number(schema.minimum)
      : schema.type === "array" ? Array.isArray(value) && value.length > 0 && value.every(item => typeof item === "string" && item.trim())
      : typeof value === schema.type;
    if (!valid || Array.isArray(schema.enum) && !schema.enum.includes(value)) throw invalidRequest(`Invalid ${key}.`);
  }
  return args;
}

async function callTool(name: string, input: unknown, caller: string | null, dispatch: Dispatch) {
  const args = argumentsFor(name, input), operation = operations.find(item => item.name === name)!;
  const command = operation.commands.find(item => item.select ? Object.entries(item.select).every(([key, value]) => args[key] === value) : item.name !== "quote-candidates")!;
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
  const result = await run(command.httpRoute, { ...body, ...(operation.readOnly ? { pageMode: "whole" } : {}), ...(name === "review_start" ? { maxBytes: 4096 } : {}) });
  if (!command.result(result)) throw new Error("Operation returned an invalid result.");
  if (name === "review_start") {
    const { documentId, path, title, bodyRevision } = await run("/control/document/read", body);
    const document = { documentId, path, title, bodyRevision };
    const ids = [...new Set<string>(result.events.map((event: ObjectValue) => event.threadId).filter(Boolean))];
    const threads = [], next: ObjectValue[] = [];
    const identity = result.agent?.id ?? body.agentId;
    for (const id of ids.slice(0, 3)) {
      const thread = await run("/control/review/thread", { ...body, threadId: id, pageMode: "whole", maxBytes: 3072 });
      threads.push(thread);
      for (const message of thread.messages) if (message.truncated && message.offset !== null) next.push({ tool: "read", arguments: { doc: args.doc, mode: "event", event: message.id, offset: message.offset } });
      if (thread.continuation) next.push({ tool: "thread", arguments: { doc: args.doc, id, continuation: thread.continuation } });
    }
    for (const id of ids.slice(3)) next.push({ tool: "thread", arguments: { doc: args.doc, id } });
    if (result.continuation) next.push({ tool: name, arguments: { ...args, ...(identity ? { agent_id: identity } : {}), continuation: result.continuation } });
    return { ...result, document, threads, next };
  }
  if (name === "reply" && args.resolve) {
    const status = await run("/control/review/resolve", { ...body, agentId: result.agent?.id ?? body.agentId, issueAgentId: false, expectedThreadSequence: undefined, operationId: `${body.operationId}:resolve` });
    return { ...result, status };
  }
  const next: ObjectValue[] = [];
  if (name === "read" && args.mode === "body") {
    const page = wholeItem(result, 16000, args.offset ?? 0);
    if (page.truncated && page.offset !== null) next.push({ tool: name, arguments: { ...args, offset: page.offset } });
    return next.length ? { ...page, next } : page;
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
