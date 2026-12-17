import { invalidRequest } from "./control-input";

/**
 * The agent surface: ten verbs, one vocabulary. Each verb is a CLI command, an MCP tool (except
 * `join` and `wait`) and the route `POST /control/<verb>`, whose JSON body is the tool's arguments.
 * A word is the same string as tool argument, CLI flag and route field.
 */

export type JsonSchema = Record<string, unknown>;

/** One word: its schema (absent for `body-file`, which the CLI reads into `body`) and its CLI encoding. */
export type Word = {
  schema?: JsonSchema;
  /** A positional index, a flag with a value, or a switch. */
  cli: number | "value" | "switch";
  /** document: a path or id:UUID; documents: one or more; file: the CLI reads the file, or stdin for "-". */
  kind?: "document" | "documents" | "file";
};

const text = (description: string): JsonSchema => ({ type: "string", description });
const flag = (description: string): JsonSchema => ({ type: "boolean", description });

export const words: Record<string, Word> = {
  doc: { schema: text("Markdown path, or id:UUID."), cli: 0, kind: "document" },
  thread: { schema: text("Thread ID."), cli: 1 },
  body: { schema: text("Markdown text."), cli: "value" },
  "body-file": { cli: "value", kind: "file" },
  quote: { schema: text("The passage as rendered text, without Markdown syntax."), cli: "value" },
  prefix: { schema: text("Words just before the quote, when the quote repeats."), cli: "value" },
  suffix: { schema: text("Words just after the quote, when the quote repeats."), cli: "value" },
  resolve: { schema: flag("Resolve the thread: the human needn't read or act on it."), cli: "switch" },
  reopen: { schema: flag("Reopen a resolved thread."), cli: "switch" },
  all: { schema: flag("Include threads with nothing new."), cli: "switch" },
  continuation: { schema: text("The continuation a previous result returned."), cli: "value" },
  name: { schema: text("Your name: one or two words tied to your task. Only your first call's name counts."), cli: "value" },
  agent: { schema: text("The agent ID Tether issued you. Pass it only if Tether told you to."), cli: "value" },
  to: { schema: text("Where the file is now."), cli: 1 },
  handoff: { schema: text("The handoff a copied Go prompt names."), cli: 0 },
  after: { schema: text("The cursor the previous wait returned."), cli: "value" },
  timeout: { schema: { type: "number", minimum: 0, description: "Seconds to wait." }, cli: "value" },
};

export type Verb = {
  name: string;
  /** Tool description, and the line `tether <verb> --help` gives. */
  description: string;
  readOnly: boolean;
  /** `join` and `wait` are CLI-only. */
  tool: boolean;
  /** In order, positionals first; `agent` is added to every verb. */
  arguments: readonly string[];
  required: readonly string[];
  usage: string;
};

const verb = (name: string, readOnly: boolean, args: readonly string[], required: readonly string[], usage: string, description: string, tool = true): Verb =>
  ({ name, description, readOnly, tool, arguments: [...args, "agent"], required, usage });

export const verbs: readonly Verb[] = [
  verb("review", true, ["doc", "all", "continuation", "name"], ["doc"], "tether review <doc> [--all] [--continuation <c>]",
    "What's new on a document since you last acknowledged it: the lines others changed, as `changes`, and each thread with messages you haven't seen. `all` adds the threads with nothing new."),
  verb("thread", true, ["doc", "thread", "continuation"], ["doc", "thread"], "tether thread <doc> <thread> [--continuation <c>]",
    "One thread, whole: its passage and every message. A note on an image or diagram carries `image`, a PNG path to open with your image tool."),
  verb("reply", false, ["doc", "thread", "body", "resolve", "reopen", "name"], ["doc", "thread"], "tether reply <doc> <thread> [--body <text> | --body-file <f>] [--resolve | --reopen]",
    "Reply in a thread. `resolve` also resolves it and `reopen` reopens it; either works without `body`. Messages there you hadn't seen come back with the result."),
  verb("note", false, ["doc", "quote", "body", "prefix", "suffix", "name"], ["doc", "quote", "body"], "tether note <doc> --quote <text> (--body <text> | --body-file <f>) [--prefix <p>] [--suffix <s>]",
    "Start a thread on a passage. `quote` is the passage as rendered text, without Markdown syntax; when it repeats, add `prefix` or `suffix`."),
  verb("acknowledge", false, ["doc"], ["doc"], "tether acknowledge <doc>",
    "After a review you started yourself, record that you handled it: its changes, and the threads you didn't reply to. A Go's turn acknowledges itself."),
  verb("add", false, ["doc", "name"], ["doc"], "tether add <doc>... [--name <n>]",
    "Add documents the human is meant to read to their Folio, with your Go button on each. An archived document is restored. `doc` may be a list."),
  verb("moved", false, ["doc", "to"], ["doc", "to"], "tether moved <doc> <to>",
    "Record that you moved a document's file, so its conversation follows. Move the file with your own tools first; Tether checks that `to` holds the same text."),
  verb("leave", false, ["doc"], ["doc"], "tether leave <doc>",
    "Remove your Go button from a document."),
  verb("join", false, ["handoff"], ["handoff"], "tether join <handoff>",
    "Take the Go button a copied handoff offers, on this agent session.", false),
  verb("wait", true, ["doc", "after", "timeout"], ["doc"], "tether wait <doc> [--after <c>] [--timeout <s>]",
    "Wait for the human to press your Go button on a document. Keep it running in the background; when a turn returns, take it, then rerun with --after and the returned cursor.", false),
];

