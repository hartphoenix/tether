import { join } from "node:path";
import { profileCommandPrefix, type TetherConfig } from "../server/config";
import { runtimeRoot } from "../runtime-paths";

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

/** Data from before the rebuild is refused; the new code reads only the new form. */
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
