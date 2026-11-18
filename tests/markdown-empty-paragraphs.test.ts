import { expect, test } from "bun:test";
import { Schema } from "@milkdown/kit/prose/model";
import { renderedTextProjection } from "../src/core/annotation-ledger";
import { remarkEmptyParagraphs } from "../src/core/markdown-empty-paragraphs";
import { markdownProjectionDetails } from "../src/server/quote-anchor";

test("serialized empty paragraphs keep consecutive image offsets aligned with the live editor", () => {
  const schema = new Schema({ nodes: {
    doc: { content: "block+" },
    paragraph: { group: "block", content: "inline*" },
    "image-block": { group: "block", atom: true },
    text: { group: "inline" },
  } });
  const doc = schema.node("doc", null, [schema.node("image-block"), schema.node("paragraph"), schema.node("paragraph"), schema.node("image-block")]);
  const projection = renderedTextProjection(doc).projection;
  for (const br of ["<br />", "<br>", "<br >", "<br/>"]) {
    const body = `![A](a.png)\n\n${br}\n\n${br}\n\n![B](b.png)\n`;
    for (const wrapped of [body, body.split("\n").map(line => `> ${line}`).join("\n"), "- " + body.replaceAll("\n", "\n  ")]) {
      const details = markdownProjectionDetails(wrapped);
      expect(details.projection).toBe(projection);
      expect(details.blocks.map(block => [block.source, block.start, block.end])).toEqual([["a.png", 0, 1], ["b.png", 4, 5]]);
    }
  }
});

test("empty-paragraph normalization leaves code and inline HTML unchanged", () => {
  const tree = { type: "root", children: [
    { type: "code", value: "<br />" },
    { type: "paragraph", children: [{ type: "text", value: "A" }, { type: "html", value: "<br />" }, { type: "text", value: "B" }] },
    { type: "html", value: "<div><br /></div>" },
  ] };
  const original = structuredClone(tree);
  remarkEmptyParagraphs()(tree);
  expect(tree).toEqual(original);
  expect(markdownProjectionDetails("```html\n<br />\n```\n\nA<br />B\n").projection).toBe("<br />\nAB");
});

test("table cell HTML breaks project as editor hard breaks", () => {
  const schema = new Schema({ nodes: {
    doc: { content: "block+" },
    paragraph: { group: "block", content: "inline*" },
    table: { group: "block", content: "table_row+" },
    table_row: { content: "table_cell+" },
    table_cell: { content: "paragraph" },
    hardbreak: { group: "inline", inline: true },
    text: { group: "inline" },
  } });
  const cell = (...content: ReturnType<typeof schema.node>[]) =>
    schema.node("table_cell", null, schema.node("paragraph", null, content));
  const doc = schema.node("doc", null, schema.node("table", null, [
    schema.node("table_row", null, cell(schema.text("A"))),
    schema.node("table_row", null, cell(schema.text("one"), schema.node("hardbreak"), schema.text("two"))),
  ]));
  const projection = renderedTextProjection(doc).projection;
  for (const br of ["<br />", "<br>", "<br >", "<br/>"]) {
    expect(markdownProjectionDetails(`| A |\n| - |\n| one${br}two |\n`).projection).toBe(projection);
  }
});
