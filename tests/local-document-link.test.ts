import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { linkCandidates } from "../src/documents/file-access";
import type { HostAdapter } from "../src/hosts/host-adapter";
import { resolveConfig } from "../src/server/config";
import { createDaemon, type TetherDaemon } from "../src/server/server";
import { documentLinkPath, localDocumentLink, opensAsDocument } from "../src/web/local-document-link";
import { openReader } from "./reader-launch";

test("routes authored local paths without resolving against the browser session", () => {
  const target = "../data/transcriptions/c6468e2f79a913f8fb55/transcript.txt";
  expect(localDocumentLink(target)).toEqual({ target, format: "markdown" });
  expect(localDocumentLink("/_tether/wikilink/..%2Fnotes.md%7CNotes")).toEqual({ target: "../notes.md|Notes", format: "wikilink" });
  expect(localDocumentLink("/tmp/my%20file.txt")).toEqual({ target: "/tmp/my%20file.txt", format: "markdown" });
});

test("leaves external URLs and same-document anchors to the browser", () => {
  for (const href of ["", "#heading", "https://example.com/a", "//example.com/a", "mailto:a@example.com", "file:///tmp/a", "https://example.com/_tether/wikilink/a"]) {
    expect(localDocumentLink(href)).toBeNull();
  }
});

test("only Markdown documents open as reader tabs from the page", () => {
  expect(opensAsDocument({ target: "notes", format: "wikilink" })).toBe(true);
  expect(opensAsDocument({ target: "../notes.md|Notes", format: "wikilink" })).toBe(true);
  expect(opensAsDocument({ target: "notes#Section", format: "wikilink" })).toBe(true);
  expect(opensAsDocument({ target: "diagram.png", format: "wikilink" })).toBe(false);
  expect(opensAsDocument({ target: "../docs/Plan.MARKDOWN#top", format: "markdown" })).toBe(true);
  expect(opensAsDocument({ target: "data/transcript.txt", format: "markdown" })).toBe(false);
  expect(opensAsDocument({ target: "folder/README", format: "markdown" })).toBe(false);
  expect(documentLinkPath({ target: "a b|c", format: "wikilink" })).toBe("api/link?target=a%20b%7Cc&format=wikilink");
});

test("link candidates preserve wikilink precedence and honor the link format", () => {
  const from = "/docs/current.md";
  expect(linkCandidates(from, "notes", "wikilink")).toEqual(["/docs/notes.md", "/docs/notes.markdown", "/docs/notes"]);
  expect(linkCandidates(from, "notes.md", "wikilink")).toEqual(["/docs/notes.md"]);
  expect(linkCandidates(from, "notes.MARKDOWN", "wikilink")).toEqual(["/docs/notes.MARKDOWN"]);
  expect(linkCandidates(from, "notes", "markdown")).toEqual(["/docs/notes"]);
  for (const target of ["a|Label", "a#Heading"]) {
    expect(linkCandidates(from, target, "wikilink")).toEqual(["/docs/a.md", "/docs/a.markdown", "/docs/a"]);
  }
});

test("link candidates reject invalid local paths", () => {
  const cases = [["", "wikilink"], ["a\0b", "wikilink"], ["https://x", "wikilink"], ["a%ZZ.md", "markdown"]] as const;
  for (const [target, format] of cases) {
    expect(() => linkCandidates("/docs/current.md", target, format)).toThrow(expect.objectContaining({ code: "invalid_request", status: 400 }));
  }
});

describe("api/open local links", () => {
  let directory: string;
  let daemon: TetherDaemon | undefined;
  let open: (target: string, format: "markdown" | "wikilink") => Promise<Response>;
  const opened: Array<string | undefined> = [];
  const revealed: string[] = [];

  beforeEach(async () => {
    directory = await realpath(await mkdtemp("/tmp/tether-local-link-"));
    opened.length = 0;
    revealed.length = 0;
    const path = join(directory, "current.md");
    await writeFile(path, "# Current\n");
    const config = resolveConfig({ profile: "local-link-test", configDir: join(directory, "config"), runtimeDir: join(directory, "runtime") });
    const hostAdapter: HostAdapter = {
      id: "browser",
      detect: async () => true,
      capabilities: () => ({ embeddedBrowser: false, fileNavigatorHook: false, revealFile: true }),
      openView: async ({ path }) => { opened.push(path); },
      revealFile: async (path) => { revealed.push(path); },
      openExternal: async () => { throw new Error("Unexpected external open"); },
    };
    const running = createDaemon({ config, hostAdapter, web: () => new Response("web") });
    daemon = running;
    await running.ready;
    const reader = await openReader(running, (await running.service.open(path)).documentId);
    open = (target, format) => fetch(new URL("api/open", reader.base), {
      method: "POST",
      headers: { origin: running.origin, cookie: reader.cookie, "content-type": "application/json" },
      body: JSON.stringify({ target, format }),
    });
  });

  afterEach(async () => {
    try { await daemon?.stop(); }
    finally {
      daemon = undefined;
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("opens notes.md when an extensionless wikilink also matches a bare file", async () => {
    const notes = join(directory, "notes.md");
    await writeFile(notes, "# Notes\n");
    await writeFile(join(directory, "notes"), "Bare notes");
    const response = await open("notes", "wikilink");
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ path: notes, opened: true });
    expect(opened).toEqual([notes]);
    expect(revealed).toEqual([]);
  });

  test("rejects malformed percent-encoding with the local link error", async () => {
    const response = await open("a%ZZ.md", "markdown");
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: "invalid_request", message: "Invalid document link." } });
  });

  test("still reveals a wikilink to a non-Markdown file", async () => {
    const report = join(directory, "report.pdf");
    await writeFile(report, "%PDF-1.4\n");
    const response = await open("report.pdf", "wikilink");
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ path: report, opened: false, revealed: true });
    expect(revealed).toEqual([report]);
    expect(opened).toEqual([]);
  });
});
