import { afterEach, expect, test } from "bun:test";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describeError, errorFacts, CONNECTION_FIX, CONNECTION_MESSAGE, FOLIO_UNAVAILABLE_FIX, FOLIO_UNAVAILABLE_MESSAGE, UNREACHABLE_CODE } from "../src/shared/errors";
import { startDaemon } from "../src/server/server";
import { resolveConfig } from "../src/server/config";
import { controlRequest } from "../src/server/lifecycle";
import { openReader } from "./reader-launch";

const directories: string[] = [];
afterEach(async () => { for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true }); });

test("errors say whether the change applied and whether a retry is safe", () => {
  expect(errorFacts(404, undefined)).toEqual({ outcome: "not_applied", retrySafe: true });
  expect(errorFacts(500, undefined)).toEqual({ outcome: "outcome_unknown", retrySafe: false });
  expect(errorFacts(500, undefined, { replayable: true })).toEqual({ outcome: "outcome_unknown", retrySafe: true });
  expect(errorFacts(500, { outcome: "outcome_unknown" }, { read: true })).toEqual({ outcome: "not_applied", retrySafe: true });
  expect(errorFacts(0, undefined)).toEqual({ outcome: "outcome_unknown", retrySafe: false });
  expect(errorFacts(409, { outcome: "outcome_unknown", retrySafe: false })).toEqual({ outcome: "outcome_unknown", retrySafe: false });
  expect(errorFacts(201, { outcome: "partially_applied" })).toEqual({ outcome: "partially_applied", retrySafe: false });
});

test("only an unreachable service reads as a lost connection", () => {
  expect(describeError({ code: UNREACHABLE_CODE })).toMatchObject({ category: "connection", message: CONNECTION_MESSAGE });
  expect(describeError({ status: 404, code: "file_missing" })).toMatchObject({ category: "file", actions: ["retry", "show-in-folder"] });
  // Permission on the file is a file problem, not the view losing access.
  expect(describeError({ status: 403, code: "file_access_denied" }).category).toBe("file");
  expect(describeError({ status: 401, code: "session_expired" }).category).toBe("access");
  expect(describeError({ status: 500, code: "internal_error", message: "boom" })).toMatchObject({ category: "unexpected", detail: "boom", actions: ["reload"] });
  expect(describeError({ status: 503, code: "storage_unavailable" }).category).toBe("unexpected");
  // A gateway in front of Tether answers without Tether's code while the service is down.
  for (const status of [502, 503, 504]) expect(describeError({ status, message: "Bad Gateway" }).category).toBe("connection");
  expect(describeError({ status: 500, message: "boom" }).category).toBe("unexpected");
  expect(describeError({ status: 503, code: "service_stopping" }, "folio").message).toBe(CONNECTION_MESSAGE);
  // The Folio's list failure is in plain words with what to do, and names no internal cause.
  const folio = describeError({ status: 500, code: "internal_error", message: "boom" }, "folio");
  expect(folio).toMatchObject({ message: FOLIO_UNAVAILABLE_MESSAGE, fix: FOLIO_UNAVAILABLE_FIX, actions: ["retry"] });
  expect(folio.detail).toBeUndefined();
  expect(describeError({ code: UNREACHABLE_CODE }).fix).toBe(CONNECTION_FIX);
});

async function service() {
  const directory = await mkdtemp("/tmp/tether-errors-"); directories.push(directory);
  const path = join(directory, "document.md"); await writeFile(path, "# Errors\n");
  const config = resolveConfig({ profile: "errors-test", runtimeDir: join(directory, "runtime"), configDir: join(directory, "config") });
  const daemon = await startDaemon({ config, keepAlive: true });
  return { directory, path, config, daemon };
}

test("a file the reader can't read reaches it with cause, outcome and retry safety", async () => {
  const { path, daemon } = await service();
  try {
    const grant = await daemon.service.open(path);
    const { base, cookie } = await openReader(daemon, grant.documentId);
    const get = async (route: string) => { const response = await fetch(base + route, { headers: { cookie } }); return { status: response.status, body: await response.json() as any }; };
    await rm(path);
    expect(await get("api/bootstrap")).toMatchObject({ status: 404, body: { error: { code: "file_missing", details: { outcome: "not_applied", retrySafe: true } } } });
    await writeFile(path, "# Back\n"); await chmod(path, 0);
    // Root reads a file whatever its permissions, as when the suite runs in a container.
    if (process.getuid!() !== 0) {
      const denied = await get("api/file");
      expect(denied).toMatchObject({ status: 403, body: { error: { code: "file_access_denied", details: { outcome: "not_applied", retrySafe: true } } } });
      expect(describeError({ status: denied.status, code: denied.body.error.code }).category).toBe("file");
    }
    await chmod(path, 0o644);
    expect((await get("api/bootstrap")).body.document.body).toBe("# Back\n");
  } finally { await daemon.stop(); }
});

test("the CLI's errors carry the service's outcome and retry safety", async () => {
  const { path, config, daemon } = await service();
  try {
    await expect(controlRequest(config, "/control/document/read", { path: join(path, "..", "absent.md") }, { start: false }))
      .rejects.toMatchObject({ details: { outcome: "not_applied", retrySafe: true } });
  } finally { await daemon.stop(); }
});
