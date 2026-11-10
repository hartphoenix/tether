import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
export { installAgentSkill } from "./agent-skills";
import type { TetherConfig } from "../server/config";
export { releaseNotesDocument, seedReleaseNotes, seedWelcome } from "../onboarding";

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

export const agentSetupGuidance = "Offer the optional tether-review skill for document/comment handling and tetherball for sustained inquiry through a shared document. Tetherball includes tether-review. Both stay current with package updates. After consent, identify your own skills directory and run tether setup --agent-directory <skills-directory> --skills tether-review or --skills tetherball --no-open for them. Ask if the directory is uncertain; do not guess. Customized skills are preserved for review during updates. Do not ask again if the user already accepted or declined in this setup.";

export { setupHarnesses, harnessDoctor, renderHarnessPlugins, updateHarnessPlugins } from "./harness-setup";
