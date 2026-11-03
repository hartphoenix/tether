import { expect, test } from "bun:test";
import { JSDOM } from "jsdom";
import { renderRelaunchNotice } from "../src/web/relaunch-notice";
import { cmuxReconnectMessage } from "../src/hosts/cmux-bridge";

test("cmux reconnect asks for a terminal and restores focus after dismissal", () => {
  const dom = new JSDOM('<button id="source">Open</button><div id="notice"></div>');
  const doc = dom.window.document;
  Object.defineProperty(dom.window.HTMLDialogElement.prototype, "showModal", { value: function(this: HTMLDialogElement) { this.open = true; } });
  const source = doc.querySelector<HTMLButtonElement>("#source")!; source.focus();
  const notice = doc.querySelector<HTMLElement>("#notice")!;
  expect(renderRelaunchNotice(notice, "Opening…")).toBe(false);
  expect(renderRelaunchNotice(notice, cmuxReconnectMessage("tether cmux attach"))).toBe(true);
  const dialog = doc.querySelector<HTMLDialogElement>("dialog")!;
  expect(dialog.open).toBe(true);
  expect(dialog.textContent).toContain("Open a cmux terminal");
  expect(dialog.querySelector("code")).toBeNull();
  expect(renderRelaunchNotice(notice, cmuxReconnectMessage("tether cmux attach"))).toBe(true);
  expect(doc.querySelectorAll("dialog")).toHaveLength(1);
  dialog.querySelector("button")!.click();
  expect(doc.querySelector("dialog")).toBeNull(); expect(doc.activeElement).toBe(source);
  dom.window.close();
});
