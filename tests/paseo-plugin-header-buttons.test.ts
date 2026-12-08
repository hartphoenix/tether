import { expect, mock, test } from "bun:test";
import { acceptBatch } from "../integrations/paseo/client/state";
import { Hub, type HubOptions, type WaitBatch } from "../integrations/paseo/server/hub";

const folioIcon = () => null, documentIcon = () => null;
mock.module("../integrations/paseo/client/theme-mark", () => ({ ThemeMark: folioIcon, DocumentNoticeIcon: documentIcon }));
mock.module("../integrations/paseo/client/web", () => ({ isDesktop: () => true }));
// The plugin has its own typecheck; keep its native UI types out of the root check.
const headerModule = "../integrations/paseo/client/header-buttons";
const { startHeaderButtons } = await import(headerModule) as { startHeaderButtons(client: unknown): () => void };

test("acknowledging an existing reader clears the staged button and its next click opens Folio", async () => {
  const path = "/docs/existing.md", documentId = crypto.randomUUID();
  let intents: unknown[] = [{ id: "notice", seq: 1, path, kind: "document", origin: "agent", target: { workspaceId: "ws" }, expiresAt: Date.now() + 30_000 }];
  const hub = new Hub({
    connection: { generation: "header-test", tetherPath: "", profile: "test" },
    tether: {
      on: () => () => {}, start: () => true, reconnect: () => false,
      request: async (route: string) => route === "/control/folio/list" ? { files: [{ path, id: documentId, openedAt: 1 }] } : {},
    } as unknown as HubOptions["tether"],
  });
  // As the service sends it: every pending intent, and the newest sequence number issued.
  const batch = (cursor: number) => ({ cursor, folio: 0, intents, instanceId: "header-test" }) as WaitBatch;
  await hub.absorb(batch(1));
  acceptBatch(await hub.pump(-1, false));
  let button!: { label?: string; title: string; icon: unknown; behavior: { onPress(): void } };
  const panels: unknown[] = [], requests: unknown[] = [];
  const stop = startHeaderButtons({
    paseo: { workspaces: { list: async () => ({ subscription: {
      subscribe: (handlers: { snapshot(value: unknown): void }) => handlers.snapshot({ entries: [{ id: "ws" }] }),
      release: async () => {},
    } }) } },
    addHeaderButton: (registration: { button: typeof button }) => {
      button = registration.button;
      return { update: (next: typeof button) => { button = next; }, remove: () => {} };
    },
    openPanel: (...args: unknown[]) => panels.push(args),
    rpc: async (...args: unknown[]) => { requests.push(args); },
  });
  try {
    await Promise.resolve();
    expect(button.label).toBe("existing");
    expect(button.icon).toBe(documentIcon);
    button.behavior.onPress();
    expect(requests).toHaveLength(1);
    expect(panels).toEqual([]);
    // The existing reader accepts the launch without loading a new session or updating openedAt.
    intents = [{ id: "launch", seq: 2, path, documentId, url: "http://127.0.0.1:1234/s/view-test/", kind: "document", origin: "user", target: { workspaceId: "ws" }, expiresAt: Date.now() + 30_000 }];
    await hub.absorb(batch(2));
    await hub.ack(["launch"]);
    acceptBatch(await hub.pump(-1, false));
    expect(button.label).toBeUndefined();
    expect(button.title).toBe("Tether Folio");
    expect(button.icon).toBe(folioIcon);
    button.behavior.onPress();
    expect(panels).toEqual([["folio", { workspaceId: "ws", location: "explorer" }]]);
    expect(requests).toHaveLength(1);
  } finally { stop(); hub.stop(); }
});
