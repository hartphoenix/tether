import { agentView, checkToolArguments, toolSchema, verbNamed, verbs } from "../shared/operations";
import { INPUT_LIMITS } from "../shared/control-input";
import type { AgentError } from "../shared/errors";
import { mcpCaller } from "./caller";

type ObjectValue = Record<string, any>;
type Dispatch = (route: string, body: ObjectValue) => Promise<any>;
const object = (value: unknown): value is ObjectValue => !!value && typeof value === "object" && !Array.isArray(value);
const versions = ["2025-03-26", "2025-06-18", "2025-11-25"];
/** What every agent session with Tether's tools reads: what a Go is, reply by thread, edit the file yourself, and how to quote. */
export const mcpInstructions = [
  "A Go asks for your next turn on a document: a message ending in `<tether-turn … />`, with your review before it in `<tether-review>`, or a `tether-turn:` line naming the document, which carries no review; call `review` for it. A `request` in the review is the human's note on the whole document for this turn; a list holds notes from Gos that didn't reach you, earliest first.",
  "Answer each comment with `reply`, by its thread ID.",
  "Edit a document with your own file tools; Tether sees the change.",
  "`quote` is the passage as it reads rendered, without Markdown syntax.",
].join("\n");
export const mcpTools = verbs.filter(verb => verb.tool).map(verb => ({
  name: verb.name, description: verb.description, inputSchema: toolSchema(verb), annotations: { readOnlyHint: verb.readOnly },
}));

/** `caller` names the conversation behind the call, or null when Tether can't tell; an `agent` the agent passes wins. */
async function callTool(name: string, input: unknown, caller: () => Promise<string | null>, dispatch: Dispatch): Promise<string> {
  const body = { ...checkToolArguments(name, input) };
  if (body.agent === undefined) {
    const id = await caller();
    if (id) body.agent = id;
  }
  const view = agentView(verbNamed(name)!, await dispatch(`/control/${name}`, body));
  return !view ? "ok" : "text" in view ? view.text : JSON.stringify(view.data);
}

/** Stateless JSON Streamable HTTP; all document behavior lives behind dispatch.
 * `onInitialize` receives the plugin's `host` parameter, so the service knows which agent host reached it.
 * `connectionSession` finds the Claude Code session that owns the request's connection.
 * `failure` turns a thrown error into the refusal an agent reads. */
export async function handleMcp(request: Request, dispatch: Dispatch, version: string, failure: (cause: unknown) => { error: AgentError },
  onInitialize: (host: string | null) => void = () => {}, connectionSession: () => Promise<string | undefined> = async () => undefined): Promise<Response> {
  if (request.method === "DELETE") return new Response(null, { status: 200 });
  if (request.method !== "POST") return new Response(null, { status: 405, headers: { allow: "POST, DELETE" } });
  let message: ObjectValue;
  try {
    const text = await request.text();
    if (Buffer.byteLength(text) > INPUT_LIMITS.markdown) throw new Error("MCP request exceeds its byte limit.");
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
  let text: string, isError = false;
  try { text = await callTool(message.params?.name, message.params?.arguments ?? {}, () => mcpCaller(request, message.params?._meta, connectionSession), dispatch); }
  catch (cause) {
    isError = true;
    text = JSON.stringify(failure(cause));
  }
  // One representation: clients that print both structuredContent and text would show every result twice.
  return reply({ content: [{ type: "text", text }], ...(isError ? { isError: true } : {}) });
}
