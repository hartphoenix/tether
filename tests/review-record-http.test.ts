import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { bodyRevision } from "../src/core/index";
import { resolveConfig } from "../src/server/config";
import { createDaemon } from "../src/server/server";
import { openReader } from "./reader-launch";

test("the review record: the last read, seen marks over it, the human's saves, and each view's drawer", async () => {
  const directory = await mkdtemp("/tmp/tether-review-record-"), path = join(directory, "doc.md");
  await writeFile(path, "One.\n");
  const config = resolveConfig({ profile: "test", runtimeDir: join(directory, "runtime"), configDir: join(directory, "config") });
  const daemon = createDaemon({ config, startupGraceMs: 600_000 });
  await daemon.ready;
  try {
    const { documentId } = await daemon.service.open(path);
    const view = async () => {
      const { cookie, base } = await openReader(daemon, documentId);
      return async (route: string, body?: unknown, method = body ? "POST" : "GET") => {
        const response = await fetch(new URL(route, base), { method, headers: { cookie, origin: daemon.origin, "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
        return { status: response.status, body: await response.json() as any };
      };
    };
    const first = await view(), second = await view();

    // Nothing read yet: the record is empty, and a save with nothing pending becomes the last read.
    let boot = (await first("api/bootstrap")).body;
    expect(boot.review).toEqual({ lastRead: null, marks: [] });
    expect(boot.drawer).toBeNull();
    const saved = (await first("api/file", { content: "One, edited.\n", baseline: "One.\n", expectedBodyRevision: bodyRevision("One.\n"), expectedLocationVersion: 1 }, "PUT")).body;
    expect((await first("api/review")).body.lastRead).toEqual({ bodyRevision: saved.bodyRevision, body: "One, edited.\n" });

    // Someone else changes the file: a review is pending, and marks are stored over the last read.
    await writeFile(path, "One, edited.\n\nTwo.\n");
    await daemon.service.read(documentId);
    expect((await second("api/review", { bodyRevision: saved.bodyRevision, marks: [{ stepType: "replace" }] }, "PUT")).body).toEqual({ saved: true });
    expect((await first("api/review")).body.marks).toEqual([{ stepType: "replace" }]);
    expect((await first("api/review", { bodyRevision: bodyRevision("One.\n"), marks: [] }, "PUT")).status).toBe(409);

    // His save during the pending review doesn't move the last read, so the review stays.
    const during = (await first("api/file", { content: "One, edited.\n\nTwo.\n\nThree.\n", baseline: "One, edited.\n\nTwo.\n", expectedBodyRevision: bodyRevision("One, edited.\n\nTwo.\n"), expectedLocationVersion: 1 }, "PUT")).body;
    expect((await first("api/review")).body.lastRead.bodyRevision).toBe(saved.bodyRevision);

    // Finishing the review records the current version as read, and the marks go with the old last read.
    expect((await second("api/reviewed", { bodyRevision: during.bodyRevision })).body).toEqual({ saved: true });
    expect((await first("api/review")).body).toEqual({ lastRead: { bodyRevision: during.bodyRevision, body: "One, edited.\n\nTwo.\n\nThree.\n" }, marks: [] });

    // Each view keeps its own drawer.
    expect((await first("api/position", { scroll: 12, drawer: { open: true, scroll: 40, thread: "a-thread" } })).body).toEqual({ saved: true });
    expect((await first("api/position", { scroll: 12, drawer: { open: "yes", scroll: 40, thread: null } })).status).toBe(400);
    boot = (await first("api/bootstrap")).body;
    expect(boot.drawer).toEqual({ open: true, scroll: 40, thread: "a-thread" });
    expect((await second("api/bootstrap")).body.drawer).toBeNull();
  } finally { await daemon.stop(); await rm(directory, { recursive: true, force: true }); }
});

test("the version a reader was served is kept until it is recorded as read, even when a change lands first", async () => {
  const directory = await mkdtemp("/tmp/tether-review-served-"), path = join(directory, "doc.md");
  await writeFile(path, "First.\n");
  const config = resolveConfig({ profile: "test", runtimeDir: join(directory, "runtime"), configDir: join(directory, "config") });
  const daemon = createDaemon({ config, startupGraceMs: 600_000 });
  await daemon.ready;
  try {
    const { documentId } = await daemon.service.open(path);
    const { cookie, base } = await openReader(daemon, documentId);
    const api = async (route: string, body?: unknown) => (await fetch(new URL(route, base), { method: body ? "POST" : "GET", headers: { cookie, origin: daemon.origin, "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) })).json() as Promise<any>;
    const served = (await api("api/bootstrap")).document.bodyRevision;
    expect((await api("api/review")).lastRead).toBeNull();
    // A change is recorded before the reader says it read what it was served.
    await writeFile(path, "First.\n\nSecond.\n");
    await daemon.service.read(documentId);
    expect(await api("api/reviewed", { bodyRevision: served })).toEqual({ saved: true });
    expect((await api("api/review")).lastRead.bodyRevision).toBe(served);
    // Once read, the pin is gone: nothing else holds the served version.
    expect(daemon.service.store.db.query("SELECT COUNT(*) AS n FROM reader_served").get()).toEqual({ n: 0 });

    // A later serve on the same view doesn't release an earlier pin.
    const other = join(directory, "other.md");
    await writeFile(other, "One.\n");
    const second = await daemon.service.open(other), view = await openReader(daemon, second.documentId);
    const call = async (route: string, body?: unknown) => (await fetch(new URL(route, view.base), { method: body ? "POST" : "GET", headers: { cookie: view.cookie, origin: daemon.origin, "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) })).json() as Promise<any>;
    const v1 = (await call("api/bootstrap")).document.bodyRevision;
    // Eight later serves of the same view, V2 to V9, then a change recorded with no reader.
    let body = "One.\n";
    for (let n = 2; n <= 9; n++) {
      body += `\nLine ${n}.\n`;
      await writeFile(other, body);
      expect((await call("api/file")).bodyRevision).not.toBe(v1);
    }
    await writeFile(other, body + "\nUnserved.\n");
    await daemon.service.read(second.documentId);
    expect(await call("api/reviewed", { bodyRevision: v1 })).toEqual({ saved: true });
    expect((await call("api/review")).lastRead.bodyRevision).toBe(v1);
  } finally { await daemon.stop(); await rm(directory, { recursive: true, force: true }); }
});
