import { invalidRequest } from "./control-input";
import { diagnosticValue } from "./diagnostics";

/**
 * The agent-facing contract. Each operation is defined once here; the CLI, the
 * `/control/*` HTTP routes and the MCP tools are encodings of it. Commands outside
 * this table (setup, terminal hosts, Folio management, shared profiles, relocation)
 * keep their own code.
 */

export type JsonSchema = Record<string, unknown>;
type Result = Record<string, unknown>;

/**
 * One argument in its three encodings: the MCP argument (its key in `operationArguments`,
 * described by `schema`), the HTTP route body `field`, and the CLI positional index or flag.
 * An argument without `schema` is CLI-only; one without `field` only selects a command.
 */
export type OperationArgument = {
  schema?: JsonSchema;
  field?: string;
  cli?: number | `--${string}`;
  /**
   * document: path or id:UUID. identity: the caller's agent signature, which the route verifies or issues.
   * caller: the calling agent conversation and its terminal host, for a Go registration.
   * file: the CLI reads the named file, or stdin for "-".
   */
  kind?: "document" | "identity" | "caller" | "file" | "paths" | "integer";
};

/** One CLI command and the HTTP route it posts to. */
export type OperationCommand = {
  name: string;
  usage: string;
  httpRoute: string;
  arguments: readonly string[];
  required: readonly string[];
  /** MCP argument values that select this command within its operation. */
  select?: Record<string, string>;
  /** Auxiliary CLI/HTTP commands are not direct MCP calls. */
  mcp?: false;
  readOnly?: boolean;
  result: (value: Result) => boolean;
  /** The CLI's rendering of the result, where it differs from the route's. */
  present?: (result: Result, extra: Result) => Result;
};

export type Operation = {
  name: string;
  description: string;
  readOnly: boolean;
  /** MCP arguments, in order. */
  arguments: readonly string[];
  required: readonly string[];
  commands: readonly OperationCommand[];
};

const string = (description: string): JsonSchema => ({ type: "string", description });
const integer = (description: string, minimum = 1): JsonSchema => ({ type: "integer", minimum, description });

export const operationArguments: Record<string, OperationArgument> = {
  doc: { schema: string("Markdown path, or id:UUID for a registered document."), cli: 0, kind: "document" },
  actor: { schema: string("Your role name on this document."), field: "actor", cli: "--actor" },
  agent_id: { schema: string("The agent ID Tether issued you, when your harness does not identify you."), field: "agentId", cli: "--agent-id", kind: "identity" },
  id: { schema: string("Thread ID."), field: "threadId", cli: 1 },
  before: { schema: integer("Return messages before this thread sequence."), field: "beforeSequence", cli: "--before-sequence", kind: "integer" },
  text: { schema: string("Markdown text."), field: "body", cli: "--body-file", kind: "file" },
  resolve: { schema: { type: "boolean", description: "Resolve the thread after replying." } },
  status: { schema: { type: "string", enum: ["open", "resolved"], description: "New thread status." } },
  expected_sequence: { schema: integer("Fail if the thread has moved past this sequence."), field: "expectedThreadSequence", cli: "--expected-thread-sequence", kind: "integer" },
  operation_id: { schema: string("Reuse to retry a mutation safely; generated when absent."), field: "operationId", cli: "--operation-id" },
  quote: { schema: string("Exact passage text to anchor the comment to."), field: "quote", cli: "--quote" },
  prefix: { schema: string("Text just before the quote, to choose among repeats."), field: "prefix", cli: "--prefix" },
  suffix: { schema: string("Text just after the quote, to choose among repeats."), field: "suffix", cli: "--suffix" },
  expected_revision: { schema: string("Fail if the body has changed from this revision."), field: "expectedBodyRevision", cli: "--expected-body-revision" },
  mode: { schema: { type: "string", enum: ["body", "outline", "context", "diff", "event"], description: "What to read." } },
  thread: { schema: string("Thread ID, for context."), field: "threadId", cli: 1 },
  from: { schema: string("Body revision to diff from."), field: "fromRevision", cli: "--from-revision" },
  event: { schema: string("Event ID, for event."), field: "eventId", cli: 1 },
  offset: { schema: integer("Start offset, for a body page, outline or a cut event.", 0), field: "offset", cli: "--offset", kind: "integer" },
  old: { schema: string("Exact text to replace; must occur once."), field: "old", cli: "--old" },
  new: { schema: string("Replacement text."), field: "new", cli: "--new" },
  cursor: { schema: string("The cursor review_start returned."), field: "cursor", cli: "--cursor" },
  caller: { kind: "caller" },
  paths: { schema: { type: "array", items: { type: "string" }, minItems: 1, description: "Markdown paths to add to Folio." }, field: "paths", cli: 0, kind: "paths" },
  // CLI-only: fragment paging and consumer selection.
  consumer: { field: "consumer", cli: "--consumer" },
  limit: { field: "limit", cli: "--limit", kind: "integer" },
  max_bytes: { field: "maxBytes", cli: "--max-bytes", kind: "integer" },
  continuation: { schema: string("Continue the previous page."), field: "continuation", cli: "--continuation" },
  candidate_id: { field: "candidateId", cli: "--candidate-id" },
};

