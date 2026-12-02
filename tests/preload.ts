// Tests sign agents explicitly; the host agent IDs of the session running them must not leak in.
delete process.env.PASEO_AGENT_ID;
delete process.env.CLAUDE_CODE_SESSION_ID;
delete process.env.CODEX_THREAD_ID;

// Nothing a test runs in this process opens the user's browser or Finder: the system launcher never runs. A test
// that injects its own host, or a runner, never reaches it.
const spawn = Bun.spawn;
Bun.spawn = ((command: unknown, options?: unknown) => {
  const argv = Array.isArray(command) ? command : (command as { cmd?: string[] } | undefined)?.cmd;
  if (["open", "/usr/bin/open", "xdg-open"].includes(String(argv?.[0]))) return spawn(["/usr/bin/true"], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  return (spawn as (...args: unknown[]) => unknown)(command, options);
}) as typeof Bun.spawn;

// Never inherit the installed default profile into bare test configurations.
process.env.TETHER_PROFILE = "test";
