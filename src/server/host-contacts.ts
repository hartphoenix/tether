import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { TetherConfig } from "./config";

export type AgentHost = "claude" | "codex";
export const agentHosts: AgentHost[] = ["claude", "codex"];
/** When each agent host last started a connection to this service. Before its first contact a host is set up; after, connected. */
export type HostContacts = Partial<Record<AgentHost, string>>;

const contactsPath = (config: TetherConfig) => join(config.configDir, "host-contacts.json");

export async function readHostContacts(config: TetherConfig): Promise<HostContacts> {
  const saved = await readFile(contactsPath(config), "utf8").then(JSON.parse).catch(() => ({}));
  return Object.fromEntries(agentHosts.flatMap(host => typeof saved?.[host] === "string" ? [[host, saved[host]]] : []));
}

/** One recorder per service: writes are serialized, and repeats within a minute are not written. */
export function hostContactRecorder(config: TetherConfig, now = () => new Date(), recorded: () => void = () => {}) {
  let pending = Promise.resolve();
  const written = new Map<AgentHost, number>();
  return (host: string | null): void => {
    if (!agentHosts.includes(host as AgentHost)) return;
    const at = now();
    if (at.getTime() - (written.get(host as AgentHost) ?? 0) < 60_000) return;
    written.set(host as AgentHost, at.getTime());
    pending = pending.then(async () => {
      const contacts = { ...await readHostContacts(config), [host as AgentHost]: at.toISOString() };
      await mkdir(config.configDir, { recursive: true, mode: 0o700 });
      const temporary = `${contactsPath(config)}.${crypto.randomUUID()}.tmp`;
      await writeFile(temporary, JSON.stringify(contacts) + "\n", { mode: 0o600 });
      await rename(temporary, contactsPath(config));
      recorded();
    }).catch(cause => console.warn(`Could not record an agent host's connection: ${(cause as Error).message}`));
  };
}