const isString = (value: unknown) => typeof value === "string";
const isObject = (value: unknown): value is Result => value !== null && typeof value === "object" && !Array.isArray(value);

export function isMutationReceipt(value: Result): boolean {
  const mutation = value.mutation;
  return isObject(mutation) && isString(mutation.operationId) && typeof mutation.appliedSequence === "number" && (mutation.appliedEventId === null || isString(mutation.appliedEventId)) && typeof mutation.replayed === "boolean";
}

const review = ["doc", "id", "actor", "agent_id"] as const;
const mutation = (name: string, usage: string, args: readonly string[], required: readonly string[], select?: Record<string, string>): OperationCommand =>
  ({ name, usage, httpRoute: `/control/review/${name}`, arguments: args, required, select, result: isMutationReceipt });

export const operations: readonly Operation[] = [
  {
    name: "review_start",
    description: "Start reviewing a document: its pending comments and the first threads.",
    readOnly: true,
    arguments: ["doc", "actor", "agent_id", "continuation"],
    required: ["doc", "actor"],
    commands: [{
      name: "pending", httpRoute: "/control/review/pending",
      usage: "mdreview pending <file> --actor <name> [--agent-id <id>] [--consumer <consumer>] [--limit <count>] [--max-bytes <bytes>] [--continuation <token>]",
      arguments: ["doc", "actor", "agent_id", "consumer", "limit", "max_bytes", "continuation"], required: ["doc", "actor"],
      result: value => Array.isArray(value.events) && isString(value.cursor) && typeof value.throughSequence === "number" && isString(value.bodyRevision) && (value.acknowledgedBodyRevision === null || isString(value.acknowledgedBodyRevision)) && ["never_reviewed", "current", "changed"].includes(value.reviewState as string),
    }],
  },
  {
    name: "thread",
    description: "Read one thread: status, selection and messages.",
    readOnly: true,
    arguments: ["doc", "id", "before", "continuation"],
    required: ["doc", "id"],
    commands: [{
      name: "thread", httpRoute: "/control/review/thread",
      usage: "mdreview thread <file> <thread-id> [--before-sequence <seq>] [--limit <count>] [--max-bytes <bytes>] [--continuation <token>]",
      arguments: ["doc", "id", "before", "limit", "max_bytes", "continuation"], required: ["doc", "id"],
      result: value => isString(value.bodyRevision) && isObject(value.thread) && isString(value.thread.id) && typeof value.thread.sequence === "number" && Array.isArray(value.messages),
    }],
  },
  {
    name: "reply",
    description: "Reply in a thread, optionally resolving it.",
    readOnly: false,
    arguments: ["doc", "actor", "agent_id", "id", "text", "resolve", "expected_sequence", "operation_id"],
    required: ["doc", "actor", "id", "text"],
    commands: [mutation("reply", "mdreview reply <file> <thread-id> --actor <name> [--agent-id <id>] --body-file <file|-> --operation-id <id> [--expected-thread-sequence <seq>]",
      [...review, "text", "operation_id", "expected_sequence"], ["doc", "id", "actor", "text", "operation_id"])],
  },
  {
    name: "set_status",
    description: "Resolve or reopen a thread.",
    readOnly: false,
    arguments: ["doc", "actor", "agent_id", "id", "status", "expected_sequence", "operation_id"],
    required: ["doc", "actor", "id", "status"],
    commands: (["resolved", "open"] as const).map(status => {
      const name = status === "resolved" ? "resolve" : "reopen";
      return mutation(name, `mdreview ${name} <file> <thread-id> --actor <name> [--agent-id <id>] --operation-id <id> [--expected-thread-sequence <seq>]`,
        [...review, "operation_id", "expected_sequence"], ["doc", "id", "actor", "operation_id"], { status });
    }),
  },
  {
    name: "comment",
    description: "Start a thread on an exact passage of the document.",
    readOnly: false,
    arguments: ["doc", "actor", "agent_id", "quote", "text", "prefix", "suffix", "expected_revision", "operation_id"],
    required: ["doc", "actor", "quote", "text"],
    commands: [
      {
        name: "comment", httpRoute: "/control/review/comment",
        usage: "mdreview comment <file> --actor <name> [--agent-id <id>] --quote <exact text> [--prefix <text>] [--suffix <text>] --body-file <file|-> --operation-id <id> [--candidate-id <id> --expected-body-revision <revision>]",
        arguments: ["doc", "actor", "agent_id", "quote", "text", "prefix", "suffix", "operation_id", "candidate_id", "expected_revision"], required: ["doc", "actor", "quote", "text", "operation_id"],
        result: isMutationReceipt,
      },
      {
        name: "quote-candidates", mcp: false, httpRoute: "/control/review/quote-candidates", readOnly: true,
        usage: "mdreview quote-candidates <file> --quote <text> [--limit <count>] [--max-bytes <bytes>]",
        arguments: ["doc", "quote", "limit", "max_bytes"], required: ["doc", "quote"],
        result: value => isString(value.bodyRevision) && typeof value.omitted === "boolean" && Array.isArray(value.candidates) && value.candidates.every(item => isObject(item) && isString(item.candidateId) && isString(item.before) && isString(item.after)),
      },
    ],
  },
  {
    name: "read",
    description: "Read the document: whole body, outline, a thread's context, a diff, or one event.",
    readOnly: true,
    arguments: ["doc", "mode", "thread", "from", "event", "offset"],
    required: ["doc", "mode"],
    commands: [
      {
        name: "document.read", httpRoute: "/control/document/read", select: { mode: "body" },
        usage: "mdreview document read <file>", arguments: ["doc", "offset"], required: ["doc"],
        result: value => isString(value.path) && isString(value.body) && isString(value.bodyRevision),
      },
      {
        name: "document.outline", httpRoute: "/control/document/outline", select: { mode: "outline" },
        usage: "mdreview document outline <file> [--offset <count>] [--max-bytes <bytes>]", arguments: ["doc", "offset", "max_bytes"], required: ["doc"],
        result: value => isString(value.bodyRevision) && Array.isArray(value.headings),
      },
      {
        name: "document.context", httpRoute: "/control/document/context", select: { mode: "context" },
        usage: "mdreview document context <file> <thread-id> [--max-bytes <bytes>]", arguments: ["doc", "thread", "max_bytes"], required: ["doc", "thread"],
        result: value => isString(value.bodyRevision) && isString(value.anchorStatus) && isString(value.text),
      },
      {
        name: "document.diff", httpRoute: "/control/document/diff", select: { mode: "diff" },
        usage: "mdreview document diff <file> --from-revision <revision> [--max-bytes <bytes>]", arguments: ["doc", "from", "max_bytes"], required: ["doc", "from"],
        result: value => isString(value.bodyRevision) && isString(value.status),
      },
      {
        name: "event", httpRoute: "/control/review/event", select: { mode: "event" },
        usage: "mdreview event <file> <event-id> [--offset <count>] [--max-bytes <bytes>]", arguments: ["doc", "event", "offset", "max_bytes"], required: ["doc", "event"],
        result: value => isObject(value.event) || typeof value.seq === "number" && isObject(value.fragment),
      },
    ],
  },
  {
    name: "edit",
    description: "Replace one unique occurrence of text in the document body.",
    readOnly: false,
    arguments: ["doc", "old", "new", "expected_revision"],
    required: ["doc", "old", "new"],
    commands: [{
      name: "document.edit", httpRoute: "/control/document/edit",
      usage: "mdreview document edit <file> --old <text> --new <text> [--expected-body-revision <revision>]",
      arguments: ["doc", "old", "new", "expected_revision"], required: ["doc", "old", "new"],
      result: value => isString(value.path) && isString(value.bodyRevision),
    }],
  },
  {
    name: "acknowledge",
    description: "Record that you have handled the pending comments up to a cursor.",
    readOnly: false,
    arguments: ["doc", "actor", "agent_id", "cursor"],
    required: ["doc", "actor", "cursor"],
    commands: [mutation("acknowledge", "mdreview acknowledge <file> --actor <name> [--agent-id <id>] --cursor <cursor> --operation-id <id> [--consumer <consumer>]",
      ["doc", "actor", "agent_id", "cursor", "operation_id", "consumer"], ["doc", "actor", "cursor", "operation_id"])],
  },
  {
    name: "folio_add",
    description: "Add Markdown files to Folio so the human can open them.",
    readOnly: false,
    arguments: ["paths"],
    required: ["paths"],
    commands: [{
      name: "recents.add", httpRoute: "/control/folio/add",
      usage: "mdreview recents add <file>", arguments: ["paths", "caller"], required: ["paths"],
      result: value => Array.isArray(value.added),
      // One path added, so the CLI reports its Go result directly rather than as a list.
      present: ({ go: list, ...result }, extra) => {
        const [go] = Array.isArray(list) ? list : [];
        if (isObject(go)) delete go.path;
        return folioEntryResult({ ...result, ...extra, ...(go ? { go } : {}) });
      },
    }],
  },
];

