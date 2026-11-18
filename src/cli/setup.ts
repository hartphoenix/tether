import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
export { installAgentSkill } from "./agent-skills";
import type { TetherConfig } from "../server/config";
export { releaseNotesDocument, seedWelcome, welcomeGuide } from "../onboarding";

export type HostPreference = "auto" | "browser" | "cmux" | "paseo";
export function hostPreference(value: string): HostPreference {
  if (!["auto", "browser", "cmux", "paseo"].includes(value)) throw new Error("Host must be auto, browser, cmux, or paseo.");
  return value as HostPreference;
}
export async function readHostPreference(config: TetherConfig): Promise<HostPreference> {
  try {
    const host = JSON.parse(await readFile(join(config.configDir, "launch.json"), "utf8")).host;
    // Wave support was dropped; a saved Wave preference falls back to automatic selection.
    return host === "wave" ? "auto" : hostPreference(host);
  }
  catch (cause) { if ((cause as NodeJS.ErrnoException).code === "ENOENT") return "auto"; throw cause; }
}
export async function saveHostPreference(config: TetherConfig, host: HostPreference): Promise<void> {
  await mkdir(config.configDir, { recursive: true, mode: 0o700 });
  const path = join(config.configDir, "launch.json");
  const temporary = `${path}.${crypto.randomUUID()}.tmp`;
  await writeFile(temporary, JSON.stringify({ host }) + "\n", { mode: 0o600 });
  await rename(temporary, path);
}

export const agentSetupGuidance = "Setup installs Tether's plugin, with its review skill and Tetherball, into Claude Code and Codex when it finds them, lets Claude Code run Tether's tools without asking, adds the Tether plugin to Paseo, starts Tether at login and adds the guide. Run it again to repair anything tether doctor reports; it opens nothing. For another agent with a skills directory, add --agent-directory <skills-directory> --skills tetherball to copy the skills there.";
