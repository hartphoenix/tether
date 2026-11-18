import { expect, test } from "bun:test";
import { roundTrip } from "./editor-dom";

test("T1a preserves the image description", async () => {
  const input = "![Go-docs menu wireframes](wireframe.png)\n";
  expect(await roundTrip(input)).toBe(input);
});

test("T1b preserves an empty image description", async () => {
  const input = "![](plain.png)\n";
  expect(await roundTrip(input)).toBe(input);
});

test("T1c preserves a saved image ratio", async () => {
  const input = "![1.50](scaled.png)\n";
  expect(await roundTrip(input)).toBe(input);
});

test("T2a preserves a table cell break across saves", async () => {
  const input = "| A | B |\n| - | - |\n| one<br>two | x |\n";
  const output = await roundTrip(input);
  expect(output).toContain("| one<br>two | x |");
  expect(await roundTrip(output)).toBe(output);
});

test("T2b writes a table cell break as <br>", async () => {
  const input = "| A | B |\n| - | - |\n| one<br />two | x |\n";
  expect(await roundTrip(input)).toContain("| one<br>two | x |");
});

test("T3 preserves escaped backticks before inline code", async () => {
  const input = 'Print "keep \\`tether \\` running". `next`\n';
  expect(await roundTrip(input)).toBe(input);
});

test("T3b preserves escaped backticks", async () => {
  const input = 'Print "keep \\`tether \\` running".\n';
  expect(await roundTrip(input)).toBe(input);
});

test("T4 writes no content into an empty table cell", async () => {
  const input = "| A | B |\n| - | - |\n| x |  |\n";
  const output = await roundTrip(input);
  expect(output).not.toContain("<br");
  expect(output.split("\n")[2]).toMatch(/^\| x \|\s*\|$/);
});

test("S1 writes dash bullets", async () => {
  const input = "* one\n* two\n";
  expect(await roundTrip(input)).toBe("- one\n- two\n");
});

test("S2 writes a dash rule", async () => {
  const input = "a\n\n***\n\nb\n";
  expect(await roundTrip(input)).toBe("a\n\n---\n\nb\n");
});

test("S3 writes tables without aligning pipes", async () => {
  const input = "| Name  | B |\n| ----- | - |\n| x     | y |\n";
  const output = await roundTrip(input);
  expect(output).toContain("| Name | B |");
  expect(output).toContain("| x | y |");
});

test("E1 preserves an escaped dollar", async () => {
  const input = "Costs \\$5.\n";
  expect(await roundTrip(input)).toBe(input);
});
