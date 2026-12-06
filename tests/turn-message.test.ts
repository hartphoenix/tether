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

test("the chip reads the human's request from the review the Go carries", () => {
  const review = '<tether-review>{"request":"Tighten \\u003cb> section 2\\nplease","threads":[]}</tether-review>';
  expect(parseTurnMessage(`${review}\n\n<tether-turn path="/a.md" document-id="doc" signal-id="signal" />`))
    .toEqual({ annotations: "", path: "/a.md", documentId: "doc", signalId: "signal", requests: ["Tighten <b> section 2\nplease"] });
  // Requests carried from Gos the agent didn't receive come first.
  expect(parseTurnMessage('<tether-review>{"request":["earlier","later"]}</tether-review>\n\n<tether-turn path="/a.md" />')).toEqual({ annotations: "", path: "/a.md", requests: ["earlier", "later"] });
  expect(parseTurnMessage('<tether-review>{"threads":[]}</tether-review>\n\n<tether-turn path="/a.md" />')).toEqual({ annotations: "", path: "/a.md" });
  expect(parseTurnMessage('<tether-review>not json</tether-review>\n\n<tether-turn path="/a.md" />')).toEqual({ annotations: "", path: "/a.md" });
});

test("a Go carries its document's title for the chat; one from an older Tether has none", () => {
  expect(parseTurnMessage('<tether-turn path="/a.md" document-id="doc" signal-id="signal" agent="Sol" title="Design &amp; &quot;plan&quot;" />'))
    .toEqual({ annotations: "", path: "/a.md", documentId: "doc", signalId: "signal", title: 'Design & "plan"' });
  expect(parseTurnMessage('<tether-turn path="/a.md" document-id="doc" signal-id="signal" agent="Sol" />')?.title).toBeUndefined();
});
