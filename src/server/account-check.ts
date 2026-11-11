/** `checked` means the per-request socket-owner check is active. */
export type AccountCheck = { status: "checked" | "not_applicable" };

/** macOS protects every request, independently of the number or kind of accounts. */
export function checkAccounts(options: { platform?: NodeJS.Platform } = {}): AccountCheck {
  return { status: (options.platform ?? process.platform) === "darwin" ? "checked" : "not_applicable" };
}
