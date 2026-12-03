import { expect, test } from "bun:test";
import { runCli } from "../src/cli/main";
import { checkToolArguments, removedCommands } from "../src/shared/operations";

// Each removed command, tool and argument is refused with the one that replaces it, on both surfaces.
const cli: Array<[string[], string]> = [
  [["pending", "a.md"], "tether pending was removed. Use tether review <doc>"],
  [["review_start", "a.md"], "tether review_start was removed. Use tether review <doc>"],
  [["threads", "a.md"], "tether threads was removed. Use tether review <doc>"],
  [["document", "diff", "a.md"], "tether document diff was removed. Use tether review <doc>"],
  [["event", "a.md", "e"], "tether event was removed. Use tether thread <doc> <thread>"],
  [["visual", "a.md", "t"], "tether visual was removed. Use tether thread <doc> <thread>"],
  [["document", "context", "a.md", "t"], "tether document context was removed. Use tether thread <doc> <thread>"],
  [["resolve", "a.md", "t"], "tether resolve was removed. Use tether reply <doc> <thread>"],
  [["reopen", "a.md", "t"], "tether reopen was removed. Use tether reply <doc> <thread>"],
  [["set_status", "a.md"], "tether set_status was removed. Use tether reply <doc> <thread>"],
  [["comment", "a.md"], "tether comment was removed. Use tether note <doc> --quote <text>"],
  [["quote-candidates", "a.md"], "tether quote-candidates was removed. Use tether note <doc>"],
  [["recents", "add", "a.md"], "tether recents add was removed. Use tether add <doc>..."],
  [["folio", "add", "a.md"], "tether folio add was removed. Use tether add <doc>..."],
  [["folio", "restore", "a.md"], "tether folio restore was removed. Use tether add <doc>..."],
  [["folio_add", "a.md"], "tether folio_add was removed. Use tether add <doc>..."],
  [["document", "create", "a.md"], "tether document create was removed. Use tether add <doc>..."],
  [["turn", "register", "a.md"], "tether turn register was removed. Use tether add <doc>..."],
  [["document", "move", "a.md", "b.md"], "tether document move was removed. Use tether moved <doc> <to>"],
  [["turn", "unregister", "a.md"], "tether turn unregister was removed. Use tether leave <doc>"],
  [["turn", "assign", "h"], "tether turn assign was removed. Use tether join <handoff>"],
  [["turn", "takeover", "h"], "tether turn takeover was removed. Use tether join <handoff>"],
  [["turn", "resume", "h"], "tether turn resume was removed. Use tether join <handoff>"],
  [["turn", "wait", "a.md"], "tether turn wait was removed. Use tether wait <doc>"],
  [["document", "save", "a.md"], "tether document save was removed. Tether no longer writes files. Read and edit the file with your own tools."],
  [["document", "read", "a.md"], "tether document read was removed. Tether no longer reads files for agents."],
  [["document", "outline", "a.md"], "tether document outline was removed. Tether no longer reads files for agents."],
  [["read", "a.md"], "tether read was removed. Tether no longer reads files for agents."],
  [["edit", "a.md"], "tether edit was removed. Tether no longer edits files or messages."],
  [["delete", "a.md"], "tether delete was removed. Tether no longer edits files or messages."],
  [["operation", "a.md"], "tether operation was removed. Tether no longer takes operation IDs"],
  [["skills", "list"], "tether skills was removed. Tether no longer manages skills: its agent plugin carries them."],
  [["skills", "read", "id"], "tether skills was removed."],
  [["skills", "merge", "id"], "tether skills was removed."],
];

test.each(cli)("the CLI refuses %j with its replacement", async (args, message) => {
  const result = await runCli(args);
  expect(result).toMatchObject({ exitCode: 2, response: { ok: false, error: { code: "usage" } } });
  if (result.response.ok) throw new Error("Expected a usage refusal.");
  expect(result.response.error.message).toStartWith(message);
});

test("every removed command has a CLI case, and a word Tether never had is still unknown", async () => {
  const covered = new Set(cli.map(([args]) => args[0] === "skills" ? "skills" : Object.hasOwn(removedCommands, `${args[0]}.${args[1]}`) ? `${args[0]}.${args[1]}` : args[0]!));
  expect([...covered].sort()).toEqual(Object.keys(removedCommands).sort());
  for (const args of [["frobnicate"], ["document", "--help"]]) {
    const result = await runCli(args);
    if (result.response.ok) throw new Error("Expected a usage refusal.");
    expect(result.response.error.message).toBe("Tether has no such command. Run tether --help for its commands.");
  }
});

test.each([
  ["review_start", "review_start was removed. Use the review tool, which takes doc, all, continuation, name, agent."],
  ["pending", "pending was removed. Use the review tool"],
  ["set_status", "set_status was removed. Use the reply tool, which takes doc, thread, body, resolve, reopen, name, agent."],
  ["comment", "comment was removed. Use the note tool, which takes doc, quote, body, prefix, suffix, name, agent."],
  ["folio_add", "folio_add was removed. Use the add tool, which takes doc, name, agent."],
  ["read", "read was removed. Tether no longer reads files for agents."],
  ["edit", "edit was removed. Tether no longer edits files or messages."],
  ["turn.wait", "turn.wait was removed. Use tether wait <doc>"],
  ["skills", "skills was removed. Tether no longer manages skills: its agent plugin carries them."],
])("the MCP refuses the %s tool with its replacement", (name, message) => {
  expect(() => checkToolArguments(name, {})).toThrow(message);
});

test.each([
  ["reply", { doc: "a.md", thread: "t", body: "x", actor: "Alice" }, "Pass your name as name."],
  ["reply", { doc: "a.md", thread: "t", body: "x", agent_id: "a" }, "Pass the ID Tether issued you as agent."],
  ["note", { doc: "a.md", quote: "q", body: "x", operation_id: "o" }, "Tether takes no operation ID: a repeated reply or note is applied once."],
  ["reply", { doc: "a.md", thread: "t", body: "x", expected_sequence: 2 }, "Tether takes no sequence number."],
] as const)("the MCP refuses %s's removed argument with its fix", (name, args, fix) => {
  expect(() => checkToolArguments(name, args)).toThrow(`${name} takes only `);
  expect(() => checkToolArguments(name, args)).toThrow(fix);
});

test.each([
  [["reply", "a.md", "t", "--body", "x", "--actor", "Alice"], "Pass your name as name."],
  [["reply", "a.md", "t", "--body", "x", "--agent-id", "a"], "Pass the ID Tether issued you as agent."],
  [["note", "a.md", "--quote", "q", "--body", "x", "--operation-id", "o"], "Tether takes no operation ID: a repeated reply or note is applied once."],
  [["reply", "a.md", "t", "--body", "x", "--expected-thread-sequence", "2"], "Tether takes no sequence number."],
])("the CLI refuses the removed flag in %j with its fix", async (args, fix) => {
  const result = await runCli(args);
  if (result.response.ok) throw new Error("Expected a usage refusal.");
  expect(result.response).toMatchObject({ error: { code: "usage" } });
  expect(result.response.error.message).toMatch(/^[a-z]+ takes only doc, /);
  expect(result.response.error.message).toContain(fix);
});
