/** Endpoints observed by Bun, never supplied by HTTP headers. The listener is IPv4 loopback. */
export type ClientConnection = { address: string; port: number; serverPort: number };
/** The account and the process that last used the client's socket. */
export type ConnectionOwner = { uid: number; pid: number };
export interface ConnectionOwnerReader {
  owner(connection: ClientConnection): ConnectionOwner | undefined | Promise<ConnectionOwner | undefined>;
}

// Darwin's packed(4) xinpcb_n / xsocket_n records, each rounded to 8 bytes.
// Layout and UID provenance: apple-oss-distributions/xnu, bsd/netinet/in_pcblist.c,
// bsd/netinet/in_pcb.h and bsd/sys/socketvar.h. xsocket_n.so_uid comes from so_cred;
// so_last_pid, the next field, is the process that last used the socket.
export function ownerFromTcpTable(table: Buffer, connection: ClientConnection): ConnectionOwner | undefined {
  if (connection.address !== "127.0.0.1" || table.length < 48 || table.readUInt32LE(0) !== 24) return undefined;
  let candidate: bigint | undefined;
  let owner: ConnectionOwner | undefined;
  let matches = 0;
  for (let offset = 24; offset + 8 <= table.length;) {
    const length = table.readUInt32LE(offset);
    if (length === 24 && offset + length === table.length) return matches === 1 ? owner : undefined;
    if (length < 8 || offset + length > table.length) return undefined;
    const kind = table.readUInt32LE(offset + 4);
    if (kind === 0x10) { // xinpcb_n: match the CLIENT side of the complete tuple.
      if (length < 104) return undefined;
      candidate = table.readUInt16BE(offset + 18) === connection.port &&
        table.readUInt16BE(offset + 16) === connection.serverPort &&
        (table[offset + 44]! & 1) !== 0 &&
        table.readUInt32BE(offset + 60) === 0x7f000001 &&
        table.readUInt32BE(offset + 76) === 0x7f000001
        ? table.readBigUInt64LE(offset + 8) : undefined;
    } else if (kind === 1) { // xsocket_n follows its PCB; verify the handle as well.
      if (length < 104) return undefined;
      if (candidate !== undefined && candidate !== 0n &&
        table.readBigUInt64LE(offset + 28) === candidate &&
        table.readUInt32LE(offset + 36) === 6 && table.readUInt32LE(offset + 40) === 2) {
        owner = { uid: table.readUInt32LE(offset + 64), pid: table.readInt32LE(offset + 68) };
        matches++;
      }
      candidate = undefined;
    }
    offset += Math.ceil(length / 8) * 8;
  }
  return undefined; // Missing trailer or truncated/unknown layout: fail closed.
}

async function openTcpTable() {
  const { dlopen, ptr, FFIType } = await import("bun:ffi");
  const library = dlopen("/usr/lib/libSystem.B.dylib", {
    sysctlbyname: { args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.u64], returns: FFIType.i32 },
  });
  // Reuse storage, never a result. One bounded syscall per request; an oversized
  // table fails closed. The synchronous read+parse cannot overlap on this thread.
  const buffer = Buffer.alloc(8 * 1024 * 1024);
  const size = new BigUint64Array(1);
  const name = Buffer.from("net.inet.tcp.pcblist_n\0");
  return (connection: ClientConnection) => {
    size[0] = BigInt(buffer.length);
    const code = library.symbols.sysctlbyname(ptr(name), ptr(buffer), ptr(size), null, 0);
    const length = Number(size[0]);
    if (code !== 0 || length > buffer.length) return undefined;
    return ownerFromTcpTable(buffer.subarray(0, length), connection);
  };
}

export class MacConnectionOwnerReader implements ConnectionOwnerReader {
  private read?: ReturnType<typeof openTcpTable>;
  async owner(connection: ClientConnection): Promise<ConnectionOwner | undefined> {
    this.read ??= openTcpTable();
    return (await this.read)(connection);
  }
}

/** The connection's owner when it is this account, else undefined. */
export function connectionAccountGate(reader: ConnectionOwnerReader = new MacConnectionOwnerReader(), uid = process.getuid?.()) {
  return async (connection: ClientConnection | null): Promise<ConnectionOwner | undefined> => {
    if (!connection || uid === undefined) return undefined;
    try { const owner = await reader.owner(connection); return owner?.uid === uid ? owner : undefined; } catch { return undefined; }
  };
}

export function accountRefused(): Response {
  return new Response("This Tether belongs to another account on this Mac.", {
    status: 403, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
  });
}
