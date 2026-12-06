import { existsSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { runtimeRoot } from "../runtime-paths";

/**
 * The full path of the `tether` command a person can run. The installer links it into a directory it records
 * (`install.json`'s `binDirectory`, usually `~/.local/bin`), which a stock Mac doesn't put on PATH. A link that
 * no longer leads to this installation isn't used; then the current release's launcher is. A source checkout
 * runs its own `tether`.
 */
export function tetherCommandPath(): string {
  if (!process.env.TETHER_INSTALL_ROOT) return resolve(runtimeRoot(), "tether");
  const installRoot = dirname(dirname(process.env.TETHER_INSTALL_ROOT));
  const launcher = join(installRoot, "current", "tether");
  try {
    const { binDirectory } = JSON.parse(readFileSync(join(installRoot, "install.json"), "utf8")) as { binDirectory?: unknown };
    if (typeof binDirectory === "string") {
      const link = join(binDirectory, "tether");
      if (realpathSync(resolve(dirname(link), readlinkSync(link))) === realpathSync(launcher)) return link;
    }
  } catch { /* No recorded link, or it leads elsewhere. */ }
  return launcher;
}

/** Safe to paste unquoted into zsh or bash. */
const plain = /^~?[A-Za-z0-9/._+-]+$/;

/**
 * A command to paste into Terminal, for messages shown outside it. Home is written as `~` when the rest needs no
 * quoting, since the shell expands it there; otherwise the path is absolute and quoted.
 */
export function pastableCommand(args = "", path = tetherCommandPath()): string {
  const home = homedir();
  const short = path.startsWith(home + "/") ? "~" + path.slice(home.length) : path;
  const named = plain.test(short) ? short : `'${path.replaceAll("'", "'\\''")}'`;
  return args ? `${named} ${args}` : named;
}

/** A command as the CLI names it: by name when its directory is on PATH, otherwise in full. */
export function tetherCommand(args: string, env: NodeJS.ProcessEnv = process.env, path = tetherCommandPath()): string {
  const onPath = (env.PATH ?? "").split(delimiter).some(directory => directory && resolve(directory) === dirname(path)) && existsSync(path);
  return onPath ? `${basename(path)} ${args}` : pastableCommand(args, path);
}
