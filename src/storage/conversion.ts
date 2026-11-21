import { Database } from "bun:sqlite";
import { statSync } from "node:fs";
import { join } from "node:path";
import { profileCommandPrefix, type TetherConfig } from "../server/config";
import { runtimeRoot } from "../runtime-paths";
import { STORE_FORMAT } from "./schema";

const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

/** The one command that runs the conversion script, for this install. */
export function conversionCommand(target: { config: TetherConfig } | { backup: string }): string {
  const root = runtimeRoot();
  const runner = process.env.TETHER_INSTALL_ROOT
    ? `${quote(join(root, "runtime/bun"))} ${quote(join(root, "lib/convert-store.js"))}`
    : `bun ${quote(join(root, "scripts/convert-store.ts"))}`;
  return "config" in target
    ? `${profileCommandPrefix(target.config)}${runner} --config ${quote(target.config.configDir)}`
    : `${runner} --backup ${quote(target.backup)} --output ${quote(`${target.backup}-converted`)}`;
}

/** Data in an earlier format is refused; the new code reads only the current one. */
export class StoreNeedsConversionError extends Error {
  readonly code = "store_needs_conversion";
  readonly status = 409;
  readonly details = { outcome: "not_applied" as const };
  constructor(target: { config: TetherConfig } | { backup: string }) {
    super("config" in target
      ? `This Tether data comes from an earlier version and needs a one-time conversion. Run:\n${conversionCommand(target)}`
      : `This backup comes from an earlier version of Tether. Convert it, then restore the converted copy:\n${conversionCommand(target)}`);
    this.name = "StoreNeedsConversionError";
  }
}

/** A store from before the rebuild (format 0, with tables) or from an earlier rebuild format. */
export function isOlderStore(db: Database): boolean {
  const { user_version } = db.query<{ user_version: number }, []>("PRAGMA user_version").get()!;
  if (user_version > 0) return user_version < STORE_FORMAT;
  return db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' LIMIT 1").get() !== null;
}

export function needsConversion(config: TetherConfig): boolean {
  const path = join(config.configDir, "tether.sqlite");
  if (!statSync(path, { throwIfNoEntry: false })) return false;
  const db = new Database(path, { readonly: true });
  try { return isOlderStore(db); }
  finally { db.close(); }
}
