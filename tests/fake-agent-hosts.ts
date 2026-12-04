import { cp, mkdir, readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";

/** Stand-ins for `claude` and `codex` that behave as the real 2.1.322 and 0.166.0 commands did in a fake home
 * (evidence/G1.md): installing or adding turns a disabled plugin back on, Claude Code reads the plugin from its folder,
 * Codex copies it into its own cache and refuses to run while its home folder is missing, and removing what is absent
 * fails except for `codex plugin remove`. Codex caches the plugin under the version its manifest declares. */
function initialState() {
  return {
    claude: { marketplace: null as string | null, installed: false, enabled: false },
    codex: { marketplace: null as string | null, version: null as string | null, cliVersion: "0.166.0", installed: false, enabled: false, plugins: true, listFails: false, signedIn: false },
    calls: [] as string[][],
    failOn: null as string | null,
  };
}

export function fakeAgentHosts(codexHome: string, state = initialState()) {
  const run = async (exe: string, args: string[]) => {
    state.calls.push([exe, ...args]);
    const key = [exe, ...args].join(" ");
    if (state.failOn && key.startsWith(state.failOn)) throw new Error(`${exe} ${args.slice(0, 3).join(" ")} failed: simulated`);
    if (exe === "claude") {
      const host = state.claude;
      if (key === "claude plugin list --json") return JSON.stringify(host.installed ? [{ id: "tether@tether", enabled: host.enabled, readFromFolder: join(host.marketplace!, "tether") }] : []);
      if (key === "claude plugin marketplace list --json") return JSON.stringify(host.marketplace ? [{ name: "tether", path: host.marketplace }] : []);
      if (args[0] === "plugin" && args[1] === "marketplace" && args[2] === "add") { host.marketplace ??= args[3]!; return ""; }
      if (key === "claude plugin install tether@tether --scope user") {
        if (!host.marketplace) throw new Error("claude plugin install failed: marketplace not found");
        Object.assign(host, { installed: true, enabled: true }); return "";
      }
      if (key === "claude plugin uninstall tether@tether --scope user") {
        if (!host.installed) throw new Error("claude plugin uninstall failed: not found in installed plugins");
        Object.assign(host, { installed: false, enabled: false }); return "";
      }
      if (key === "claude plugin marketplace remove tether") {
        if (!host.marketplace) throw new Error("claude plugin marketplace remove failed: Marketplace 'tether' not found");
        host.marketplace = null; return "";
      }
    }
    if (exe === "codex") {
      const host = state.codex;
      if (!existsSync(codexHome)) throw new Error(`codex plugin failed: CODEX_HOME points to "${codexHome}", but that path does not exist`);
      if (!host.plugins && args[0] === "plugin") throw new Error("codex plugin failed: unrecognized subcommand 'plugin'");
      // Unfiltered, a signed-in Codex waits on OpenAI's remote catalog longer than Tether waits for it.
      if (key === "codex plugin list --json" && host.signedIn) throw new Error("codex plugin list failed: timed out");
      if (key === "codex plugin list --json" || key === "codex plugin list --marketplace tether --json") {
        if (host.listFails) throw new Error("codex plugin list failed: timed out");
        return JSON.stringify({ installed: host.installed ? [{ pluginId: "tether@tether", version: host.version, installed: true, enabled: host.enabled }] : [], available: [] });
      }
      if (key === "codex --version") return `codex-cli ${host.cliVersion}\n`;
      if (key === "codex plugin add --help") return "Install a plugin";
      if (key === "codex plugin marketplace list --json") return JSON.stringify({ marketplaces: host.marketplace ? [{ name: "tether", root: host.marketplace }] : [] });
      if (args[0] === "plugin" && args[1] === "marketplace" && args[2] === "add") { host.marketplace ??= args[3]!; return "{}"; }
      if (key === "codex plugin add tether@tether --json") {
        if (!host.marketplace) throw new Error("codex plugin add failed: marketplace not found");
        host.version = JSON.parse(await readFile(join(host.marketplace, "tether/.codex-plugin/plugin.json"), "utf8")).version as string;
        const cache = join(codexHome, "plugins/cache/tether/tether", host.version);
        await mkdir(cache, { recursive: true });
        await cp(join(host.marketplace, "tether"), cache, { recursive: true });
        Object.assign(host, { installed: true, enabled: true }); return "{}";
      }
      if (key === "codex plugin remove tether@tether --json") { Object.assign(host, { installed: false, enabled: false }); return "{}"; }
      if (key === "codex plugin marketplace remove tether") {
        if (!host.marketplace) throw new Error("codex plugin marketplace remove failed: marketplace `tether` is not configured");
        host.marketplace = null; return "{}";
      }
    }
    throw new Error(`Unexpected command: ${key}`);
  };
  return { state, run };
}
