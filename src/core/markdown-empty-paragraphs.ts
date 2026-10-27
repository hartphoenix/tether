type MarkdownNode = { type: string; value?: string; children?: MarkdownNode[] };

/** Milkdown serializes interior empty paragraphs as standalone HTML breaks.
 * Restore the paragraph before either the editor or server projects its text.
 * Inline HTML breaks and code containing HTML retain their existing behavior.
 */
export function remarkEmptyParagraphs() {
  return function visit(node: MarkdownNode): void {
    for (const child of node.children ?? []) {
      if (["root", "blockquote", "listItem"].includes(node.type)
        && child.type === "html" && ["<br />", "<br>", "<br >", "<br/>"].includes(child.value?.trim() ?? "")) {
        child.type = "paragraph";
        child.children = [];
        delete child.value;
      }
      visit(child);
    }
  };
}
