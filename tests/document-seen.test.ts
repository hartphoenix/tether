import { expect, test } from "bun:test";
import { JSDOM } from "jsdom";
import { createSeenReporter } from "../src/web/document-seen";

test("reader reports only displayed revisions while focused and visible, and retries failures", async () => {
  const dom = new JSDOM("<input>", { pretendToBeVisual: true });
  const saved = { window: globalThis.window, document: globalThis.document };
  Object.assign(globalThis, { window: dom.window, document: dom.window.document });
  let revision = "first", fail = false;
  const reports: unknown[] = [];
  const report = createSeenReporter(() => ({ bodyRevision: revision, threadSequence: 2 }), async marker => { if (fail) throw Error("offline"); reports.push(marker); });
  try {
    await report(); expect(reports).toEqual([]);
    document.querySelector("input")!.focus();
    await report();
    expect(reports).toEqual([{ bodyRevision: "first", threadSequence: 2, focused: true, visible: true }]);
    await report(); expect(reports).toHaveLength(1);
    window.__tetherHostState = { visible: false };
    revision = "second";
    await report(); expect(reports).toHaveLength(1);
    window.__tetherHostState = { visible: true };
    Object.defineProperty(document, "hidden", { configurable: true, value: true });
    await report(); expect(reports).toHaveLength(1);
    Object.defineProperty(document, "hidden", { configurable: true, value: false });
    fail = true;
    await report(); expect(reports).toHaveLength(1);
    fail = false;
    await report(); expect(reports).toHaveLength(2);
    document.querySelector("input")!.blur();
    revision = "third";
    await report(); expect(reports).toHaveLength(2);
  } finally { Object.assign(globalThis, saved); dom.window.close(); }
});
