/**
 * Account check, tier one: the daemon lists the Mac's human accounts once at startup.
 * With one account nothing more is checked per connection. With several accounts or
 * failed enumeration, connection-owner.ts checks the client socket UID on every request.
 */

export type MacAccount = { name: string; uid: number };

export type AccountCheck = {
  status: "checked" | "not_applicable" | "unavailable" | "not_checked";
  accounts: MacAccount[];
  several: boolean;
};

export const NOT_CHECKED: AccountCheck = { status: "not_checked", accounts: [], several: false };

/** An unavailable account list cannot establish that this is a single-account Mac. */
export function needsConnectionOwnerCheck(accounts: AccountCheck): boolean {
  return accounts.several || accounts.status === "unavailable";
}

const DSCL = "/usr/bin/dscl";
const FIRST_HUMAN_UID = 501;

/** Parses `dscl . -list /Users UniqueID` output, keeping human accounts only. */
export function parseAccounts(output: string): MacAccount[] {
  return output.split("\n").flatMap(line => {
    const match = /^(\S+)\s+(\d+)$/.exec(line.trim());
    if (!match) return [];
    const uid = Number(match[2]);
    return uid >= FIRST_HUMAN_UID && !match[1]!.startsWith("_") ? [{ name: match[1]!, uid }] : [];
  });
}

async function listDsclAccounts(): Promise<MacAccount[]> {
  const child = Bun.spawn([DSCL, ".", "-list", "/Users", "UniqueID"], { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
  const [code, output] = await Promise.all([child.exited, new Response(child.stdout).text()]);
  if (code !== 0) throw new Error("Account list unavailable.");
  return parseAccounts(output);
}

export async function checkAccounts(options: { platform?: NodeJS.Platform; list?: () => Promise<MacAccount[]> } = {}): Promise<AccountCheck> {
  if ((options.platform ?? process.platform) !== "darwin") return { status: "not_applicable", accounts: [], several: false };
  try {
    const accounts = await (options.list ?? listDsclAccounts)();
    return { status: "checked", accounts, several: accounts.length > 1 };
  } catch {
    return { status: "unavailable", accounts: [], several: false };
  }
}
