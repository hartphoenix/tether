import { expect, test } from "bun:test";
import { roundTrip } from "./editor-dom";
import { AgentReads } from "../src/documents/agent-reads";
import { bodyRevision } from "../src/core/index";
import { PrivateStore } from "../src/storage/private-store";

// The reader's own serializer supplies the baseline, as a save from the reader does.
test("a reader save's changes show the user's edit and none of the reader's respelling", async () => {
  const path = "/tmp/agent-read-respelling.md";
  const written = [
    "# Notes", "",
    "* first item", "* second item", "",
    "***", "",
    "| Name | Value |", "|------|-------|", "| a    | one<br />two |", "",
    "![Go-docs menu wireframes](wireframe.png)", "",
    'Print "keep \\`tether \\` running". `next`', "",
    "The paragraph the user edits.", "",
  ].join("\n");
  const baseline = await roundTrip(written);
  expect(baseline).not.toBe(written);
  const saved = baseline.replace("The paragraph the user edits.", "The paragraph the user edited.");
  expect(saved).not.toBe(baseline);

  const store = new PrivateStore(), id = store.ensureDocument(path).id;
  const reads = new AgentReads(store);
  store.bodyRevisions.record(id, written, null, Date.now());
  store.reviewedBody(path, "assistant", bodyRevision(written));
  store.bodyRevisions.record(id, saved, "human", Date.now(), null, baseline);
  // The agent last acknowledged the written text; its next review carries what changed since.
  const changes = (doc: string, text: string) => { store.reviewedBody(doc, "assistant", bodyRevision(written)); return reads.review(doc, text, { actor: "assistant" }).result.changes; };
  expect(changes(path, saved)!.split("\n").filter(line => /^[-+]/.test(line))).toEqual(["-The paragraph the user edits.", "+The paragraph the user edited."]);

  // With no edit, a save that only respelled shows nothing.
  const other = "/tmp/agent-read-respelling-2.md", otherId = store.ensureDocument(other).id;
  store.bodyRevisions.record(otherId, written, null, Date.now());
  store.reviewedBody(other, "assistant", bodyRevision(written));
  store.bodyRevisions.record(otherId, baseline, "human", Date.now(), null, baseline);
  expect(changes(other, baseline)).toBeUndefined();
  store.close();
});
