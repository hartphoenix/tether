import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { runtimeRoot } from "./runtime-paths";
import { atomicWrite } from "./cli/harness-config";
import type { TetherConfig } from "./server/config";

/** The guide a fresh setup seeds, as it should read now. */
export async function welcomeGuide(config: TetherConfig, root = runtimeRoot()): Promise<{ path: string; content: string }> {
  const path = join(config.configDir, "documents", "Getting started with Tether.md");
  const template = await readFile(join(root, "docs/getting-started.md"), "utf8");
  return { path, content: template.replaceAll("{{DOCUMENT_PATH}}", path) };
}

/** The guide's images, copied beside it once. */
export async function seedGuideAssets(config: TetherConfig, root = runtimeRoot()): Promise<void> {
  const directory = join(config.configDir, "documents");
  await mkdir(join(directory, "assets"), { recursive: true, mode: 0o700 });
  for (const banner of ["tether-banner-dark.webp", "tether-banner-light.webp"]) {
    try { await copyFile(join(root, "docs/assets", banner), join(directory, "assets", banner), constants.COPYFILE_EXCL); }
    catch (cause) { if ((cause as NodeJS.ErrnoException).code !== "EEXIST") throw cause; }
  }
}

const guideRecord = (config: TetherConfig) => join(config.configDir, "guide.json");
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

/** The guide is Tether's while unedited: its record holds the hash of what Tether last wrote. A copy with no record,
 * or one the person edited, is theirs. */
export async function guideState(config: TetherConfig, root = runtimeRoot()) {
  const { path, content } = await welcomeGuide(config, root);
  const current = await readFile(path, "utf8").catch(cause => { if (cause.code === "ENOENT") return null; throw cause; });
  const recorded = await readFile(guideRecord(config), "utf8").then(text => JSON.parse(text).sha256, () => null);
  return { path, current: current === null ? "missing" as const : current === content ? "current" as const : recorded === sha256(current) ? "outdated" as const : "edited" as const };
}

/** Writes the guide as it should read now, and records it as Tether's. */
export async function writeGuide(config: TetherConfig, root = runtimeRoot()): Promise<string> {
  await seedGuideAssets(config, root);
  const { path, content } = await welcomeGuide(config, root);
  // A crash mid-write must never leave a truncated guide in the person's documents.
  await atomicWrite(path, content);
  await atomicWrite(guideRecord(config), JSON.stringify({ sha256: sha256(content) }) + "\n");
  return path;
}

/** An explicit setup/help action creates one user-owned practice document. */
export async function seedWelcome(config: TetherConfig): Promise<string> {
  const { path, current } = await guideState(config);
  return current === "missing" ? writeGuide(config) : path;
}

async function runtimeVersion(): Promise<string | null> {
  for (const name of ["release.json", "package.json"]) {
    try { return JSON.parse(await readFile(join(runtimeRoot(), name), "utf8")).version ?? null; }
    catch (cause) { if ((cause as NodeJS.ErrnoException).code !== "ENOENT") throw cause; }
  }
  return null;
}

/** The current release's notes, copied beside the welcome document; null when not bundled. */
export async function releaseNotesDocument(config: TetherConfig): Promise<{ source: string; path: string; version: string } | null> {
  const version = await runtimeVersion();
  if (!version) return null;
  const source = join(runtimeRoot(), "docs/releases", `${version}.md`);
  if (!await Bun.file(source).exists()) return null;
  return { source, path: join(config.configDir, "documents", `Tether ${version} release notes.md`), version };
}

const PASEO_GUIDE = "Tether in Paseo.md";

/** The release notes link to the Paseo guide. Its links to unbundled docs point to that release on GitHub. */
async function seedPaseoGuide(directory: string, version: string): Promise<void> {
  const source = await readFile(join(runtimeRoot(), "docs/guide/paseo.md"), "utf8").catch(cause => {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw cause;
  });
  if (source === null) return;
  const base = `https://github.com/hartphoenix/tether/blob/v${version}/docs/guide/`;
  const body = source.replace(/\]\((?!https?:|#)([^)\s]+\.md(?:#[^)\s]*)?)\)/g, (_, target: string) => `](${new URL(target, base).href})`);
  try { await writeFile(join(directory, PASEO_GUIDE), body, { flag: "wx", mode: 0o600 }); }
  catch (cause) { if ((cause as NodeJS.ErrnoException).code !== "EEXIST") throw cause; }
}

/** A release note's Markdown links to docs, pointed at those docs in that release on GitHub: a seeded copy kept from an
 * earlier release may lack the heading a link names. The release check judges the notes' links after this too. */
export function publishedDocLinks(notes: string, version: string): string {
  const published = `https://github.com/hartphoenix/tether/blob/v${version}/docs/releases/`;
  return notes.replace(/\]\((?!https?:|#)([^)\s#]+\.md)(#[^)\s]*)?\)/g, (_, target: string, fragment = "") => `](${new URL(target, published).href}${fragment})`);
}

export async function seedReleaseNotes(config: TetherConfig): Promise<string | null> {
  const notes = await releaseNotesDocument(config);
  if (!notes) return null;
  const template = await readFile(notes.source, "utf8");
  const directory = join(config.configDir, "documents");
  await mkdir(join(directory, "assets"), { recursive: true, mode: 0o700 });
  for (const [, name] of template.matchAll(/\]\(\.\.\/assets\/([\w.-]+)(?:#[\w-]+)?\)/g)) {
    try { await copyFile(join(runtimeRoot(), "docs/assets", name!), join(directory, "assets", name!), constants.COPYFILE_EXCL); }
    catch (cause) { if ((cause as NodeJS.ErrnoException).code !== "EEXIST") throw cause; }
  }
  await seedPaseoGuide(directory, notes.version);
  // The copy sits beside the welcome document and the Paseo guide, so relative links follow them there.
  const body = publishedDocLinks(template.replaceAll("](../assets/", "](assets/").replaceAll("[[../getting-started.md|", "[[Getting started with Tether.md|").replaceAll("[[../guide/paseo.md|", `[[${PASEO_GUIDE}|`), notes.version);
  try { await writeFile(notes.path, body, { flag: "wx", mode: 0o600 }); }
  catch (cause) { if ((cause as NodeJS.ErrnoException).code !== "EEXIST") throw cause; }
  return notes.path;
}
