import { Database } from "bun:sqlite";
import { statSync } from "node:fs";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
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

/** Why the conversion at a start failed, and the backup it made first, if it got that far. */
export type ConversionFailure = { reason: string; backup: string | null; /** False when the store may not be as it was. */ intact?: boolean };

/** Data in an earlier format is refused; the new code reads only the current one. Starting the service converts it. */
export class StoreNeedsConversionError extends Error {
  readonly code = "store_needs_conversion";
  readonly status = 409;
  readonly details = { outcome: "not_applied" as const };
  constructor(target: { config: TetherConfig; failure?: ConversionFailure } | { backup: string }) {
    const failure = "config" in target ? target.failure : undefined;
    super(!("config" in target)
      ? `This backup comes from an earlier version of Tether. Convert it, then restore the converted copy:\n${conversionCommand(target)}`
      : failure
        ? `This Tether data comes from an earlier version, and converting it failed, so Tether didn't start. ${failure.reason}${failure.intact === false || failure.reason.includes("Nothing was replaced") ? "" : " Nothing was replaced."}${failure.backup ? ` The backup made before converting is in ${failure.backup}.` : ""} To convert it by hand, run:\n${conversionCommand(target)}`
        : `This Tether data comes from an earlier version and needs a one-time conversion. Starting Tether converts it; to convert it by hand, run:\n${conversionCommand(target)}`);
    this.name = "StoreNeedsConversionError";
  }
}

/** A store from before the rebuild (format 0, with tables) or from an earlier rebuild format. */
export function isOlderStore(db: Database): boolean {
  const { user_version } = db.query<{ user_version: number }, []>("PRAGMA user_version").get()!;
  if (user_version > 0) return user_version < STORE_FORMAT;
  return db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' LIMIT 1").get() !== null;
}

/** The format of a store that needs conversion (0: from before the rebuild, a published 0.1 release), or null. */
export function olderStoreFormat(config: TetherConfig, options: { readWrite?: boolean } = {}): number | null {
  const path = join(config.configDir, "tether.sqlite");
  if (!statSync(path, { throwIfNoEntry: false })) return null;
  const db = new Database(path, options.readWrite ? { readwrite: true } : { readonly: true });
  try { return isOlderStore(db) ? db.query<{ user_version: number }, []>("PRAGMA user_version").get()!.user_version : null; }
  finally { db.close(); }
}

export function needsConversion(config: TetherConfig): boolean {
  return olderStoreFormat(config) !== null;
}

/** A step of the setup after a conversion that failed: adding the plugin to an agent host, or reloading it in a running Paseo. */
export type SetupFailure = { host: "claude" | "codex" | "paseo"; message: string };

/** What a start did with an older store. `converted` waits for the setup that follows; `done` holds the report, and
 * the failures the reader shows until the user dismisses them. */
export type StoreUpgrade =
  /** Written before the backup: a start that finds it was stopped while converting. */
  | { state: "converting"; at: string; setup: boolean }
  | { state: "converted"; at: string; backup: string; setup: boolean; notes?: string[] }
  | { state: "failed"; at: string } & ConversionFailure
  | { state: "done"; at: string; backup: string; report: string[]; failures?: SetupFailure[]; dismissed?: boolean };

const upgradePath = (config: TetherConfig) => join(config.configDir, "conversion.json");

export async function readStoreUpgrade(config: TetherConfig): Promise<StoreUpgrade | null> {
  try { return JSON.parse(await readFile(upgradePath(config), "utf8")); }
  catch (cause) { if ((cause as NodeJS.ErrnoException).code === "ENOENT") return null; throw cause; }
}

export async function writeStoreUpgrade(config: TetherConfig, record: StoreUpgrade | null): Promise<void> {
  if (!record) return rm(upgradePath(config), { force: true });
  const temporary = `${upgradePath(config)}.${process.pid}.tmp`;
  await writeFile(temporary, JSON.stringify(record, null, 2) + "\n", { mode: 0o600 });
  await rename(temporary, upgradePath(config));
}
