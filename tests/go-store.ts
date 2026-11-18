import type { Database } from "bun:sqlite";
import { PrivateStore } from "../src/storage/private-store";

/** A private store holding the documents a Go test registers agents on. Registrations refer to them by ID. */
export function goDatabase(documents: Array<[id: string, path: string, machineId: string]>): Database {
  const store = new PrivateStore();
  const insert = store.db.query("INSERT INTO documents(id,path,machine_id,added_at,opened_at) VALUES (?,?,?,0,0)");
  for (const [id, path, machineId] of documents) insert.run(id, path, machineId);
  return store.db;
}
