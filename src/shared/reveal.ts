/** Only macOS shows a file in its folder (Finder). Tether's hosts and its Paseo plugin read this one rule. */
export const platformRevealsFiles = (): boolean => process.platform === "darwin";
