/** Native explicit destination selection; never expose a browser path picker API. */
export async function chooseImportDirectory(): Promise<string | null> {
  return chooseDirectory('Choose where to import annotations');
}

export async function chooseMoveDirectory(): Promise<string | null> {
  return chooseDirectory('Choose where to move the file');
}

async function chooseDirectory(prompt: string): Promise<string | null> {
  if (process.platform !== "darwin") throw new Error("Choose an import directory through the CLI on this platform.");
  // Standard Additions run the dialog with its own event loop; a hand-driven NSOpenPanel in osascript lags and drops clicks.
  const script = `function run() { const app = Application.currentApplication(); app.includeStandardAdditions = true; app.activate(); try { return JSON.stringify(String(app.chooseFolder({ withPrompt: ${JSON.stringify(prompt)} }))); } catch (error) { if (error.errorNumber === -128) return "null"; throw error; } }`;
  const child = Bun.spawn(["/usr/bin/osascript", "-l", "JavaScript", "-e", script], { stdout: "pipe", stderr: "pipe" });
  const [output, exit] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  if (exit) throw new Error("The directory picker could not be opened.");
  const path: unknown = JSON.parse(output);
  return typeof path === "string" ? path : null;
}
