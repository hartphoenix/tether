import { homedir } from "node:os";
import { join } from "node:path";
import { isSessionIdentity } from "../hosts/routes/local";

/** Carries `PASEO_AGENT_ID` from the Codex plugin, as `callerAgentId` does in Claude's plugin URL. A label, never a permission. */
export const PASEO_AGENT_HEADER = "tether-paseo-agent-id";

/**
 * The Claude Code conversation a process is running: `sessionId` from the record Claude Code
 * keeps for each live session at `sessions/<pid>.json`. The file is undocumented, so any
 * surprise means unknown. It is read on every call, so `/clear` starts a new identity.
 */
export async function claudeSession(pid: number, directory = join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "sessions")): Promise<string | undefined> {
  if (!Number.isInteger(pid) || pid <= 0) return undefined;
  try {
    const file = Bun.file(join(directory, `${pid}.json`));
    if (file.size > 64 * 1024) return undefined;
    const record = await file.json() as { pid?: unknown; sessionId?: unknown };
    const id = `claude:${record.sessionId}`;
    return record.pid === pid && typeof record.sessionId === "string" && isSessionIdentity(id) ? id : undefined;
  } catch { return undefined; }
}

/**
 * The conversation behind an agent-tool call, as the session identity the CLI would sign with:
 * Paseo's agent ID first (Claude's `callerAgentId`, Codex's header), then Codex's thread from the
 * call's metadata, then the Claude Code session that owns the connection. Null when none applies.
 */
export async function mcpCaller(request: Request, meta: unknown, connectionSession: () => Promise<string | undefined>): Promise<string | null> {
  const paseo = new URL(request.url).searchParams.get("callerAgentId") || request.headers.get(PASEO_AGENT_HEADER);
  if (paseo && isSessionIdentity(`paseo:${paseo}`)) return `paseo:${paseo}`;
  const thread = meta && typeof meta === "object" ? (meta as { threadId?: unknown }).threadId : undefined;
  if (typeof thread === "string" && isSessionIdentity(`codex:${thread}`)) return `codex:${thread}`;
  return await connectionSession() ?? null;
}
