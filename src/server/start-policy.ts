import { access, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { TetherConfig } from "./config";

// Profile policy lives outside runtime state, so a process gap cannot undo Quit.
const stopPath = (config: TetherConfig) => join(config.configDir, "deliberately-stopped");
export async function deliberatelyStopped(config: TetherConfig): Promise<boolean> {
  try { await access(stopPath(config)); return true; } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw cause;
  }
}
export async function setDeliberateStop(config: TetherConfig): Promise<void> {
  await writeFile(stopPath(config), "stopped\n", { mode: 0o600 });
}
export async function clearDeliberateStop(config: TetherConfig): Promise<void> {
  await rm(stopPath(config), { force: true });
}
