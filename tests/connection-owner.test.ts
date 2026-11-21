import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { MacConnectionOwnerReader, connectionAccountGate, ownerFromTcpTable, type ClientConnection } from "../src/server/connection-owner";
import { checkAccounts } from "../src/server/account-check";
import { resolveConfig } from "../src/server/config";
import { startDaemon } from "../src/server/server";

const connection = { address: "127.0.0.1", port: 54321, serverPort: 12345 };

// Synthetic Darwin records include both ends: the server socket always belongs to
// the daemon, and must never authorize a client owned by a different account.
function records(c: ClientConnection, uid: number, handle: bigint, pid = 4242) {
  const pcb = Buffer.alloc(104), socket = Buffer.alloc(104);
  pcb.writeUInt32LE(104); pcb.writeUInt32LE(0x10, 4); pcb.writeBigUInt64LE(handle, 8);
  pcb.writeUInt16BE(c.serverPort, 16); pcb.writeUInt16BE(c.port, 18);
  pcb[44] = 1; // inp_vflag: INP_IPV4.
  pcb.writeUInt32BE(0x7f000001, 60); pcb.writeUInt32BE(0x7f000001, 76);
  socket.writeUInt32LE(104); socket.writeUInt32LE(1, 4); socket.writeBigUInt64LE(handle, 28);
  socket.writeUInt32LE(6, 36); socket.writeUInt32LE(2, 40); socket.writeUInt32LE(uid, 64); socket.writeInt32LE(pid, 68);
  return Buffer.concat([pcb, socket]);
}
function table(...rows: Buffer[]) {
  const header = Buffer.alloc(24); header.writeUInt32LE(24);
  return Buffer.concat([header, ...rows, header]);
}

test.each([502, 248, 0])("fake TCP table refuses foreign UID %i, not the daemon's server socket", async uid => {
  const bytes = table(records({ ...connection, port: connection.serverPort, serverPort: connection.port }, 501, 1n), records(connection, uid, 2n));
  const gate = connectionAccountGate({ owner: c => ownerFromTcpTable(bytes, c) }, 501);
  expect(ownerFromTcpTable(bytes, connection)).toEqual({ uid, pid: 4242 });
  expect(await gate(connection)).toBeUndefined();
});

test("same-account sockets pass; port reuse is checked again without caching", async () => {
  let uid = 501, reads = 0;
  const gate = connectionAccountGate({ owner: c => { reads++; return ownerFromTcpTable(table(records(c, uid, 1n)), c); } }, 501);
  expect(await gate(connection)).toEqual({ uid: 501, pid: 4242 });
  uid = 502;
  expect(await gate(connection)).toBeUndefined();
  expect(reads).toBe(2);
});

test("missing, failing and ambiguous ownership fail closed", async () => {
  expect(await connectionAccountGate({ owner: () => undefined }, 501)(connection)).toBeUndefined();
  expect(await connectionAccountGate({ owner: () => { throw Error(); } }, 501)(connection)).toBeUndefined();
  expect(await connectionAccountGate({ owner: () => ({ uid: 501, pid: 1 }) }, 501)(null)).toBeUndefined();
  expect(ownerFromTcpTable(table(records(connection, 501, 1n), records(connection, 502, 2n)), connection)).toBeUndefined();
  const valid = table(records(connection, 501, 1n));
  expect(ownerFromTcpTable(valid.subarray(0, valid.length - 1), connection)).toBeUndefined();
  const badLength = Buffer.from(valid); badLength.writeUInt32LE(0, 24);
  expect(ownerFromTcpTable(badLength, connection)).toBeUndefined();
  const badHandle = Buffer.from(valid); badHandle.writeBigUInt64LE(9n, 24 + 104 + 28);
  expect(ownerFromTcpTable(badHandle, connection)).toBeUndefined();
  expect(ownerFromTcpTable(valid, { ...connection, serverPort: 80 })).toBeUndefined();
  expect(ownerFromTcpTable(valid, { ...connection, address: "127.0.0.2" })).toBeUndefined();
});

// A test run as root (as in a container) has no foreign UID 0.
test.each([502, 248, 0].filter(uid => uid !== process.getuid!()))("one-human-account Mac refuses foreign UID %i before Host checking", async uid => {
  // Legacy one-account metadata must not disable the check, even if supplied by a caller.
  const accountCheck = { ...checkAccounts({ platform: "darwin" }), accounts: [{ name: "owner", uid: 501 }], several: false };
  const dir = await mkdtemp("/tmp/tether-owner-");
  const daemon = await startDaemon({ config: resolveConfig({ profile: "test", runtimeDir: join(dir, "runtime"), configDir: join(dir, "config") }),
    accountCheck, connectionOwnerReader: { owner: c => ownerFromTcpTable(table(records(c, uid, 1n)), c) }, web: () => new Response("reader") });
  try {
    for (const [path, method] of [["/s/view/", "GET"], ["/control/status", "GET"], ["/mcp", "POST"]]) {
      const response = await fetch(`${daemon.origin}${path}`, { method, headers: { host: "wrong.invalid" } });
      expect(response.status).toBe(403);
      expect(response.headers.get("content-type")).toBe("text/plain; charset=utf-8");
      expect(await response.text()).toBe("This Tether belongs to another account on this Mac.");
    }
  } finally { await daemon.stop(); await rm(dir, { recursive: true, force: true }); }
});

test.skipIf(process.platform !== "darwin")("real kernel reader resolves this process's own live connection, account and process", async () => {
  const reader = new MacConnectionOwnerReader();
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request, server) {
    const peer = server.requestIP(request)!;
    return Response.json(await reader.owner({ address: peer.address, port: peer.port, serverPort: server.port! }));
  } });
  try {
    for (let i = 0; i < 3; i++) expect(await (await fetch(server.url)).json()).toEqual({ uid: process.getuid!(), pid: process.pid });
  } finally { await server.stop(true); }
});


test.skipIf(process.platform !== "darwin" || !Bun.which("node"))("real kernel reader admits a same-account Node child", async () => {
  const reader = new MacConnectionOwnerReader();
  const gate = connectionAccountGate(reader);
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request, server) {
    const peer = server.requestIP(request)!;
    const allowed = await gate({ address: peer.address, port: peer.port, serverPort: server.port! });
    return new Response("", { status: allowed ? 200 : 403 });
  } });
  try {
    const child = Bun.spawn([Bun.which("node")!, "-e",
      "fetch(process.argv[1]).then(async r => { await r.text(); process.exit(r.status === 200 ? 0 : 1); }).catch(() => process.exit(2));",
      server.url.href], { stdin: "ignore", stdout: "ignore", stderr: "ignore", timeout: 5000 });
    expect(await child.exited).toBe(0);
  } finally { await server.stop(true); }
});
