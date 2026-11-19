import { bundleDoctor, reconcileBundle, type AgentHostStatus, type BundleOptions } from "../cli/bundle";
import { invalidRequest } from "../shared/control-input";
import type { TetherConfig } from "./config";
import { agentHosts, type AgentHost } from "./host-contacts";

/** How long the reader's connection panel reuses doctor's comparison, which runs each host's plugin list. */
const REUSE_MS = 30_000;

/**
 * The reader's connection panel. Status is doctor's comparison; connecting a host is `tether setup` limited to that host.
 * Neither is an agent tool: connecting edits an agent host's configuration, which its harness would ask the user about.
 */
export function agentHostPanel(config: TetherConfig, options: () => BundleOptions) {
  let cached: { at: number; hosts: Promise<AgentHostStatus[]> } | undefined;
  let connecting = Promise.resolve();
  const status = (fresh = false): Promise<AgentHostStatus[]> => {
    if (fresh || !cached || Date.now() - cached.at > REUSE_MS) {
      const hosts = bundleDoctor(config, options()).then(result => result.hosts);
      cached = { at: Date.now(), hosts };
      hosts.catch(() => { if (cached?.hosts === hosts) cached = undefined; });
    }
    return cached.hosts;
  };
  return {
    status,
    /** A host's first contact moves it from set up to connected; the next status shows it. */
    forget() { cached = undefined; },
    /** One host at a time. Only a host Tether was never installed into: the reader must not turn back on a plugin
     * or permission the user turned off, which only `tether setup`, run by the user, restores. */
    connect(host: string): Promise<{ hosts: AgentHostStatus[]; failed: string[] }> {
      if (!agentHosts.includes(host as AgentHost)) throw invalidRequest("Name an agent host: claude or codex.");
      const run = connecting.then(async () => {
        const before = (await status(true)).find(item => item.host === host)!;
        if (before.state !== "available") throw invalidRequest("Only an agent host Tether was never installed into can be connected here. Run tether setup instead.");
        const { outcomes } = await reconcileBundle(config, "setup", { ...options(), agentHost: host as AgentHost });
        return { hosts: await status(true), failed: outcomes.filter(outcome => !["ok", "changed"].includes(outcome.state)).map(outcome => outcome.message) };
      });
      connecting = run.then(() => {}, () => {});
      return run;
    },
  };
}