/** A Folio entry result without terminal-host sync internals; a failed sync becomes a warning. */
export function folioEntryResult(payload: Result): Result {
  const { entries, hostSynchronized, hostSyncStatus, hostSequence, hostIssue, ...result } = payload;
  if (Array.isArray(result.added)) result.added = (result.added as Array<{ path: string }>).map(({ path }) => ({ path }));
  if (hostSyncStatus === "failed") result.warnings = [{
    code: "host_sync_failed",
    message: "The document operation completed, but recent-document shortcuts could not be updated.",
    details: diagnosticValue(hostIssue),
  }];
  return result;
}

const commandEntries = operations.flatMap(operation => operation.commands.map(command => [command, operation] as const));
const byCommand = new Map(commandEntries.map(([command, operation]) => [command.name, { command, operation }]));
const byRoute = new Map(commandEntries.map(([command, operation]) => [command.httpRoute, { command, operation }]));

export function operationCommand(name: string): OperationCommand | undefined {
  return byCommand.get(name)?.command;
}

export function operationRoute(httpRoute: string): { command: OperationCommand; operation: Operation } | undefined {
  return byRoute.get(httpRoute);
}

export function commandReadsOnly(command: OperationCommand): boolean {
  return command.readOnly ?? byCommand.get(command.name)!.operation.readOnly;
}

