export const usageText = "Usage: mdreview <command> [arguments] [flags]\nRun `mdreview <command> --help` for command-specific help.";

export class CliUsageError extends Error {
  constructor(message = usageText) {
    super(message);
    this.name = "CliUsageError";
  }
}

export function usage(message?: string): never {
  throw new CliUsageError(message ? `${message} ${usageText}` : usageText);
}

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
const actorFlags = { "--actor": { value: true }, "--agent-id": { value: true }, "--consumer": { value: true } } as const;
const budgetFlags = { "--max-bytes": { value: true }, "--continuation": { value: true } } as const;
const mutationActorFlags = { "--actor": { value: true }, "--agent-id": { value: true } } as const;
const operationFlags = { "--operation-id": { value: true }, "--expected-thread-sequence": { value: true } } as const;
export const commandSpecs: Record<string, CommandSpec> = {
  "relocate.prepare": { name: "relocate.prepare", usage: "tether relocate prepare --output <backup-directory> --destination <machine> [--attempt <id>] --confirm", min: 0, max: 0, flags: { "--output": { value: true }, "--destination": { value: true }, "--attempt": { value: true }, "--confirm": {} }, required: ["--output", "--destination", "--confirm"] },
  "relocate.release": { name: "relocate.release", usage: "tether relocate release --output <private-receipt> --confirm", min: 0, max: 0, flags: { "--output": { value: true }, "--confirm": {} }, required: ["--output", "--confirm"] },
  "relocate.activate": { name: "relocate.activate", usage: "tether relocate activate --receipt <private-receipt> --confirm", min: 0, max: 0, flags: { "--receipt": { value: true }, "--confirm": {} }, required: ["--receipt", "--confirm"] },
  "relocate.rollback": { name: "relocate.rollback", usage: "tether relocate rollback --confirm", min: 0, max: 0, flags: { "--confirm": {} }, required: ["--confirm"] },
  "shared.manage": { name: "shared.manage", usage: "tether shared manage <action> --input <json-object>", min: 1, max: 1, flags: { "--input": { value: true } }, required: ["--input"] },
  "shared.configure": { name: "shared.configure", usage: "tether shared configure --origin <https-origin> --port <loopback-port> [--owner <name>]", min: 0, max: 0, flags: { "--origin": { value: true }, "--port": { value: true }, "--owner": { value: true } }, required: ["--origin", "--port"] },
  "shared.activate": { name: "shared.activate", usage: "tether shared activate --confirm [--same-file-machine]", min: 0, max: 0, flags: { "--confirm": {}, "--same-file-machine": {} }, required: ["--confirm"] },
  "shared.enroll": { name: "shared.enroll", usage: "tether shared enroll", min: 0, max: 0 },
  "shared.recover": { name: "shared.recover", usage: "tether shared recover", min: 0, max: 0 },
  "shared.status": { name: "shared.status", usage: "tether shared status", min: 0, max: 0 },
  "remote.setup": { name: "remote.setup", usage: "tether remote setup --state <private-file> [--origin <https-origin> --attempt <id> --name <agent-name>] [--wait <seconds>]", min: 0, max: 0, flags: { "--state": { value: true }, "--origin": { value: true }, "--attempt": { value: true }, "--name": { value: true }, "--wait": { value: true } }, required: ["--state"] },
  "remote.report": { name: "remote.report", usage: "tether remote report --state <private-file> --phase <phase> --message <observation>", min: 0, max: 0, flags: { "--state": { value: true }, "--phase": { value: true }, "--message": { value: true } }, required: ["--state", "--phase", "--message"] },
  "remote.bind": { name: "remote.bind", usage: "tether remote bind --connection <private-file> [--receiver <plugin-client-id>]", min: 0, max: 0, flags: { "--connection": { value: true }, "--receiver": { value: true } }, required: ["--connection"] },
  "remote.call": { name: "remote.call", usage: "tether remote call <operation> --input <json-object> --connection <private-file>", min: 1, max: 1, flags: { "--input": { value: true }, "--connection": { value: true }, "--expected-origin": { value: true }, "--expected-client": { value: true } }, required: ["--input", "--connection"] },
  "remote.pair": { name: "remote.pair", usage: "tether remote pair --origin <https-origin> --name <client-name> --connection <private-file> [--kind agent|connector] [--machine <stable-id>]", min: 0, max: 0, flags: { "--origin": { value: true }, "--name": { value: true }, "--connection": { value: true }, "--kind": { value: true }, "--machine": { value: true }, "--machine-name": { value: true }, "--qualify-paths": { value: true } }, required: ["--origin", "--name", "--connection"] },
  "remote.complete": { name: "remote.complete", usage: "tether remote complete --connection <private-file> [--wait <seconds>]", min: 0, max: 0, flags: { "--connection": { value: true }, "--wait": { value: true } }, required: ["--connection"] },
  "remote.endpoint": { name: "remote.endpoint", usage: "tether remote endpoint --connection <private-file> --origin <https-origin>", min: 0, max: 0, flags: { "--connection": { value: true }, "--origin": { value: true } }, required: ["--connection", "--origin"] },
  "remote.machines": { name: "remote.machines", usage: "tether remote machines --connection <private-file>", min: 0, max: 0, flags: { "--connection": { value: true } }, required: ["--connection"] },
  "remote.receive": { name: "remote.receive", usage: "tether remote receive --connection <private-file> [--host cmux|wave|paseo] [--once]", min: 0, max: 0, flags: { "--connection": { value: true }, "--host": { value: true }, "--once": {} }, required: ["--connection"] },
  "connector.run": { name: "connector.run", usage: "tether connector run --connection <private-file>", min: 0, max: 0, flags: { "--connection": { value: true } }, required: ["--connection"] },
  "document.history": { name: "document.history", usage: "tether document history id:<uuid> --connection <private-file> [--thread <id>] [--continuation <cursor>] [--limit <count>] [--max-bytes <bytes>]", min: 1, max: 1, flags: { ...budgetFlags, "--thread": { value: true }, "--limit": { value: true }, "--before-sequence": { value: true } } },
  "document.relink": { name: "document.relink", usage: "tether document relink id:<uuid> <path> --connection <private-file> --machine <id>", min: 2, max: 2 },
  "document.verify-save": { name: "document.verify-save", usage: "tether document verify-save id:<uuid> --connection <private-file> --body-file <attempted-text> --expected-body-revision <base-revision>", min: 1, max: 1, flags: { "--body-file": { value: true }, "--expected-body-revision": { value: true } }, required: ["--body-file", "--expected-body-revision"] },
  resume: { name: "resume", usage: "tether resume [--inspect]", min: 0, max: 0, flags: { "--inspect": {} } },
  "cmux.attach": { name: "cmux.attach", usage: "tether cmux attach", min: 0, max: 0 },
  "startup.status": { name: "startup.status", usage: "tether startup status", min: 0, max: 0 },
  "startup.enable": { name: "startup.enable", usage: "tether startup enable", min: 0, max: 0 },
  "startup.disable": { name: "startup.disable", usage: "tether startup disable", min: 0, max: 0 },
  setup: { name: "setup", usage: "tether setup [--host auto|browser|wave|cmux|paseo] [--wave] [--paseo] [--skills tether-review|tetherball|tether-review,tetherball] [--agent-directory <skills-directory>] [--release-notes] [--no-open]", min: 0, max: 0, flags: { "--host": { value: true }, "--release-notes": {}, "--wave": {}, "--paseo": {}, "--skills": { value: true }, "--agent-directory": { value: true }, "--no-open": {} } },
  "skills.list": { name: "skills.list", usage: "tether skills list", min: 0, max: 0 },
  "skills.read": { name: "skills.read", usage: "tether skills read <id>", min: 1, max: 1 },
  "skills.merge": { name: "skills.merge", usage: "tether skills merge <id> --expected-revision <source-revision> --body-file <file> --confirm", min: 1, max: 1, flags: { "--expected-revision": { value: true }, "--body-file": { value: true }, "--confirm": {} }, required: ["--expected-revision", "--body-file", "--confirm"] },
  doctor: { name: "doctor", usage: "tether doctor", min: 0, max: 0 },
  backup: { name: "backup", usage: "tether backup --output <new-directory>", min: 0, max: 0, flags: { "--output": { value: true } }, required: ["--output"] },
  restore: { name: "restore", usage: "tether restore --source <backup-directory> --directory <new-directory>", min: 0, max: 0, flags: { "--source": { value: true }, "--directory": { value: true } }, required: ["--source", "--directory"] },
  update: { name: "update", usage: "tether update [--check] [--version <vX.Y.Z>]", min: 0, max: 0, flags: { "--version": { value: true }, "--check": {} } },
  uninstall: { name: "uninstall", usage: "tether uninstall --confirm", min: 0, max: 0, flags: { "--confirm": {} }, required: ["--confirm"] },
  open: { name: "open", usage: "mdreview open <file> [--focus|--no-focus] [--resume <view-id>] [--open-threads]", min: 1, max: 1, flags: { ...focusFlags, "--resume": { value: true }, "--open-threads": {} } },
  recent: { name: "recent", usage: "mdreview recent <1|2|3> [--focus|--no-focus]", min: 1, max: 1, flags: focusFlags },
  recents: { name: "recents", usage: "mdreview recents [--url] [--host auto|browser|wave|cmux|paseo] [--focus|--no-focus]", min: 0, max: 0, flags: { ...focusFlags, "--url": {} } },
  "recents.add": { name: "recents.add", usage: "mdreview recents add <file>", min: 1, max: 1 },
  "daemon.status": { name: "daemon.status", usage: "mdreview daemon status", min: 0, max: 0 },
  "daemon.stop": { name: "daemon.stop", usage: "mdreview daemon stop", min: 0, max: 0 },
  "cmux.status": { name: "cmux.status", usage: "mdreview cmux status", min: 0, max: 0 },
  "paseo.chat": { name: "paseo.chat", usage: "tether paseo chat <json-file|->", min: 1, max: 1 },
  "paseo.theme": { name: "paseo.theme", usage: "tether paseo theme <client-id> <theme-id|unknown>", min: 2, max: 2 },
  "paseo.status": { name: "paseo.status", usage: "tether paseo status", min: 0, max: 0 },
  "paseo.agent-chat": { name: "paseo.agent-chat", usage: "tether paseo agent-chat <document-id> <role-id> --host-id <id>", min: 2, max: 2, flags: { "--host-id": { value: true } }, required: ["--host-id"] },
  "paseo.wait": { name: "paseo.wait", usage: "tether paseo wait [--after <cursor>] [--folio <version>] [--timeout <seconds>] [--agent-chat-host <id>]", min: 0, max: 0, flags: { "--agent-chat-host": { value: true }, "--after": { value: true }, "--folio": { value: true }, "--timeout": { value: true } } },
  "paseo.turn-connection": { name: "paseo.turn-connection", usage: "tether paseo turn-connection [--connection <file>]", min: 0, max: 0, flags: { "--connection": { value: true } } },
  "turn.status": { name: "turn.status", usage: "tether turn status <file>", min: 1, max: 1 },
  "turn.send": { name: "turn.send", usage: "tether turn send <file> --agent-id <id> --operation-id <id>", min: 1, max: 1, flags: { "--agent-id": { value: true }, "--operation-id": { value: true } }, required: ["--agent-id", "--operation-id"] },
  "turn.cancel": { name: "turn.cancel", usage: "tether turn cancel <file> --agent-id <id> --signal-id <id>", min: 1, max: 1, flags: { "--agent-id": { value: true }, "--signal-id": { value: true } }, required: ["--agent-id", "--signal-id"] },
  "turn.register": { name: "turn.register", usage: "tether turn register <file> --actor <name> [--agent-id <id>] [--label <text>] [--icon <name>] [--if-empty]", min: 1, max: 1, flags: { ...mutationActorFlags, "--label": { value: true }, "--host-id": { value: true }, "--icon": { value: true }, "--if-empty": {} }, required: ["--actor"] },
  "turn.assign": { name: "turn.assign", usage: "tether turn assign <handoff> [--name <name>] [--icon <name>]", min: 1, max: 1, flags: { "--name": { value: true }, "--icon": { value: true }, "--host-id": { value: true } } },
  "turn.resume": { name: "turn.resume", usage: "tether turn resume <handoff>", min: 1, max: 1, flags: { "--host-id": { value: true } } },
  "turn.takeover": { name: "turn.takeover", usage: "tether turn takeover <handoff|file> [--role-id <id> --expected-recipient <id>] [--host-id <id>] [--agent-id <session-id>]", min: 1, max: 1, flags: { "--role-id": { value: true }, "--expected-recipient": { value: true }, "--host-id": { value: true }, "--agent-id": { value: true } } },
  "turn.unregister": { name: "turn.unregister", usage: "tether turn unregister <file> [--actor <name>] [--agent-id <id>]", min: 1, max: 1, flags: mutationActorFlags },
  "turn.wait": { name: "turn.wait", usage: "tether turn wait <file> --actor <name> [--agent-id <id>] [--label <text>] [--after <cursor>] [--timeout <seconds>]", min: 1, max: 1, flags: { "--actor": { value: true }, "--agent-id": { value: true }, "--label": { value: true }, "--after": { value: true }, "--timeout": { value: true } }, required: ["--actor"] },
  "paseo.ack": { name: "paseo.ack", usage: "tether paseo ack <intent-id>...", min: 1, max: Infinity },
  "wave.status": { name: "wave.status", usage: "mdreview wave status", min: 0, max: 0 },
  "wave.install": { name: "wave.install", usage: "mdreview wave install", min: 0, max: 0 },
  "wave.uninstall": { name: "wave.uninstall", usage: "mdreview wave uninstall", min: 0, max: 0 },
  "document.move": { name: "document.move", usage: "mdreview document move <source> <destination>", min: 2, max: 2 },
  "document.outline": { name: "document.outline", usage: "mdreview document outline <file> [--offset <count>] [--max-bytes <bytes>]", min: 1, max: 1, flags: { "--max-bytes": { value: true }, "--offset": { value: true } } },
  "document.context": { name: "document.context", usage: "mdreview document context <file> <thread-id> [--max-bytes <bytes>]", min: 2, max: 2, flags: { "--max-bytes": { value: true } } },
  "document.diff": { name: "document.diff", usage: "mdreview document diff <file> --from-revision <revision> [--max-bytes <bytes>]", min: 1, max: 1, flags: { "--max-bytes": { value: true }, "--from-revision": { value: true } }, required: ["--from-revision"] },
  edit: { name: "edit", usage: "mdreview edit <file> <thread-id> <target-id> --actor <name> [--agent-id <id>] --body-file <file|-> --operation-id <id> [--expected-thread-sequence <seq>]", min: 3, max: 3, flags: { ...mutationActorFlags, ...operationFlags, "--body-file": { value: true } }, required: ["--actor", "--body-file", "--operation-id"] },
  delete: { name: "delete", usage: "mdreview delete <file> <thread-id> <target-id> --actor <name> [--agent-id <id>] --operation-id <id> [--expected-thread-sequence <seq>]", min: 3, max: 3, flags: { ...mutationActorFlags, ...operationFlags }, required: ["--actor", "--operation-id"] },
  "quote-candidates": { name: "quote-candidates", usage: "mdreview quote-candidates <file> --quote <text> [--limit <count>] [--max-bytes <bytes>]", min: 1, max: 1, flags: { "--quote": { value: true }, "--limit": { value: true }, "--max-bytes": { value: true } }, required: ["--quote"] },
  operation: { name: "operation", usage: "mdreview operation <file> --operation-id <id>", min: 1, max: 1, flags: { "--operation-id": { value: true } }, required: ["--operation-id"] },
  event: { name: "event", usage: "mdreview event <file> <event-id> [--offset <count>] [--max-bytes <bytes>]", min: 2, max: 2, flags: { "--offset": { value: true }, "--max-bytes": { value: true } } },
  "folio.sync": { name: "folio.sync", usage: "mdreview folio sync", min: 0, max: 0 },
  "document.read": { name: "document.read", usage: "mdreview document read <file>", min: 1, max: 1 },
  "document.create": { name: "document.create", usage: "mdreview document create <file> --body-file <file|-> [--name <role>] [--icon <icon>] [--agent-id <id>] [--host-id <id>]", min: 1, max: 1, flags: { "--body-file": { value: true }, "--name": { value: true }, "--icon": { value: true }, "--agent-id": { value: true }, "--host-id": { value: true } }, required: ["--body-file"] },
  "document.save": { name: "document.save", usage: "mdreview document save <file> --expected-body-revision <revision> --body-file <file|-> [--actor <name>] [--agent-id <id>]", min: 1, max: 1, flags: { "--expected-body-revision": { value: true }, "--body-file": { value: true }, "--actor": { value: true }, "--agent-id": { value: true } }, required: ["--expected-body-revision", "--body-file"] },
  pending: { name: "pending", usage: "mdreview pending <file> --actor <name> [--agent-id <id>] [--consumer <consumer>] [--limit <count>] [--max-bytes <bytes>] [--continuation <token>]", min: 1, max: 1, flags: { ...actorFlags, ...budgetFlags, "--limit": { value: true }, "--continuation": { value: true } }, required: ["--actor"] },
  visual: { name: "visual", usage: "tether visual <file> <thread-id> [--mode overview|crop|clean] [--offset <count>] [--history <index>]", min: 2, max: 2, flags: { "--history": { value: true }, "--mode": { value: true }, "--offset": { value: true } } },
  thread: { name: "thread", usage: "mdreview thread <file> <thread-id> [--before-sequence <seq>] [--limit <count>] [--max-bytes <bytes>] [--continuation <token>]", min: 2, max: 2, flags: { ...budgetFlags, "--before-sequence": { value: true }, "--limit": { value: true } } },
  threads: { name: "threads", usage: "mdreview threads <file> [--status <open|resolved>] [--before-sequence <seq>] [--limit <count>] [--max-bytes <bytes>] [--continuation <token>]", min: 1, max: 1, flags: { ...budgetFlags, "--status": { value: true }, "--before-sequence": { value: true }, "--limit": { value: true } } },
  reply: { name: "reply", usage: "mdreview reply <file> <thread-id> --actor <name> [--agent-id <id>] --body-file <file|-> --operation-id <id> [--expected-thread-sequence <seq>]", min: 2, max: 2, flags: { ...mutationActorFlags, ...operationFlags, "--body-file": { value: true } }, required: ["--actor", "--body-file", "--operation-id"] },
  resolve: { name: "resolve", usage: "mdreview resolve <file> <thread-id> --actor <name> [--agent-id <id>] --operation-id <id> [--expected-thread-sequence <seq>]", min: 2, max: 2, flags: { ...mutationActorFlags, ...operationFlags }, required: ["--actor", "--operation-id"] },
  reopen: { name: "reopen", usage: "mdreview reopen <file> <thread-id> --actor <name> [--agent-id <id>] --operation-id <id> [--expected-thread-sequence <seq>]", min: 2, max: 2, flags: { ...mutationActorFlags, ...operationFlags }, required: ["--actor", "--operation-id"] },
  acknowledge: { name: "acknowledge", usage: "mdreview acknowledge <file> --actor <name> [--agent-id <id>] --cursor <cursor> --operation-id <id> [--consumer <consumer>]", min: 1, max: 1, flags: { ...actorFlags, "--cursor": { value: true }, "--operation-id": { value: true } }, required: ["--actor", "--cursor", "--operation-id"] },
  comment: { name: "comment", usage: "mdreview comment <file> --actor <name> [--agent-id <id>] --quote <exact text> --body-file <file|-> --operation-id <id> [--candidate-id <id> --expected-body-revision <revision>]", min: 1, max: 1, flags: { "--candidate-id": { value: true }, "--expected-body-revision": { value: true }, "--actor": { value: true }, "--agent-id": { value: true }, "--quote": { value: true }, "--body-file": { value: true }, "--operation-id": { value: true } }, required: ["--actor", "--quote", "--body-file", "--operation-id"] },
  folio: { name: "folio", usage: "mdreview folio [--url] [--host auto|browser|wave|cmux|paseo] [--focus|--no-focus]", min: 0, max: 0, flags: { ...focusFlags, "--url": {} } },
  "folio.list": { name: "folio.list", usage: "mdreview folio list [--view <active|archive|all>] [--sort <sort>] [--open-threads] [--missing] [--query <text>] [--directory <path>] [--repository <path>] [--agent-id <session-id>] [--role-id <role-id>]", min: 0, max: 0, flags: { "--role-id": { value: true }, "--agent-id": { value: true }, "--view": { value: true }, "--sort": { value: true }, "--open-threads": {}, "--needs-attention": {}, "--missing": {}, "--query": { value: true }, "--directory": { value: true }, "--repository": { value: true } } },
  "folio.add": { name: "folio.add", usage: "mdreview folio add <file>...", min: 1, max: Infinity },
  "folio.archive": { name: "folio.archive", usage: "mdreview folio archive <file>... [--confirm]", min: 1, max: Infinity, flags: { "--confirm": {} } },
  "folio.restore": { name: "folio.restore", usage: "mdreview folio restore <file>...", min: 1, max: Infinity },
  "folio.pin": { name: "folio.pin", usage: "mdreview folio pin <file>... [--off]", min: 1, max: Infinity, flags: { "--off": {} } },
  "folio.locate": { name: "folio.locate", usage: "mdreview folio locate <file> --new-path <file>", min: 1, max: 1, flags: { "--new-path": { value: true } }, required: ["--new-path"] },
  "folio.settings": { name: "folio.settings", usage: "mdreview folio settings [--retention <days|forever|immediate> --confirm]", min: 0, max: 0, flags: { "--retention": { value: true }, "--confirm": {} } },
  "folio.export": { name: "folio.export", usage: "mdreview folio export <file>... --output <package.tether> [--overwrite]", min: 1, max: Infinity, flags: { "--output": { value: true }, "--overwrite": {} }, required: ["--output"] },
  "folio.import": { name: "folio.import", usage: "mdreview folio import --package <package.tether> --directory <directory>", min: 0, max: 0, flags: { "--package": { value: true }, "--directory": { value: true } }, required: ["--package", "--directory"] },
};

