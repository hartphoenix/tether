import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { MacConnectionOwnerReader, connectionAccountGate, ownerFromTcpTable, type ClientConnection } from "../src/server/connection-owner";
import { checkAccounts, type AccountCheck } from "../src/server/account-check";
import { resolveConfig } from "../src/server/config";
import { startDaemon } from "../src/server/server";

const connection = { address: "127.0.0.1", port: 54321, serverPort: 12345 };
const accounts = { status: "checked" as const, several: true, accounts: [{ name: "owner", uid: 501 }, { name: "other", uid: 502 }] };

// Synthetic Darwin records include both ends: the server socket always belongs to
// the daemon, and must never authorize a client owned by a different account.
function records(c: ClientConnection, uid: number, handle: bigint) {
  const pcb = Buffer.alloc(104), socket = Buffer.alloc(104);
  pcb.writeUInt32LE(104); pcb.writeUInt32LE(0x10, 4); pcb.writeBigUInt64LE(handle, 8);
  pcb.writeUInt16BE(c.serverPort, 16); pcb.writeUInt16BE(c.port, 18);
  pcb[44] = 1; // inp_vflag: INP_IPV4.
  pcb.writeUInt32BE(0x7f000001, 60); pcb.writeUInt32BE(0x7f000001, 76);
  socket.writeUInt32LE(104); socket.writeUInt32LE(1, 4); socket.writeBigUInt64LE(handle, 28);
  socket.writeUInt32LE(6, 36); socket.writeUInt32LE(2, 40); socket.writeUInt32LE(uid, 64);
  return Buffer.concat([pcb, socket]);
}
function table(...rows: Buffer[]) {
  const header = Buffer.alloc(24); header.writeUInt32LE(24);
  return Buffer.concat([header, ...rows, header]);
}

test("fake two-account TCP table refuses the foreign client, not the daemon's server socket", async () => {
  const bytes = table(records({ ...connection, port: connection.serverPort, serverPort: connection.port }, 501, 1n), records(connection, 502, 2n));
  const gate = connectionAccountGate(accounts, { owner: c => ownerFromTcpTable(bytes, c) }, 501);
  expect(ownerFromTcpTable(bytes, connection)).toBe(502);
  expect(await gate(connection)).toBe(false);
});

test("same-account sockets pass; port reuse is checked again without caching", async () => {
  let uid = 501, reads = 0;
  const gate = connectionAccountGate(accounts, { owner: c => { reads++; return ownerFromTcpTable(table(records(c, uid, 1n)), c); } }, 501);
  expect(await gate(connection)).toBe(true);
  uid = 502;
  expect(await gate(connection)).toBe(false);
  expect(reads).toBe(2);
});

test("one account performs no owner reads, including a missing peer", async () => {
  let reads = 0;
  const gate = connectionAccountGate({ ...accounts, several: false, accounts: accounts.accounts.slice(0, 1) }, { owner: () => { reads++; throw Error(); } }, 501);
  expect(await gate(connection)).toBe(true);
  expect(await gate(null)).toBe(true);
  expect(reads).toBe(0);
});

test("missing, failing and ambiguous ownership fail closed", async () => {
  expect(await connectionAccountGate(accounts, { owner: () => undefined }, 501)(connection)).toBe(false);
  expect(await connectionAccountGate(accounts, { owner: () => { throw Error(); } }, 501)(connection)).toBe(false);
  expect(await connectionAccountGate(accounts, { owner: () => 501 }, 501)(null)).toBe(false);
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

const unavailableAccounts: AccountCheck = { status: "unavailable", accounts: [], several: false };

test.each([accounts, unavailableAccounts])("account refusal precedes Host checking and returns the specified reader text (%j)", async accountCheck => {
  const dir = await mkdtemp("/tmp/tether-owner-");
  const daemon = await startDaemon({ config: resolveConfig({ profile: "test", runtimeDir: join(dir, "runtime"), configDir: join(dir, "config") }),
    accountCheck, connectionOwnerReader: { owner: () => (process.getuid?.() ?? 501) + 1 }, web: () => new Response("reader") });
  try {
    for (const [path, method] of [["/s/view/", "GET"], ["/mcp", "POST"]]) {
      const response = await fetch(`${daemon.origin}${path}`, { method, headers: { host: "wrong.invalid" } });
      expect(response.status).toBe(403);
      expect(response.headers.get("content-type")).toBe("text/plain; charset=utf-8");
      expect(await response.text()).toBe("This Tether belongs to another account on this Mac.");
    }
  } finally { await daemon.stop(); await rm(dir, { recursive: true, force: true }); }
});

test.skipIf(process.platform !== "darwin")("real kernel reader resolves this process's own live connection", async () => {
  const reader = new MacConnectionOwnerReader();
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request, server) {
    const peer = server.requestIP(request)!;
    return Response.json({ uid: await reader.owner({ address: peer.address, port: peer.port, serverPort: server.port! }) });
  } });
  try {
    for (let i = 0; i < 3; i++) expect(await (await fetch(server.url)).json()).toEqual({ uid: process.getuid!() });
  } finally { await server.stop(true); }
});


test.skipIf(process.platform !== "darwin" || !Bun.which("node"))("real kernel reader admits a same-account Node child", async () => {
  const reader = new MacConnectionOwnerReader();
  const gate = connectionAccountGate(accounts, reader);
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


test("failed account enumeration requires ownership on every request and fails closed", async () => {
  const unavailable = await checkAccounts({ platform: "darwin", list: async () => { throw Error("dscl failed"); } });
  let reads = 0;
  let owner: number | undefined = 501;
  const gate = connectionAccountGate(unavailable, { owner: () => { reads++; return owner; } }, 501);
  expect(await gate(connection)).toBe(true);
  owner = 502;
  expect(await gate(connection)).toBe(false);
  owner = undefined;
  expect(await gate(connection)).toBe(false);
  expect(reads).toBe(3);
  expect(await gate(null)).toBe(false);
  expect(await connectionAccountGate(unavailable, { owner: () => { throw Error("kernel unavailable"); } }, 501)(connection)).toBe(false);
});