/** Whether the command's HTTP route verifies or issues the caller's agent identity. */
export function commandSigned(command: OperationCommand): boolean {
  return command.arguments.some(name => operationArguments[name]!.kind === "identity");
}

/** The CLI parser's view of a command: positional counts, flags and required flags. */
export function cliSpec(command: OperationCommand) {
  const encoded = command.arguments.map(name => ({ name, cli: operationArguments[name]!.cli }));
  const positionals = encoded.filter(argument => typeof argument.cli === "number").length;
  const flags = encoded.filter((argument): argument is { name: string; cli: `--${string}` } => typeof argument.cli === "string");
  return {
    name: command.name, usage: command.usage, min: positionals, max: positionals,
    flags: Object.fromEntries(flags.map(({ cli }) => [cli, { value: true as const }])),
    required: flags.filter(({ name }) => command.required.includes(name)).map(({ cli }) => cli),
  };
}

/** Rejects an HTTP route body that lacks a field the command requires, or gives it the wrong type. */
export function checkOperationInput(command: OperationCommand, body: Record<string, unknown>): void {
  for (const name of command.required) {
    const { field, schema } = operationArguments[name]!;
    if (!field) continue;
    const value = body[field];
    const valid = schema?.type === "array" ? Array.isArray(value) && value.length > 0
      : schema?.type === "integer" ? Number.isSafeInteger(value)
      : typeof value === "string" && (name === "new" || (name === "old" ? value.length > 0 : value.trim() !== ""));
    if (!valid) throw invalidRequest(`${command.name} requires ${field}.`);
  }
}

export function checkOperationArguments(name: string, args: unknown): Record<string, any> {
  const operation = operations.find(item => item.name === name);
  if (!operation) throw invalidRequest("Unknown tool.");
  if (!isObject(args)) throw invalidRequest("Tool arguments must be an object.");
  for (const required of operation.required) if (!(required in args)) throw invalidRequest(`${name} requires ${required}.`);
  for (const [key, value] of Object.entries(args)) {
    if (!operation.arguments.includes(key)) throw invalidRequest(`Unknown argument: ${key}.`);
    const schema = operationArguments[key]!.schema!;
    const valid = schema.type === "integer" ? Number.isSafeInteger(value) && Number(value) >= Number(schema.minimum)
      : schema.type === "array" ? Array.isArray(value) && value.length > 0 && value.every(item => typeof item === "string" && item.trim())
      : typeof value === schema.type;
    if (!valid || Array.isArray(schema.enum) && !schema.enum.includes(value)) throw invalidRequest(`Invalid ${key}.`);
  }
  return args;
}

export function mcpCommand(operation: Operation, args: Record<string, unknown>): OperationCommand {
  const command = operation.commands.find(item => item.mcp !== false && (!item.select || Object.entries(item.select).every(([key, value]) => args[key] === value)));
  if (!command) throw invalidRequest("No command matches the operation arguments.");
  return command;
}
