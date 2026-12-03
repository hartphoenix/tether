import { diagnosticText, diagnosticOutput } from "../shared/diagnostics";
import type { HostCapabilities } from "../shared/contracts";
import { platformRevealsFiles } from "../shared/reveal";
import type { HostAdapter, OpenViewRequest, OpenViewResult } from "./host-adapter";

export type BrowserCommandRunner = (command: string[], env?: NodeJS.ProcessEnv) => Promise<void>;
export type BrowserHostOptions = { run?: BrowserCommandRunner; open?: (url: string) => Promise<void>; env?: NodeJS.ProcessEnv };

function browserEnvironment(): NodeJS.ProcessEnv {
  const allowed = ["PATH", "TMPDIR", "LANG", "LC_ALL", "DISPLAY", "WAYLAND_DISPLAY", "DBUS_SESSION_BUS_ADDRESS"];
  return Object.fromEntries(allowed.flatMap((name) => process.env[name] === undefined ? [] : [[name, process.env[name]!]]));
}

export function platformOpenCommand(url: string): string[] {
  if (process.platform === "darwin") return ["open", url];
  if (process.platform === "win32") return ["cmd", "/c", "start", "", url];
  return ["xdg-open", url];
}

export async function runOpenCommand(command: string[], env = browserEnvironment()): Promise<void> {
  const child = Bun.spawn(command, { env, stdin: "ignore", stdout: "ignore", stderr: "pipe" });
  const [status, output] = await Promise.all([child.exited, diagnosticOutput(child.stderr)]);
  if (status !== 0) {
    throw Object.assign(new Error(diagnosticText(output || `${command[0]} exited with status ${status}`)), { code: "host_command_failed", exitCode: status });
  }
}

const capabilities: HostCapabilities = {
  embeddedBrowser: false,
  fileNavigatorHook: false,
  revealFile: platformRevealsFiles(),
};

/** Host-neutral adapter for the ordinary system browser. */
export class BrowserHostAdapter implements HostAdapter {
  readonly id = "browser" as const;
  private readonly run: BrowserCommandRunner;
  private readonly environment: NodeJS.ProcessEnv;

  constructor(options: BrowserHostOptions = {}) {
    // Checks and tests set TETHER_SUPPRESS_BROWSER=1, as the CLI honors it: nothing opens in the user's browser or Finder.
    this.run = options.run ?? (async (command, env) => {
      if (process.env.TETHER_SUPPRESS_BROWSER !== "1") await runOpenCommand(command, env);
    });
    this.environment = options.env ?? browserEnvironment();
    if (options.open) this.run = async (command) => options.open!(command.at(-1)!);
  }

  async detect(): Promise<boolean> { return true; }
  capabilities(): HostCapabilities { return { ...capabilities }; }
  async openView(request: OpenViewRequest): Promise<OpenViewResult> {
    await this.run(platformOpenCommand(request.url), this.environment);
    return { launchConsumed: true };
  }
  async openExternal(pathOrUrl: string): Promise<void> { await this.run(platformOpenCommand(pathOrUrl), this.environment); }
  async revealFile(path: string): Promise<void> {
    if (process.platform !== "darwin") throw new Error("Reveal in Finder is available only on macOS.");
    await this.run(["open", "-R", path], this.environment);
  }
}

export function createBrowserHost(options: BrowserHostOptions = {}): BrowserHostAdapter {
  return new BrowserHostAdapter(options);
}

export default BrowserHostAdapter;
