/** Control an older embedded-Bun service without modifying its registered bundle.
 * Run with that app's Contents/MacOS/tether, never with a standalone Bun. */
import { dlopen, FFIType, ptr } from "bun:ffi";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export function legacyServiceOperation(label: string, operation: string, control: (label: string, operation: string, identifier: string) => number) {
  if (!/^org\.tether\.source\.(service|connector)\.[a-zA-Z0-9_-]+\.agent$/.test(label) || !["status", "unregister"].includes(operation)) throw new Error("Expected a source agent label and status or unregister.");
  const identifier = label.slice(0, -".agent".length);
  const status = control(`${label}.plist`, "status", identifier);
  if (![0, 1, 2, 3].includes(status)) throw new Error("Cannot inspect the service from this app; its bundle identity must match the label.");
  if (operation === "status") return status;
  if (status === 2) throw new Error("Background permission is denied; preserved. Allow the existing tether item in System Settings before repairing it.");
  if (status === 0 || status === 3) return status;
  const result = control(`${label}.plist`, "unregister", identifier);
  if (result !== 0 && result !== 3) throw new Error("Service unregistration did not complete; preserve the installed app.");
  return result;
}

if (import.meta.main) {
  let directory: string | undefined;
  try {
    if (process.platform !== "darwin" || !/\.app\/Contents\/MacOS\/tether$/.test(await realpath(process.execPath))) throw new Error("Run this script with the installed app's Contents/MacOS/tether executable.");
    const [label, operation] = process.argv.slice(2);
    if (process.argv.length !== 4 || !label || !operation) throw new Error("Usage: <installed-app>/Contents/MacOS/tether --no-env-file scripts/legacy-service-control.ts <source-agent-label> status|unregister");
    directory = await realpath(await mkdtemp(join(tmpdir(), "tether-legacy-control-")));
    const libraryPath = join(directory, "control.dylib");
    const compile = Bun.spawn(["/usr/bin/clang", "-dynamiclib", "-mmacosx-version-min=13.0", "-framework", "AppKit", "-framework", "ServiceManagement", join(import.meta.dir, "native/service-controller.m"), "-o", libraryPath], { stdout: "ignore", stderr: "pipe" });
    const [code, error] = await Promise.all([compile.exited, new Response(compile.stderr).text()]);
    if (code) throw new Error(`Service control compilation failed: ${error}`);
    const library = dlopen(libraryPath, { tether_service_control: { args: [FFIType.ptr, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 } });
    try {
      const control = (name: string, action: string, identifier: string) => {
        const values = [name, action, identifier].map(value => Buffer.from(`${value}\0`));
        return library.symbols.tether_service_control(ptr(values[0]!), ptr(values[1]!), ptr(values[2]!));
      };
      process.stdout.write(`${legacyServiceOperation(label, operation, control)}\n`);
    } finally { library.close(); }
  } catch (error) { console.error(error instanceof Error ? error.message : "Legacy service control failed."); process.exitCode = 1; }
  finally { if (directory) await rm(directory, { recursive: true, force: true }); }
}