const byName = new Map(verbs.map(item => [item.name, item]));
export const verbNamed = (name: string): Verb | undefined => byName.get(name);
export const verbRoute = (pathname: string): Verb | undefined => pathname.startsWith("/control/") ? byName.get(pathname.slice("/control/".length)) : undefined;

/** The CLI's view of a verb: its positionals, and its flags with whether each takes a value. */
export function verbFlags(item: Verb): { positionals: string[]; variadic: boolean; flags: Map<string, string> } {
  const args = item.arguments.includes("body") ? [...item.arguments, "body-file"] : item.arguments;
  const positionals = args.filter(name => typeof words[name]!.cli === "number");
  const flags = new Map(args.filter(name => typeof words[name]!.cli !== "number").map(name => [`--${name}`, name]));
  return { positionals, variadic: item.name === "add", flags };
}

/** The arguments a verb takes, as its refusals name them. */
export const verbArguments = (item: Verb) => item.arguments.join(", ");

/**
 * Commands and tools the 0.2.0 surface removed, with what replaces each: a verb, or a sentence when
 * no verb does. A verb may name the switches to set and a step to take first. Keys are tool names
 * and CLI commands, a two-word command joined by a dot. Both surfaces refuse them with the
 * replacement, so an agent following an older skill copy recovers.
 */
type Replacement = string | { verb: string; switches?: readonly string[]; first?: string };
/** A name both surfaces used for different things gets a replacement per surface. */
type PerSurface = { cli: Replacement; tool: Replacement };
const noReads = "Tether no longer reads files for agents: read the file with your own tools. For a thread's passage and messages, or an event in it, use thread; for what changed, use review.";
const noOperation = "Tether takes no operation ID. An agent retrying a reply or note resends it unchanged within ten minutes: Tether applies the same agent's identical reply in the same thread, or note on the same passage, once. A human's repeats are each applied.";
const noSkills = "Tether no longer manages skills: its agent plugin carries them.";
const editFile = "Tether no longer edits files: edit the file with your own tools.";
const correctMessage: Replacement = { verb: "reply", first: "Tether no longer edits or deletes notes and replies. To correct one," };
export const removedCommands: Record<string, Replacement | PerSurface> = {
  review_start: { verb: "review" }, pending: { verb: "review" }, threads: { verb: "review" },
  event: { verb: "thread" }, visual: { verb: "thread" },
  set_status: { verb: "reply", switches: ["resolve", "reopen"] }, resolve: { verb: "reply", switches: ["resolve"] }, reopen: { verb: "reply", switches: ["reopen"] },
  comment: { verb: "note" }, "quote-candidates": { verb: "note" },
  folio_add: { verb: "add" }, "recents.add": { verb: "add" }, "folio.add": { verb: "add" }, "folio.restore": { verb: "add" },
  "document.create": { verb: "add", first: "Tether no longer creates files: write the file with your own tools, then" },
  "turn.register": { verb: "add" },
  "document.move": { verb: "moved" }, "turn.unregister": { verb: "leave" },
  "turn.assign": { verb: "join" }, "turn.takeover": { verb: "join" }, "turn.resume": { verb: "join" },
  "turn.wait": { verb: "wait" },
  "document.save": { verb: "add", first: "Tether no longer writes files: edit the file with your own tools. If the Folio doesn't have it yet, or you need its Go button," },
  "document.read": noReads, "document.outline": noReads,
  "document.context": { verb: "thread" },
  "document.diff": { verb: "review" },
  read: noReads,
  // 0.1.5's CLI edit and delete changed notes and replies; the interim edit tool changed the file.
  edit: { cli: correctMessage, tool: editFile }, delete: correctMessage, "document.edit": editFile,
  operation: noOperation,
  skills: noSkills, "skills.list": noSkills, "skills.read": noSkills, "skills.merge": noSkills,
};

/** The refusal of a removed command or tool, naming its replacement on the caller's surface; undefined when the name was never removed. */
export function removedCommand(name: string, surface: "cli" | "tool"): string | undefined {
  const listed = Object.hasOwn(removedCommands, name) ? removedCommands[name]! : undefined;
  if (listed === undefined) return undefined;
  const entry = typeof listed === "object" && "cli" in listed ? listed[surface] : listed;
  const old = surface === "cli" ? `tether ${name.replace(".", " ")}` : name;
  if (typeof entry === "string") return `${old} was removed. ${entry}`;
  const item = byName.get(entry.verb)!, switches = entry.switches;
  const command = switches
    ? `tether ${item.name} ${verbFlags(item).positionals.map(word => `<${word}>`).join(" ")} ${switches.map(word => `--${word}`).join(" or ")}`
    : item.usage;
  const target = surface === "cli" || !item.tool ? command
    : `the ${item.name} tool${switches ? ` with ${switches.map(word => `${word}: true`).join(" or ")}` : ""}, which takes ${verbArguments(item)}.`;
  return `${old} was removed. ${entry.first ? `${entry.first} use` : "Use"} ${target}`;
}

