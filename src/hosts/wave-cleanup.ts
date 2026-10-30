import { chmod, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { readControlToken, type TetherConfig } from "../server/config";

// Tether dropped Wave support. This module only removes what earlier releases installed.
export const WAVE_DROPPED = "Tether no longer supports Wave Terminal; this removes what earlier releases installed.";

const WAVE_WIDGET_IDS = [
  "tether-recents", "tether-recent-1", "tether-recent-2", "tether-recent-3",
  "tether-markdown",
  "tether-preview-markdown", "tether-preview-recents", "tether-preview-recent-1", "tether-preview-recent-2", "tether-preview-recent-3",
  "agent-markdown", "agent-recent-queue", "agent-recent-1", "agent-recent-2", "agent-recent-3", "agent-recent-4", "agent-recent-5",
] as const;

export type WaveCleanupOptions = { widgetsPath?: string };

function widgetsPath(options: WaveCleanupOptions = {}): string {
  return resolve(options.widgetsPath ?? join(process.env.WAVETERM_CONFIG_DIR ?? join(homedir(), ".config", "waveterm"), "widgets.json"));
}

async function readWidgets(path: string): Promise<Record<string, unknown> | null> {
  try {
    const value = JSON.parse(await readFile(path, "utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Wave widgets.json must contain a JSON object.");
    return value as Record<string, unknown>;
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw cause;
  }
}

/** Removes Tether's Wave widgets and leaves every other widget untouched. */
export async function removeWaveWidgets(options: WaveCleanupOptions = {}): Promise<string[]> {
  const path = widgetsPath(options);
  const widgets = await readWidgets(path);
  const removed = widgets ? WAVE_WIDGET_IDS.filter(id => Object.hasOwn(widgets, id)) : [];
  if (!widgets || !removed.length) return [];
  for (const id of removed) delete widgets[id];
  const mode = await stat(path).then(value => value.mode & 0o777).catch(() => 0o600);
  const temporary = `${path}.${process.pid}.${crypto.randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(widgets, null, 2)}\n`, { mode });
  await chmod(temporary, mode).catch(() => {});
  await rename(temporary, path);
  return removed;
}

/** Asks a bridge left by an earlier release to stop, then forgets its record. */
export async function stopRetiredWaveBridge(config: TetherConfig): Promise<boolean> {
  const recordPath = join(config.runtimeDir, "wave-bridge.json");
  let origin: URL;
  try {
    const record = JSON.parse(await readFile(recordPath, "utf8"));
    if (!Number.isSafeInteger(record.pid) || record.pid < 1 || typeof record.origin !== "string"
      || typeof record.instanceId !== "string" || typeof record.startedAt !== "string") throw new Error("Invalid retired bridge record.");
    origin = new URL(record.origin);
    if (origin.protocol !== "http:" || origin.hostname !== "127.0.0.1" || !origin.port
      || origin.username || origin.password || origin.pathname !== "/" || origin.search || origin.hash) throw new Error("Invalid retired bridge origin.");
    try { process.kill(record.pid, 0); }
    catch (cause) { if ((cause as NodeJS.ErrnoException).code !== "EPERM") throw cause; }
  } catch { await unlink(recordPath).catch(() => {}); return false; }
  const token = await readControlToken(config);
  let stopped = false;
  if (token) {
    stopped = await fetch(new URL("/stop", origin), { method: "POST", redirect: "error", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: "{}", signal: AbortSignal.timeout(2_000) }).then(response => response.ok, () => false);
  }
  await unlink(recordPath).catch(() => {});
  return stopped;
}

export async function uninstallWave(config: TetherConfig, options: WaveCleanupOptions = {}) {
  const removedWidgets = await removeWaveWidgets(options);
  const bridgeStopped = await stopRetiredWaveBridge(config);
  return { notice: WAVE_DROPPED, widgetsPath: widgetsPath(options), removedWidgets, bridgeStopped };
}
