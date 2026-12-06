import { mkdir, writeFile, copyFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { buildPaseoPlugin } from "./build-paseo-plugin";

export const PASEO_CLI = "/Applications/Paseo.app/Contents/Resources/bin/paseo";

/**
 * A disposable Paseo daemon under `scratch`, run from the installed app's CLI, with the Tether plugin built from this
 * checkout and a deterministic provider, so no model is called. Every process it starts gets a scratch HOME, PASEO_HOME
 * and Tether profile.
 */
export function paseoSandbox(options: { cli: string; scratch: string; profile: string; tetherPath: string }) {
  const { cli, scratch, profile } = options;
  const home = join(scratch, "paseo");
  const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", TMPDIR: "/tmp", HOME: join(scratch, "user"), PASEO_HOME: home,
    TETHER_PROFILE: profile, TETHER_CONFIG_DIR: join(scratch, "tether-config"), TETHER_RUNTIME_DIR: join(scratch, "tether-runtime"),
    TETHER_SUPPRESS_BROWSER: "1" };
  async function run(executable: string, args: string[], extra = {}) {
    const child = Bun.spawn([executable, ...args], { env: { ...env, ...extra }, stdout: "pipe", stderr: "pipe" });
    const timer = setTimeout(() => child.kill(), 60_000);
    try {
      const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
      if (code) throw new Error(`Isolated runtime check failed: ${out} ${err}`);
      return out;
    } finally { clearTimeout(timer); }
  }
  const host = (...args: string[]) => run(cli, [...args, "--home", home]);
  const resources = resolve(cli, "../..");
  /** A Node script that connects as the plugin's adapter does, resolving the same host-installed modules, and runs `body` with `client`. */
  const probeSource = (body: string) => `
const { pathToFileURL } = require("node:url");
(async () => {
  const sdk = await import(${JSON.stringify(pathToFileURL(resolve(import.meta.dir, "../integrations/paseo/server/turn-sdk.ts")).href)});
  const modules = await sdk.loadHostModules(${JSON.stringify(join(resources, "app.asar/node_modules/@getpaseo/server/package.json"))});
  const client = await sdk.connectHostClient(modules, ${JSON.stringify(home)});
  try {${body}
  } finally { await client.close(); }
})().catch(error=>{ console.error(error); process.exitCode=1; });
`;
  /** The command and environment that run a probe in Paseo's own Node runtime. */
  const node = (script: string, args: string[]) => ({
    command: [join(resources, "../Frameworks/Paseo Helper.app/Contents/MacOS/Paseo Helper"), join(resources, "app.asar.unpacked/dist/daemon/node-entrypoint-runner.js"), "node-script", script, ...args],
    env: { ELECTRON_RUN_AS_NODE: "1", PASEO_NODE_ENV: "production" },
  });
  const sandbox = {
    home, env, run, host, probeSource, node,
    /** Set once the daemon may be running; it then needs `host("daemon", "stop")`. */
    started: false,
    /** Configure, build and install, then start the daemon. Returns Paseo's version. */
    async start(): Promise<string> {
      await mkdir(home, { recursive: true });
      await mkdir(env.HOME);
      await mkdir(env.TETHER_CONFIG_DIR, { recursive: true });
      await writeFile(join(home, "config.json"), JSON.stringify({ daemon: { listen: join(home, "daemon.sock") }, pluginsEnabled: true }));
      await mkdir(join(home, "plugin-settings/tether"), { recursive: true });
      await writeFile(join(home, "plugin-settings/tether/tether.json"), JSON.stringify({ version: 1, values: { tetherPath: options.tetherPath, profile, buttons: true, readerPanels: true } }));
      const plugin = join(scratch, "plugin"), provider = join(scratch, "provider");
      await buildPaseoPlugin(plugin, "0.0.0");
      await mkdir(provider);
      await writeFile(join(provider, "paseo-plugin.json"), JSON.stringify({ id: "tether-go-fixture", requirements: { paseo: ">=0.11.2" } }));
      await copyFile(resolve(import.meta.dir, "fixtures/turn-provider.ts"), join(provider, "index.server.ts"));
      const version = (await host("--version")).trim();
      sandbox.started = true;
      await host("daemon", "start", "--timeout", "30");
      await host("plugin", "install", plugin, "--json");
      await host("plugin", "install", provider, "--json");
      return version;
    },
  };
  return sandbox;
}
