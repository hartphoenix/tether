/**
 * Daemon options for the macOS service: the account check on, with every connection owned by this
 * process. A test of macOS behavior passes them so it runs the same on Linux, where the default is no
 * account check and the real owner reader, which opens a macOS system library, cannot load.
 */
export const macAccountCheck = {
  accountCheck: { status: "checked" as const },
  connectionOwnerReader: { owner: () => ({ uid: process.getuid!(), pid: process.pid }) },
};
