export const usageText = `Usage: ${tetherCommand("<command> [arguments] [flags]")}\nRun \`${tetherCommand("<command> --help")}\` for command-specific help. Agent commands also take --agent <id>, when Tether issued you one, and --json for the whole result.`;

export class CliUsageError extends Error {
  constructor(message = usageText) {
    super(message);
    this.name = "CliUsageError";
  }
}

export function usage(message?: string): never {
  throw new CliUsageError(message ? `${message} ${usageText}` : usageText);
}

import { tetherCommand } from "../server/command";
import { removedCommand, unknownArgument, verbFlags, verbs, words, type Verb } from "../shared/operations";

type FlagSpec = { value?: true };
type CommandSpec = {
  name: string;
  usage: string;
  min: number;
  max: number;
  flags?: Record<string, FlagSpec>;
  required?: string[];
};

export type ParsedCommand = {
  spec: CommandSpec;
  positionals: string[];
  flags: Map<string, string | true>;
  help: boolean;
};

const focusFlags = { "--focus": {}, "--no-focus": {}, "--host": { value: true } } as const;
/** An agent verb as a command: its positionals and flags come from its words, and every verb takes --json. */
function verbSpec(verb: Verb): CommandSpec {
  const { positionals, variadic, flags } = verbFlags(verb);
  return { name: verb.name, usage: verb.usage, min: positionals.length, max: variadic ? Infinity : positionals.length,
    flags: { ...Object.fromEntries([...flags].map(([flag, word]) => [flag, words[word]!.cli === "switch" ? {} : { value: true as const }])), "--json": {} } };
}
export const commandSpecs: Record<string, CommandSpec> = {
  resume: { name: "resume", usage: "tether resume [--inspect]", min: 0, max: 0, flags: { "--inspect": {} } },
  "cmux.setup": { name: "cmux.setup", usage: "tether cmux setup [--no-shell]", min: 0, max: 0, flags: { "--no-shell": {} } },
  "cmux.attach": { name: "cmux.attach", usage: "tether cmux attach [--automatic]", min: 0, max: 0, flags: { "--automatic": {} } },
  "startup.status": { name: "startup.status", usage: "tether startup status", min: 0, max: 0 },
  "startup.enable": { name: "startup.enable", usage: "tether startup enable", min: 0, max: 0 },
  "startup.disable": { name: "startup.disable", usage: "tether startup disable", min: 0, max: 0 },
  setup: { name: "setup", usage: "tether setup [--host auto|browser|cmux|paseo]", min: 0, max: 0, flags: { "--host": { value: true } } },
  doctor: { name: "doctor", usage: "tether doctor", min: 0, max: 0 },
  backup: { name: "backup", usage: "tether backup --output <new-directory>", min: 0, max: 0, flags: { "--output": { value: true } }, required: ["--output"] },
  restore: { name: "restore", usage: "tether restore --source <backup-directory> --directory <new-directory>", min: 0, max: 0, flags: { "--source": { value: true }, "--directory": { value: true } }, required: ["--source", "--directory"] },
  update: { name: "update", usage: "tether update [--check] [--version <vX.Y.Z>]", min: 0, max: 0, flags: { "--version": { value: true }, "--check": {} } },
  uninstall: { name: "uninstall", usage: "tether uninstall --confirm", min: 0, max: 0, flags: { "--confirm": {} }, required: ["--confirm"] },
  open: { name: "open", usage: "tether open <file> [--host auto|browser|cmux|paseo] [--focus|--no-focus] [--resume <view-id>] [--open-threads] [--restore]", min: 1, max: 1, flags: { ...focusFlags, "--resume": { value: true }, "--open-threads": {}, "--restore": {} } },
  recent: { name: "recent", usage: "tether recent <1|2|3> [--focus|--no-focus]", min: 1, max: 1, flags: focusFlags },
  recents: { name: "recents", usage: "tether recents [--url] [--host auto|browser|cmux|paseo] [--focus|--no-focus]", min: 0, max: 0, flags: { ...focusFlags, "--url": {} } },
  "daemon.status": { name: "daemon.status", usage: "tether daemon status", min: 0, max: 0 },
  "daemon.stop": { name: "daemon.stop", usage: "tether daemon stop", min: 0, max: 0 },
  "daemon.start": { name: "daemon.start", usage: "tether daemon start", min: 0, max: 0 },
  "daemon.restart": { name: "daemon.restart", usage: "tether daemon restart", min: 0, max: 0 },
  "cmux.status": { name: "cmux.status", usage: "tether cmux status", min: 0, max: 0 },
  "paseo.chat": { name: "paseo.chat", usage: "tether paseo chat <json-file|->", min: 1, max: 1 },
  "paseo.theme": { name: "paseo.theme", usage: "tether paseo theme <client-id> <theme-id|unknown>", min: 2, max: 2 },
  "paseo.status": { name: "paseo.status", usage: "tether paseo status", min: 0, max: 0 },
  "paseo.agent-chat": { name: "paseo.agent-chat", usage: "tether paseo agent-chat <document-id> <role-id> --host-id <id>", min: 2, max: 2, flags: { "--host-id": { value: true } }, required: ["--host-id"] },
  "paseo.wait": { name: "paseo.wait", usage: "tether paseo wait [--after <cursor>] [--folio <version>] [--timeout <seconds>] [--agent-chat-host <id>]", min: 0, max: 0, flags: { "--agent-chat-host": { value: true }, "--after": { value: true }, "--folio": { value: true }, "--timeout": { value: true } } },
  "paseo.turn-connection": { name: "paseo.turn-connection", usage: "tether paseo turn-connection [--start]", min: 0, max: 0, flags: { "--start": {} } },
  "turn.status": { name: "turn.status", usage: "tether turn status <file>", min: 1, max: 1 },
  "turn.send": { name: "turn.send", usage: "tether turn send <file> --agent <id>", min: 1, max: 1, flags: { "--agent": { value: true } }, required: ["--agent"] },
  "turn.cancel": { name: "turn.cancel", usage: "tether turn cancel <file> --agent <id> --signal-id <id>", min: 1, max: 1, flags: { "--agent": { value: true }, "--signal-id": { value: true } }, required: ["--agent", "--signal-id"] },
  "paseo.ack": { name: "paseo.ack", usage: "tether paseo ack <intent-id>...", min: 1, max: Infinity },
  "wave.uninstall": { name: "wave.uninstall", usage: "tether wave uninstall", min: 0, max: 0 },
  "folio.sync": { name: "folio.sync", usage: "tether folio sync", min: 0, max: 0 },
  folio: { name: "folio", usage: "tether folio [--url] [--host auto|browser|cmux|paseo] [--focus|--no-focus]", min: 0, max: 0, flags: { ...focusFlags, "--url": {} } },
  "folio.list": { name: "folio.list", usage: "tether folio list [--view <active|archive|all>] [--sort <opened|modified|activity|added|created|name>] [--open-threads] [--missing] [--query <text>] [--directory <path>] [--repository <path>] [--agent-id <session-id>] [--role-id <role-id>]", min: 0, max: 0, flags: { "--role-id": { value: true }, "--agent-id": { value: true }, "--view": { value: true }, "--sort": { value: true }, "--open-threads": {}, "--needs-attention": {}, "--missing": {}, "--query": { value: true }, "--directory": { value: true }, "--repository": { value: true } } },
  "folio.archive": { name: "folio.archive", usage: "tether folio archive <file>... [--confirm]", min: 1, max: Infinity, flags: { "--confirm": {} } },
  "folio.pin": { name: "folio.pin", usage: "tether folio pin <file>... [--off]", min: 1, max: Infinity, flags: { "--off": {} } },
  "folio.locate": { name: "folio.locate", usage: "tether folio locate <file> --new-path <file>", min: 1, max: 1, flags: { "--new-path": { value: true } }, required: ["--new-path"] },
  "folio.settings": { name: "folio.settings", usage: "tether folio settings [--retention <days|forever|immediate> --confirm]", min: 0, max: 0, flags: { "--retention": { value: true }, "--confirm": {} } },
  "folio.export": { name: "folio.export", usage: "tether folio export <file>... --output <package.tether> [--overwrite]", min: 1, max: Infinity, flags: { "--output": { value: true }, "--overwrite": {} }, required: ["--output"] },
  "folio.import": { name: "folio.import", usage: "tether folio import --package <package.tether> --directory <directory>", min: 0, max: 0, flags: { "--package": { value: true }, "--directory": { value: true } }, required: ["--package", "--directory"] },
  ...Object.fromEntries(verbs.map(verb => [verb.name, verbSpec(verb)])),
};

