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
