import { createHash } from "node:crypto";
import { join } from "node:path";
import type { TetherConfig } from "./config";
import { pickHostEnvironment } from "../cli/harness-config";

const xml = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&apos;");
const quote = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;
export const startupLabel = (config: TetherConfig) => `local.tether.${config.profile}.${createHash("sha256").update(config.configDir).digest("hex").slice(0, 12)}`;
export const managedStartupLabel = (config: TetherConfig) => `${startupLabel(config)}.agent`;
export const startupApp = (config: TetherConfig) => join(config.configDir, "startup/tether.app");
export const cmuxHookPath = (config: TetherConfig) => join(config.configDir, "cmux-startup.sh");
/** launchd appends the login job's output here; it only writes on failure. */
export const startupLogPath = (config: TetherConfig) => join(config.configDir, "login.log");

/** Runs the installation's `current` release once per login. launchd provides
 * the bound: no KeepAlive, so a failed start waits for the next login. The job carries where the shell that ran setup
 * finds the agent hosts: launchd's PATH (/usr/bin:/bin:/usr/sbin:/sbin) misses where Claude Code and Codex usually
 * live, and the service looks them up to show and connect them, as doctor does from that shell. */
export function startupPlist(config: TetherConfig, installBase: string, env: NodeJS.ProcessEnv = process.env): string {
  const current = join(installBase, "current");
  const environment = { TETHER_PROFILE: config.profile, TETHER_CONFIG_DIR: config.configDir, TETHER_RUNTIME_DIR: config.runtimeDir, ...pickHostEnvironment(env) };
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${xml(managedStartupLabel(config))}</string>
<key>BundleProgram</key><string>Contents/MacOS/tether</string>
<key>ProgramArguments</key><array><string>tether</string><string>--launch</string><string>${xml(join(current, "tether.app/Contents/MacOS/tether"))}</string><string>--no-env-file</string><string>${xml(join(current, "lib/login.js"))}</string></array>
<key>EnvironmentVariables</key><dict>${Object.entries(environment).map(([key, value]) => `<key>${key}</key><string>${xml(value)}</string>`).join("")}</dict>
<key>StandardOutPath</key><string>${xml(startupLogPath(config))}</string>
<key>StandardErrorPath</key><string>${xml(startupLogPath(config))}</string>
<key>RunAtLoad</key><true/>
<key>LimitLoadToSessionType</key><string>Aqua</string>
<key>ProcessType</key><string>Background</string>
</dict></plist>
`;
}

/** Sourced by interactive cmux shells. It passes the shell's own cmux authority
 * to a short-lived attach command; nothing is written to disk. At each prompt it
 * reattaches a bridge that has exited, so recovery needs no user action. */
export function cmuxStartupHook(config: TetherConfig, installBase: string): string {
  return cmuxAttachmentHook(config, join(installBase, "current", "mdreview"));
}

/** Also supports an explicitly selected source checkout, without a login service. */
export function cmuxAttachmentHook(config: TetherConfig, mdreview: string): string {
  return `# Tether cmux attachment. Source from an interactive shell; stores no credentials.
if [ -n "\${CMUX_SOCKET_CAPABILITY:-}" ] && [ -n "\${CMUX_SOCKET_PATH:-}" ] && [ -x ${quote(mdreview)} ]; then
  _tether_cmux_attach() {
    _tether_cmux_last=\${SECONDS:-0}
    (TETHER_PROFILE=${quote(config.profile)} TETHER_CONFIG_DIR=${quote(config.configDir)} TETHER_RUNTIME_DIR=${quote(config.runtimeDir)} ${quote(mdreview)} cmux attach --automatic >/dev/null 2>&1 &)
  }
  # A file test per prompt; attach at most every 30 seconds while the bridge is gone.
  _tether_cmux_check() {
    [ -e ${quote(config.cmuxBridgePath)} ] && return 0
    [ $(( \${SECONDS:-0} - \${_tether_cmux_last:-0} )) -ge 30 ] || return 0
    _tether_cmux_attach
  }
  _tether_cmux_attach
  if [ -n "\${ZSH_VERSION:-}" ]; then
    eval '(( \${precmd_functions[(Ie)_tether_cmux_check]} )) || precmd_functions+=(_tether_cmux_check)'
  elif [ -n "\${BASH_VERSION:-}" ]; then
    case ";\${PROMPT_COMMAND:-};" in *";_tether_cmux_check;"*) ;; *) PROMPT_COMMAND="_tether_cmux_check\${PROMPT_COMMAND:+;\$PROMPT_COMMAND}" ;; esac
  fi
fi
`;
}