for (const spec of Object.values(commandSpecs)) {
  if (spec.name.startsWith("turn.") || spec.name.startsWith("document.") || spec.name.startsWith("folio.") || ["open", "recents.add", "folio", "recents", "pending", "thread", "threads", "event", "operation", "quote-candidates", "comment", "reply", "resolve", "reopen", "edit", "delete", "acknowledge"].includes(spec.name)) {
    spec.flags = { ...spec.flags, "--connection": { value: true }, "--machine": { value: true }, "--receiver": { value: true }, "--workspace": { value: true }, "--restore": {}, "--expected-location-version": { value: true } };
  }
}

function commandPrefix(argv: string[]): { name: string; start: number } {
  const [first, second] = argv;
  if (["daemon", "cmux", "wave", "paseo", "document", "skills", "startup", "shared", "remote", "connector", "relocate", "turn"].includes(first ?? "")) return { name: `${first}.${second ?? ""}`, start: 2 };
  if (first === "recents" && second === "add") return { name: "recents.add", start: 2 };
  if (first === "folio" && second && commandSpecs[`folio.${second}`]) return { name: `folio.${second}`, start: 2 };
  return { name: first ?? "unknown", start: 1 };
}

export function parseCommand(argv: string[]): ParsedCommand {
  const prefix = commandPrefix(argv);
  const spec = commandSpecs[prefix.name];
  if (!spec) usage("Unknown command.");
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
        if (!flag) usage(`Unknown flag for ${spec.name}.`);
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
    if (flags.has("--skills") && !flags.has("--agent-directory")) usage("--skills requires --agent-directory.");
    if (flags.has("--check") && flags.has("--version")) usage("--check and --version cannot be used together.");
    if (flags.has("--focus") && flags.has("--no-focus")) usage("--focus and --no-focus cannot be used together.");
    if (flags.has("--candidate-id") && !flags.has("--expected-body-revision")) usage("--candidate-id requires --expected-body-revision.");
    for (const key of ["--expected-body-revision", "--from-revision"]) {
      const value = flags.get(key);
      if (value !== undefined && (typeof value !== "string" || !/^sha256:[a-f0-9]{64}$/.test(value))) usage(`${key} requires sha256:<64 lowercase hex characters>.`);
    }
    const maxBytes = flags.get("--max-bytes");
    if (typeof maxBytes === "string" && (Number(maxBytes) < 2048 || Number(maxBytes) > 65536)) usage("--max-bytes must be between 2048 and 65536.");
    const status = flags.get("--status");
    if (status !== undefined && status !== "open" && status !== "resolved") usage("--status must be open or resolved.");
    const view = flags.get("--view");
    const host = flags.get("--host");
    if (host !== undefined && !["auto", "browser", "wave", "cmux", "paseo"].includes(String(host))) usage("--host must be auto, browser, wave, cmux, or paseo.");
    if (view !== undefined && view !== "active" && view !== "archive" && view !== "all") usage("--view must be active, archive, or all.");
    const sort = flags.get("--sort");
    if (typeof sort === "string" && !["opened", "modified", "activity", "added", "created", "name"].includes(sort)) usage("--sort must be opened, modified, activity, added, created, or name.");
    for (const name of ["--before-sequence", "--limit", "--expected-thread-sequence", "--max-bytes", "--radius"] as const) {
      const value = flags.get(name);
      if (typeof value === "string") positiveInteger(value, name);
    }
    const offset = flags.get("--offset");
    if (typeof offset === "string" && (!Number.isSafeInteger(Number(offset)) || Number(offset) < 0)) usage("--offset must be a nonnegative integer.");
    for (const [flag, value] of flags) {
      if (typeof value === "string" && Buffer.byteLength(value) > (flag === "--quote" ? 65536 : 8192)) usage(`${flag} is too long.`);
    }
    const label = flags.get("--label");
    if (typeof label === "string" && label.trim().length > 60) usage("--label must be 60 characters or fewer.");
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

export function readOptions(parsed: ParsedCommand): Record<string, unknown> {
  const options: Record<string, unknown> = {};
  for (const [flag, key] of [["--max-bytes", "maxBytes"], ["--limit", "limit"], ["--radius", "radius"]]) {
    const value = optionalFlag(parsed, flag!);
    if (value) options[key!] = positiveInteger(value, flag!);
  }
  const offset = optionalFlag(parsed, "--offset");
  if (offset !== undefined) options.offset = Number(offset);
  const continuation = optionalFlag(parsed, "--continuation");
  if (continuation) options.continuation = continuation;
  return options;
}

export function focusPreference(parsed: ParsedCommand): boolean {
  return !parsed.flags.has("--no-focus");
}

export function positiveInteger(value: string, name: string): number {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 1) usage(`${name} must be a positive integer.`);
  return number;
}
