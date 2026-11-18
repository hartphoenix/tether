type MarkdownNode = { type: string; value?: string; children?: MarkdownNode[] };

/** Milkdown drops two kinds of HTML break on load. Restore them before the editor
 * or the service projects the text: an interior empty paragraph, saved as a
 * standalone break, and a line break inside a table cell.
 * Other inline HTML breaks and code containing HTML keep their existing behavior.
 */
export function remarkEmptyParagraphs() {
  function visit(node: MarkdownNode, inTableCell: boolean): void {
    const tableCell = inTableCell || node.type === "tableCell";
    const standalone = ["root", "blockquote", "listItem"].includes(node.type);
    node.children?.forEach((child, index, children) => {
      if (child.type === "html" && ["<br />", "<br>", "<br >", "<br/>"].includes(child.value?.trim() ?? "")) {
        if (tableCell) {
          children[index] = { type: "break" };
          return;
        }
        if (standalone) {
          child.type = "paragraph";
          child.children = [];
          delete child.value;
        }
      }
      visit(child, tableCell);
    });
  }

  return (tree: MarkdownNode): void => visit(tree, false);
}