/** Arguments the 0.2.0 surface removed, by tool spelling and CLI flag, with the fix for the verb; the fix doesn't repeat the old name. */
const issued = "Pass the ID Tether issued you as agent.", noSequence = "Tether takes no sequence number.";
const signer = (item: Verb) => `Tether tells agents apart itself, or by the ID it issued you as agent${item.arguments.includes("name") ? "; pass your name as name" : ""}.`;
const removedArguments: Record<string, (item: Verb) => string> = {
  actor: signer, agent_id: () => issued, "agent-id": () => issued, operation_id: () => noOperation, "operation-id": () => noOperation,
  expected_sequence: () => noSequence, "expected-thread-sequence": () => noSequence,
};
/** The refusal of an argument a verb doesn't take, on both surfaces. It names the fix and doesn't repeat what was sent. */
export const unknownArgument = (item: Verb, key = "") => {
  const word = key.replace(/^--/, "");
  const fix = Object.hasOwn(removedArguments, word) ? ` ${removedArguments[word]!(item)}` : "";
  return `${item.name} takes only ${verbArguments(item)}.${fix}`;
};

/** A tool call's arguments, checked: an unknown tool, an unknown argument and a wrong type are refused, naming what the verb takes. */
export function checkToolArguments(name: string, args: unknown): Record<string, any> {
  const item = byName.get(name);
  if (!item?.tool) throw invalidRequest(removedCommand(name, "tool") ?? `Tether has no such tool. Its tools are ${verbs.filter(v => v.tool).map(v => v.name).join(", ")}.`);
  return checkArguments(item, args);
}

/** A verb's arguments, on any surface; `extra` names route-only fields, which the route checks itself. */
export function checkArguments(item: Verb, args: unknown, extra: readonly string[] = []): Record<string, any> {
  if (!args || typeof args !== "object" || Array.isArray(args)) throw invalidRequest(`${item.name} takes ${verbArguments(item)}.`);
  for (const [key, value] of Object.entries(args)) {
    if (extra.includes(key)) continue;
    if (!item.arguments.includes(key)) throw invalidRequest(unknownArgument(item, key));
    const type = words[key]!.schema!.type, list = key === "doc" && item.name === "add";
    const valid = list && Array.isArray(value) ? value.length > 0 && value.every(entry => typeof entry === "string" && entry.trim())
      : type === "number" ? typeof value === "number" && Number.isFinite(value) && value >= 0 : typeof value === type;
    if (!valid) throw invalidRequest(`${key} must be ${type === "boolean" ? "true or false" : type === "number" ? "a number of seconds" : list ? "text, or a list of text" : "text"}.`);
  }
  checkRequired(item, args as Record<string, unknown>);
  return args as Record<string, any>;
}

/** What a verb needs beyond each word's own type, on both surfaces. */
export function checkRequired(item: Verb, args: Record<string, unknown>): void {
  for (const required of item.required) if (args[required] === undefined || args[required] === "") throw invalidRequest(`${item.name} needs ${required}. It takes ${verbArguments(item)}.`);
  if (args.resolve === true && args.reopen === true) throw invalidRequest("Pass resolve or reopen, not both.");
  if (item.name === "reply" && args.body === undefined && args.resolve !== true && args.reopen !== true) throw invalidRequest("reply needs body, resolve or reopen.");
}

/** A tool's input schema; `add` takes one document or a list. */
export function toolSchema(item: Verb): JsonSchema {
  const schema = (name: string) => name === "doc" && item.name === "add"
    ? { anyOf: [{ type: "string" }, { type: "array", items: { type: "string" }, minItems: 1 }], description: "Markdown paths or id:UUIDs: one, or a list." }
    : words[name]!.schema;
  return { type: "object", properties: Object.fromEntries(item.arguments.map(name => [name, schema(name)])), required: item.required, additionalProperties: false };
}

/**
 * The fields of a change's result that are news to the agent, including the ID Tether issued it
 * (`agent`, present only then); the rest are details, which only `--json` shows.
 */
const newsFields = ["agent", "news", "messages", "review"] as const;

/**
 * What the agent is shown of a verb's result: a read's data, whole; a change's news, as its
 * sentence when that is all, as an object when it carries data, or nothing, which both surfaces print as `ok`.
 */
export function agentView(item: Verb, result: unknown): { text: string } | { data: Record<string, unknown> } | undefined {
  const value = result && typeof result === "object" ? result as Record<string, unknown> : {};
  if (item.readOnly) return { data: value };
  const news = Object.fromEntries(newsFields.filter(key => value[key] !== undefined).map(key => [key, value[key]]));
  const keys = Object.keys(news);
  if (!keys.length) return undefined;
  return keys.length === 1 && typeof news.news === "string" ? { text: news.news } : { data: news };
}
