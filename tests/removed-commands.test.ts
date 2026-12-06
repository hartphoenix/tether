import { tetherCommand } from "../src/server/command";
import { expect, test } from "bun:test";
import { runCli } from "../src/cli/main";
import { checkToolArguments, removedCommands, verbArguments, verbNamed } from "../src/shared/operations";

// Each removed command, tool and argument is refused with the one that replaces it, on both surfaces.
const writes = "Tether no longer writes files: edit the file with your own tools. If the Folio doesn't have it yet, or you need its Go button, use";
const creates = "Tether no longer creates files: write the file with your own tools, then use";
const skills = "Tether no longer manages skills: its agent plugin carries them.";
const reads = "Tether no longer reads files for agents: read the file with your own tools. For a thread's passage and messages, or an event in it, use thread; for what changed, use review.";
const edits = "Tether no longer edits or deletes notes and replies. To correct one, use tether reply <doc> <thread>";

/** The CLI's arguments for each removed name, and its refusal's start. */
const cli: Array<[string[], string]> = [
  [["pending", "a.md"], "tether pending was removed. Use tether review <doc> [--all]"],
  [["review_start", "a.md"], "tether review_start was removed. Use tether review <doc>"],
  [["threads", "a.md"], "tether threads was removed. Use tether review <doc>"],
  [["document", "diff", "a.md"], "tether document diff was removed. Use tether review <doc>"],
  [["event", "a.md", "e"], "tether event was removed. Use tether thread <doc> <thread>"],
  [["visual", "a.md", "t"], "tether visual was removed. Use tether thread <doc> <thread>"],
  [["document", "context", "a.md", "t"], "tether document context was removed. Use tether thread <doc> <thread>"],
  [["resolve", "a.md", "t"], "tether resolve was removed. Use tether reply <doc> <thread> --resolve"],
  [["reopen", "a.md", "t"], "tether reopen was removed. Use tether reply <doc> <thread> --reopen"],
  [["set_status", "a.md"], "tether set_status was removed. Use tether reply <doc> <thread> --resolve or --reopen"],
  [["comment", "a.md"], "tether comment was removed. Use tether note <doc> --quote <text>"],
  [["quote-candidates", "a.md"], "tether quote-candidates was removed. Use tether note <doc>"],
  [["recents", "add", "a.md"], "tether recents add was removed. Use tether add <doc>..."],
  [["folio", "add", "a.md"], "tether folio add was removed. Use tether add <doc>..."],
  [["folio", "restore", "a.md"], "tether folio restore was removed. Use tether add <doc>..."],
  [["folio_add", "a.md"], "tether folio_add was removed. Use tether add <doc>..."],
  [["document", "create", "a.md"], `tether document create was removed. ${creates} tether add <doc>...`],
  [["turn", "register", "a.md"], "tether turn register was removed. Use tether add <doc>..."],
  [["document", "move", "a.md", "b.md"], "tether document move was removed. Use tether moved <doc> <to>"],
  [["turn", "unregister", "a.md"], "tether turn unregister was removed. Use tether leave <doc>"],
  [["turn", "assign", "h"], "tether turn assign was removed. Use tether join <handoff>"],
  [["turn", "takeover", "h"], "tether turn takeover was removed. Use tether join <handoff>"],
  [["turn", "resume", "h"], "tether turn resume was removed. Use tether join <handoff>"],
  [["turn", "wait", "a.md"], "tether turn wait was removed. Use tether wait <doc>"],
  [["document", "save", "a.md"], `tether document save was removed. ${writes} tether add <doc>...`],
  [["document", "read", "a.md"], `tether document read was removed. ${reads}`],
  [["document", "outline", "a.md"], `tether document outline was removed. ${reads}`],
  [["read", "a.md"], `tether read was removed. ${reads}`],
  [["edit", "a.md"], `tether edit was removed. ${edits}`],
  [["delete", "a.md"], `tether delete was removed. ${edits}`],
  [["document", "edit", "a.md"], "tether document edit was removed. Tether no longer edits files: edit the file with your own tools."],
  [["operation", "a.md"], "tether operation was removed. Tether takes no operation ID. An agent retrying"],
  [["skills"], `tether skills was removed. ${skills}`],
  [["skills", "list"], `tether skills list was removed. ${skills}`],
  [["skills", "read", "id"], `tether skills read was removed. ${skills}`],
  [["skills", "merge", "id"], `tether skills merge was removed. ${skills}`],
];

async function cliRefusal(args: string[]): Promise<string> {
  const result = await runCli(args);
  expect(result).toMatchObject({ exitCode: 2, response: { ok: false, error: { code: "usage" } } });
  if (result.response.ok) throw new Error("Expected a usage refusal.");
  return result.response.error.message;
}
const toolRefusal = (name: string, args: Record<string, unknown> = {}): string => {
  try { checkToolArguments(name, args); } catch (cause) { expect(cause).toMatchObject({ code: "invalid_request" }); return (cause as Error).message; }
  throw new Error(`Expected ${name} to be refused.`);
};

