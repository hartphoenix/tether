import { expect, test } from "bun:test";
import { JSDOM } from "jsdom";
import { createReaderNotice, renderReviewBar, FILE_CONFLICT_MESSAGE, RECOVERED_DRAFT_CONFLICT_MESSAGE } from "../src/web/reader-notices";
import { readFileSync } from "node:fs";

const readerHtml = readFileSync(new URL("../src/web/index.html", import.meta.url), "utf8");

test("replacing a transient notice cancels its deadline; persistent notices and destroyed presenters do not expire", async () => {
  const dom = new JSDOM('<div id="notice"></div>');
  const element = dom.window.document.querySelector<HTMLElement>("#notice")!;
  const notices = createReaderNotice(element);
  try {
    notices.setNotice("Transient", 20);
    notices.setNotice("Disconnected", 0);
    await Bun.sleep(40);
    expect(element.textContent).toBe("Disconnected");
    notices.setNotice("Recovered draft", 20);
    await Bun.sleep(40);
    expect(element.textContent).toBe("");
    notices.setNotice("Last notice", 20);
    notices.destroy();
    notices.setNotice("Ignored");
    await Bun.sleep(40);
    expect(element.textContent).toBe("Last notice");
  } finally { notices.destroy(); dom.window.close(); }
});

test("conflicts take priority over review controls and clearing a conflict restores review state", () => {
  const dom = new JSDOM(readerHtml);
  const doc = dom.window.document;
  const bar = doc.querySelector<HTMLElement>("#conflict")!;
  const message = doc.querySelector<HTMLElement>("#conflict-message")!;
  const button = (id: string) => doc.querySelector<HTMLButtonElement>(`#${id}`)!;
  try {
    renderReviewBar(bar, { conflicted: false, hunks: 2, readOnly: true });
    expect(bar.hidden).toBe(false);
    expect(bar.classList.contains("is-review")).toBe(true);
    expect(message.textContent).toBe("2 changes to review");
    expect(button("reload").hidden).toBe(true);
    expect(button("revert-review").disabled).toBe(true);
    for (const text of [FILE_CONFLICT_MESSAGE, RECOVERED_DRAFT_CONFLICT_MESSAGE]) {
      renderReviewBar(bar, { conflicted: true, hunks: 2, readOnly: false, message: text });
      expect(bar.classList.contains("is-review")).toBe(false);
      expect(message.textContent).toBe(text);
      expect(button("reload").hidden).toBe(false);
      for (const id of ["previous-change", "next-change", "save-review", "revert-review"]) expect(button(id).hidden).toBe(true);
      expect([...bar.querySelectorAll<HTMLElement>(".wm-review-navigation, .wm-review-actions")].every(node => node.hidden)).toBe(true);
    }
    renderReviewBar(bar, { conflicted: false, hunks: 1, readOnly: false });
    expect(message.textContent).toBe("1 change to review");
    expect(button("revert-review").disabled).toBe(false);
    expect(button("save-review").hidden).toBe(false);
    renderReviewBar(bar, { conflicted: false, hunks: 0, readOnly: false });
    expect(bar.hidden).toBe(true);
  } finally { dom.window.close(); }
});
