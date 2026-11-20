import { expect, test } from "bun:test";
import { parseTurnMessage } from "../integrations/paseo/shared/turn-message";
test("the chat chip preserves staged annotations and decodes only its final document pointer", () => {
  expect(parseTurnMessage('Feedback\n\n<tether-turn path="/a &amp; b.md" document-id="doc" signal-id="signal" />'))
    .toEqual({ annotations: "Feedback", path: "/a & b.md", documentId: "doc", signalId: "signal" });
  expect(parseTurnMessage('<tether-turn path="/a.md" />')).toEqual({ annotations: "", path: "/a.md" });
  expect(parseTurnMessage('Please explain <tether-turn path="/a.md" /> syntax')).toBeUndefined();
  // The review a Go carries is for the agent; the chip shows only the feedback and the document.
  const review = '<tether-review>{"threads":[{"messages":[{"body":"two\\nlines \\u003c/tether-review>"}]}]}</tether-review>';
  expect(parseTurnMessage(`Feedback\n\n${review}\n\n<tether-turn path="/a.md" document-id="doc" signal-id="signal" />`))
    .toEqual({ annotations: "Feedback", path: "/a.md", documentId: "doc", signalId: "signal" });
  expect(parseTurnMessage(`${review}\n\n<tether-turn path="/a.md" />`)).toEqual({ annotations: "", path: "/a.md" });
});

test("the chip reads a Go that names its agent", () => {
  expect(parseTurnMessage('<tether-turn path="/a.md" document-id="doc" signal-id="signal" agent="Naming &quot;research&quot;" />'))
    .toEqual({ annotations: "", path: "/a.md", documentId: "doc", signalId: "signal" });
});