test.each(cli)("the CLI refuses %j with its replacement", async (args, message) => {
  expect(await cliRefusal(args)).toStartWith(message);
});

// Not an agent command's refusal: like every other command's, it says nothing applied and a retry is harmless.
test("a removed or unknown command's refusal carries its outcome and retry safety", async () => {
  for (const args of [["pending", "a.md"], ["document", "save", "a.md"], ["recents", "add", "a.md"], ["skills", "install"], ["folio", "add", "a.md"], ["frobnicate"]]) {
    expect((await runCli(args)).response).toMatchObject({ ok: false, error: { code: "usage", details: { outcome: "not_applied", retrySafe: true } } });
  }
});

test("every removed command has a CLI case, and a word Tether never had is still unknown", async () => {
  const key = ([first, second]: string[]) => Object.hasOwn(removedCommands, `${first}.${second}`) ? `${first}.${second}` : first!;
  expect([...new Set(cli.map(([args]) => key(args)))].sort()).toEqual(Object.keys(removedCommands).sort());
  for (const args of [["frobnicate"], ["document", "--help"]]) expect(await cliRefusal(args)).toBe(`Tether has no such command. Run ${tetherCommand("--help")} for its commands.`);
});

// The brief's named removals (spec "Done when", plus pending, comment, turn wait and skills), each on both surfaces.
test.each([
  ["document.save", `${writes} the add tool, which takes doc, name, agent.`, `${writes} tether add <doc>...`],
  ["document.create", `${creates} the add tool, which takes doc, name, agent.`, `${creates} tether add <doc>...`],
  ["recents.add", "Use the add tool, which takes doc, name, agent.", "Use tether add <doc>..."],
  ["review_start", "Use the review tool, which takes doc, all, continuation, name, agent.", "Use tether review <doc>"],
  ["pending", "Use the review tool, which takes doc, all, continuation, name, agent.", "Use tether review <doc>"],
  ["set_status", "Use the reply tool with resolve: true or reopen: true, which takes doc, thread, body, resolve, reopen, name, agent.", "Use tether reply <doc> <thread> --resolve or --reopen"],
  ["comment", "Use the note tool, which takes doc, quote, body, prefix, suffix, name, agent.", "Use tether note <doc> --quote <text>"],
  ["turn.wait", "Use tether wait <doc> [--after <c>] [--timeout <s>]", "Use tether wait <doc>"],
  ["skills", skills, skills],
  ["skills.merge", skills, skills],
  ["read", reads, reads],
  ["edit", "Tether no longer edits files: edit the file with your own tools.", edits],
  ["document.edit", "Tether no longer edits files: edit the file with your own tools.", "Tether no longer edits files: edit the file with your own tools."],
  ["delete", "Tether no longer edits or deletes notes and replies. To correct one, use the reply tool, which takes doc, thread, body, resolve, reopen, name, agent.", edits],
])("%s is refused with its replacement on both surfaces", async (name, tool, command) => {
  expect(toolRefusal(name)).toBe(`${name} was removed. ${tool}`);
  expect(await cliRefusal([...name.split("."), "a.md"])).toStartWith(`tether ${name.replace(".", " ")} was removed. ${command}`);
});

const signed = "Tether tells agents apart itself, or by the ID it issued you as agent";
test.each([
  ["reply", ["a.md", "t", "--body", "x"], { thread: "t", body: "x" }, "actor", "--actor", `${signed}; pass your name as name.`],
  ["acknowledge", ["a.md"], {}, "actor", "--actor", `${signed}.`],
  ["reply", ["a.md", "t", "--body", "x"], { thread: "t", body: "x" }, "agent_id", "--agent-id", "Pass the ID Tether issued you as agent."],
  ["note", ["a.md", "--quote", "q", "--body", "x"], { quote: "q", body: "x" }, "operation_id", "--operation-id", "Tether takes no operation ID. An agent retrying a reply or note resends it unchanged within ten minutes: Tether applies the same agent's identical reply in the same thread, or note on the same passage, once. A human's repeats are each applied."],
  ["reply", ["a.md", "t", "--body", "x"], { thread: "t", body: "x" }, "expected_sequence", "--expected-thread-sequence", "Tether takes no sequence number."],
] as const)("%s refuses the removed argument %s with its fix on both surfaces", async (verb, cliArgs, toolArgs, word, flag, fix) => {
  const takes = `${verb} takes only ${verbArguments(verbNamed(verb)!)}.`;
  expect(toolRefusal(verb, { doc: "a.md", ...toolArgs, [word]: "1" })).toBe(`${takes} ${fix}`);
  expect(await cliRefusal([verb, ...cliArgs, flag, "1"])).toStartWith(`${takes} ${fix}`);
});
