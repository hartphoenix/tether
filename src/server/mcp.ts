import { issuedInstruction } from "../shared/agent-identity";
import { operations, operationArguments, checkOperationArguments, folioEntryResult, mcpCommand } from "../shared/operations";
import { invalidRequest, INPUT_LIMITS } from "../shared/control-input";
import { createHash } from "node:crypto";
import { withErrorFacts } from "../shared/errors";
import { mcpCaller } from "./caller";

type ObjectValue = Record<string, any>;
type Dispatch = (route: string, body: ObjectValue) => Promise<any>;
const object = (value: unknown): value is ObjectValue => !!value && typeof value === "object" && !Array.isArray(value);
const versions = ["2025-03-26", "2025-06-18", "2025-11-25"];
/** Review mechanics for agents; the tether-review skill keeps only judgment. */
export const mcpInstructions = [
  "Tether review tools. `doc` is a Markdown path or id:UUID. Tools that take `actor` need the same role name every time. Pass the agent_id that turn assign or takeover returned (recipientId). When a result includes `agent` with `issued: true`, pass `agent.id` as `agent_id` on later calls; when `agent.name` differs from your actor, the human renamed you: use that name.",
  "Start with review_start. It returns each thread with new activity: an open thread with its passage and new messages, after the one message they follow; a resolved or deleted thread as one line. `earlier` counts older messages; read them with thread only if you need them. A `continuation` means more threads did not fit: call review_start with it.",
  "When `reviewState` is `changed`, read `diff` from `acknowledgedBodyRevision`; when `never_reviewed`, read the content you need (`outline`, `context`, or `body`). A message or body cut short carries `truncated`; read the rest with `read`.",
  "reply, set_status and comment take `operation_id`: choose a unique one, and if the result is lost or uncertain, retry with the same ID and arguments. Pass `expected_sequence` (the thread's `sequence`) to refuse a stale reply. folio_add and acknowledge are safe to repeat.",
  "comment: `quote` is exact rendered text, without Markdown syntax. If it repeats, add the few words just before it as `prefix` or after it as `suffix`; on `quote_ambiguous`, use a returned candidate's prefix and suffix.",
  "A Go message ends with `<tether-turn ... />`. When `<tether-review>` precedes it, that is your review, as review_start returns it: work from it without calling review_start.",
  "A reply acknowledges its own thread. For a body change and threads you didn't reply to, acknowledge with the `cursor` of the last review you handled, from review_start or a Go. Reading never acknowledges.",
  "Errors set `isError` and `error.code`; `error.details.outcome` says whether anything applied, and `error.details.retrySafe` whether repeating the identical call is harmless.",
].join("\n");
export const mcpTools = operations.map(operation => ({
  name: operation.name, description: operation.description,
  inputSchema: { type: "object", properties: Object.fromEntries(operation.arguments.map(name => [name, operationArguments[name]!.schema])), required: operation.required, additionalProperties: false },
  annotations: { readOnlyHint: operation.readOnly },
}));

/** `caller` names the conversation behind the call, or null when Tether can't tell; an `agent_id` the agent passes wins. */
async function callTool(name: string, input: unknown, caller: () => Promise<string | null>, dispatch: Dispatch) {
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
  if (operation.arguments.includes("actor") && !body.agentId) {
    const id = await caller();
    if (id) body.agentId = id; else body.issueAgentId = true;
  }
  const run = async (route: string, value: ObjectValue) => {
    const result = await dispatch(route, { ...value });
    if (result?.agent?.next) result.agent.next = result.agent.issued
      ? issuedInstruction(result.agent.id)
      : `The human named you "${result.agent.name}"; use that actor on later Tether tool calls.`;
    return result;
  };
  // The CLI's `document read` returns the whole file; an agent tool reads it a page at a time.
  const result = await run(command.httpRoute, { ...body, ...(command.name === "document.read" ? { pageMode: "whole" } : {}) });
  if (!command.result(result)) throw new Error("Operation returned an invalid result.");
  if (name === "reply" && args.resolve) {
    const status = await run("/control/review/resolve", { ...body, agentId: result.agent?.id ?? body.agentId, issueAgentId: false, expectedThreadSequence: undefined, operationId: `resolve:${createHash("sha256").update(body.operationId).digest("hex")}` });
    return { ...result, status };
  }
  return name === "folio_add" ? folioEntryResult(result) : result;
}

/** Stateless JSON Streamable HTTP; all document behavior lives behind dispatch.
 * `onInitialize` receives the plugin's `host` parameter, so the service knows which agent host reached it.
 * `connectionSession` finds the Claude Code session that owns the request's connection. */
export async function handleMcp(request: Request, dispatch: Dispatch, version: string, onInitialize: (host: string | null) => void = () => {},
  connectionSession: () => Promise<string | undefined> = async () => undefined): Promise<Response> {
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
  if (message.method === "initialize") onInitialize(new URL(request.url).searchParams.get("host"));
  if (message.method === "initialize") return reply({ ...server, protocolVersion: versions.includes(message.params?.protocolVersion) ? message.params.protocolVersion : versions.at(-1) });
  if (message.method === "server/discover") return reply({ ...server, protocolVersion: "2026-07-28", tools: mcpTools });
  if (message.method === "ping") return reply({});
  if (message.method === "tools/list") return reply({ tools: mcpTools });
  if (message.method !== "tools/call") return Response.json({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found." } });
  let result: ObjectValue, isError = false;
  try { result = await callTool(message.params?.name, message.params?.arguments ?? {}, () => mcpCaller(request, message.params?._meta, connectionSession), dispatch); }
  catch (cause) {
    isError = true;
    const error = cause as Error & { code?: string; status?: number; details?: unknown };
    const text = String(error?.message ?? cause).replaceAll("--agent-id", "agent_id").replaceAll("--actor", "actor");
    const tool = operations.find(item => item.name === message.params?.name), args = object(message.params?.arguments) ? message.params.arguments : {};
    result = { error: { code: error?.code ?? "internal_error", message: text, details: withErrorFacts(error?.status ?? 500, error?.details, { read: tool?.readOnly, replayable: typeof args.operation_id === "string" }) } };
  }
  // One representation: clients that print both structuredContent and text would show every result twice.
  return reply({ content: [{ type: "text", text: JSON.stringify(result) }], ...(isError ? { isError: true } : {}) });
}