export function commandPrefix(argv: string[]): { name: string; start: number } {
  const [first, second] = argv;
  if (["daemon", "cmux", "wave", "paseo", "startup", "turn"].includes(first ?? "")) return { name: `${first}.${second ?? ""}`, start: 2 };
  // A word after folio or recents names a subcommand, known or not.
  if ((first === "folio" || first === "recents") && second && !second.startsWith("-")) return { name: `${first}.${second}`, start: 2 };
  return { name: first ?? "unknown", start: 1 };
}

export function parseCommand(argv: string[]): ParsedCommand {
  const prefix = commandPrefix(argv);
  const spec = commandSpecs[prefix.name];
  if (!spec) {
    const [first = "", second = ""] = argv;
    throw new CliUsageError(removedCommand(`${first}.${second}`, "cli") ?? removedCommand(first, "cli") ?? `Tether has no such command. Run ${tetherCommand("--help")} for its commands.`);
  }
  const verb = verbs.find(item => item.name === spec.name);
  try {
    const rest = argv.slice(prefix.start);
    const boundary = rest.indexOf("--");
    const help = rest.slice(0, boundary < 0 ? rest.length : boundary).includes("--help");
    if (help) {
      if (rest.length !== 1 || rest[0] !== "--help") usage("--help must be the only command argument.");
      return { spec, positionals: [], flags: new Map(), help: true };
    }
    const flags = new Map<string, string | true>();
    const positionals: string[] = [];
    let literals = false;
    for (let index = 0; index < rest.length; index += 1) {
      const token = rest[index]!;
      if (!literals && token === "--") { literals = true; continue; }
      if (!literals && token.startsWith("--")) {
        const flag = spec.flags?.[token];
        if (!flag) usage(verb ? unknownArgument(verb, token) : `Unknown flag for ${spec.name}.`);
        if (flags.has(token)) usage(`Flag may be specified only once: ${token}.`);
        if (flag.value) {
          const value = rest[++index];
          if (!value || value === "--" || value.startsWith("--")) usage(`${token} requires a value.`);
          flags.set(token, value);
        } else flags.set(token, true);
      } else positionals.push(token);
    }
    if (positionals.length < spec.min || positionals.length > spec.max) usage(spec.usage);
    for (const name of spec.required ?? []) if (!flags.has(name)) usage(`${name} is required. ${spec.usage}`);
    if (flags.has("--check") && flags.has("--version")) usage("--check and --version cannot be used together.");
    if (flags.has("--focus") && flags.has("--no-focus")) usage("--focus and --no-focus cannot be used together.");
    const view = flags.get("--view");
    const host = flags.get("--host");
    if (host !== undefined && !["auto", "browser", "cmux", "paseo"].includes(String(host))) usage("--host must be auto, browser, cmux, or paseo.");
    if (view !== undefined && view !== "active" && view !== "archive" && view !== "all") usage("--view must be active, archive, or all.");
    const sort = flags.get("--sort");
    if (typeof sort === "string" && !["opened", "modified", "activity", "added", "created", "name"].includes(sort)) usage("--sort must be opened, modified, activity, added, created, or name.");
    for (const [flag, value] of flags) {
      if (typeof value === "string" && Buffer.byteLength(value) > (flag === "--quote" ? 65536 : flag === "--body" ? 256 * 1024 : 8192)) usage(`${flag} is too long.`);
    }
    const retention = flags.get("--retention");
    if (typeof retention === "string" && retention !== "forever" && retention !== "immediate") positiveInteger(retention, "--retention");
    return { spec, positionals, flags, help: false };
  } catch (cause) {
    if (cause instanceof CliUsageError) {
      const message = cause.message.replace(usageText, "").trim();
      throw new CliUsageError(message.includes(spec.usage) ? message : `${message} Usage: ${spec.usage}`);
    }
    throw cause;
  }
}

export function requiredFlag(parsed: ParsedCommand, name: string): string {
  const value = parsed.flags.get(name);
  if (typeof value !== "string") usage(`${name} is required. ${parsed.spec.usage}`);
  return value;
}

export function optionalFlag(parsed: ParsedCommand, name: string): string | undefined {
  const value = parsed.flags.get(name);
  return typeof value === "string" ? value : undefined;
}

export function focusPreference(parsed: ParsedCommand): boolean {
  return !parsed.flags.has("--no-focus");
}

export function positiveInteger(value: string, name: string): number {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 1) usage(`${name} must be a positive integer.`);
  return number;
}
