import type { PluginThemeContribution } from "@getpaseo/plugin";
import type { PluginClientContext } from "@getpaseo/plugin/client";
import { tetherThemes } from "./themes";

// Off-contract: Paseo exposes no API to choose its theme. Its Settings screen sets the
// TanStack query ["app-settings"] and saves the merged object under "@paseo:app-settings";
// this writer does the same after checking each internal, and otherwise falls back to one
// published-API theme that follows the reader.
type QueryClient = { getQueryData(key: unknown[]): unknown; setQueryData(key: unknown[], value: unknown): unknown };
type Storage = { getItem(key: string): string | null; setItem(key: string, value: string): void };
export type PaseoThemeEnv = { findClient(): QueryClient | null; storage: Storage | null; addTheme(theme: PluginThemeContribution): () => void };
export type PaseoThemeWriter = "direct" | "fallback";

const SETTINGS_KEY = ["app-settings"];
const SETTINGS_STORAGE = "@paseo:app-settings";
const REGISTERED_STORAGE = "tether.paseo-themes.v1";
const FOLLOW_STORAGE = "tether.paseo-follow.v1";
const PLUGIN_ID = "tether";
const FOLLOW_ID = "follows-reader";
// Built-in theme names confirmed in Paseo 0.23.3; anything else registers as a plugin theme.
const paseoBuiltIns: Record<string, string> = {
  "paseo-light": "light",
  "paseo-dark": "dark",
  "paseo-zinc": "zinc",
  "paseo-midnight": "midnight",
  "paseo-claude": "claude",
  "paseo-ghostty": "ghostty",
  "paseo-nikus": "nikus",
  "paseo-pure-black": "pureBlack",
};
const colorKeys = ["background", "foreground", "raised", "control", "border", "accent", "mutedForeground", "ring"] as const;

const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value);

/** A reader's request, as `src/web/paseo-theme.ts` sends it; null when malformed. */
export function parseThemeRequest(value: unknown): PluginThemeContribution | null {
  if (!isRecord(value) || !isRecord(value.colors)) return null;
  const { id, name, appearance, colors } = value;
  if (typeof id !== "string" || !/^(?:custom-[A-Za-z0-9-]{1,80}|[a-z][a-z-]{0,40})$/.test(id) || id === FOLLOW_ID) return null;
  if (typeof name !== "string" || !name.trim() || name.length > 80 || (appearance !== "light" && appearance !== "dark")) return null;
  if (!colorKeys.every(key => typeof colors[key] === "string" && /^#[0-9a-f]{6}$/i.test(colors[key] as string))) return null;
  return { id, name, appearance, colors: Object.fromEntries(colorKeys.map(key => [key, colors[key]])) as unknown as PluginThemeContribution["colors"] };
}

/** Each internal the direct write needs, or null when any has moved. */
function settingsStore(env: PaseoThemeEnv): { client: QueryClient; settings: Record<string, unknown> } | null {
  try {
    const client = env.findClient();
    if (!client || typeof client.getQueryData !== "function" || typeof client.setQueryData !== "function") return null;
    const settings = client.getQueryData(SETTINGS_KEY);
    if (!isRecord(settings) || typeof settings.theme !== "string" || !("pluginThemeId" in settings)) return null;
    const current = settings.pluginThemeId;
    if (current !== null && (typeof current !== "string" || !/^[^/]+\/theme\/[^/]+$/.test(current))) return null;
    return { client, settings };
  } catch { return null; }
}

function readJson(storage: Storage | null, key: string): unknown {
  try { const raw = storage?.getItem(key); return raw ? JSON.parse(raw) : null; } catch { return null; }
}
function writeJson(storage: Storage | null, key: string, value: unknown): void {
  try { storage?.setItem(key, JSON.stringify(value)); } catch { /* Registration still lasts this session. */ }
}

export function createPaseoThemes(env: PaseoThemeEnv) {
  const registered = new Map<string, { theme: PluginThemeContribution; remove: () => void }>();
  const listeners = new Set<() => void>();
  let failed = false;
  const register = (theme: PluginThemeContribution) => {
    const previous = registered.get(theme.id);
    if (previous && JSON.stringify(previous.theme) === JSON.stringify(theme)) return;
    previous?.remove();
    registered.set(theme.id, { theme, remove: env.addTheme(theme) });
  };
  const saved = () => {
    const list = readJson(env.storage, REGISTERED_STORAGE);
    return Array.isArray(list) ? list.map(parseThemeRequest).filter((theme): theme is PluginThemeContribution => theme !== null) : [];
  };
  const writer = (): PaseoThemeWriter => !failed && settingsStore(env) ? "direct" : "fallback";
  const changed = (before: PaseoThemeWriter) => { if (writer() !== before) for (const listener of listeners) listener(); };

  /** Custom themes and the fallback theme register again on each start, so Paseo can restore them. */
  function start(): () => void {
    for (const theme of saved()) register(theme);
    const follow = parseThemeRequest(readJson(env.storage, FOLLOW_STORAGE));
    if (follow) register({ ...follow, id: FOLLOW_ID, name: "Tether (follows reader)" });
    return () => { for (const { remove } of registered.values()) remove(); registered.clear(); listeners.clear(); };
  }

  function apply(raw: unknown): PaseoThemeWriter | null {
    const request = parseThemeRequest(raw);
    if (!request) return null;
    const before = writer();
    const tether = tetherThemes.find(theme => theme.id === request.id);
    const builtIn = Object.hasOwn(paseoBuiltIns, request.id) ? paseoBuiltIns[request.id] : undefined;
    const patch: Record<string, string> = builtIn ? { theme: builtIn } : { theme: "plugin", pluginThemeId: `${PLUGIN_ID}/theme/${request.id}` };
    if (!tether && !builtIn) {
      register(request);
      writeJson(env.storage, REGISTERED_STORAGE, [...saved().filter(theme => theme.id !== request.id), request].slice(-100));
    }
    const store = failed ? null : settingsStore(env);
    if (store) {
      try {
        store.client.setQueryData(SETTINGS_KEY, { ...store.settings, ...patch });
        const after = store.client.getQueryData(SETTINGS_KEY);
        if (!isRecord(after) || Object.entries(patch).some(([key, value]) => after[key] !== value)) throw new Error("Paseo did not keep the theme");
        // Merge into what Paseo saved, never replacing its other settings.
        const persisted = readJson(env.storage, SETTINGS_STORAGE);
        if (persisted === null || isRecord(persisted)) writeJson(env.storage, SETTINGS_STORAGE, { ...(persisted ?? store.settings), ...patch });
        changed(before);
        return "direct";
      } catch {
        // Put back what Paseo had; later requests use the fallback.
        try { store.client.setQueryData(SETTINGS_KEY, store.settings); } catch { /* Nothing more to restore. */ }
        failed = true;
      }
    }
    const follow = { ...(tether ?? request), id: FOLLOW_ID, name: "Tether (follows reader)" };
    register(follow);
    writeJson(env.storage, FOLLOW_STORAGE, { ...follow, id: request.id });
    changed(before);
    return "fallback";
  }

  return { start, apply, writer, subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; } };
}

// Paseo's root renders a QueryClientProvider; React keeps its props on the fiber tree.
function findQueryClient(): QueryClient | null {
  const doc = (globalThis as { document?: { querySelectorAll(selector: string): ArrayLike<object> } }).document;
  if (!doc) return null;
  for (const node of Array.from(doc.querySelectorAll("body *"))) {
    const key = Object.keys(node).find(name => name.startsWith("__reactFiber$"));
    if (!key) continue;
    let fiber = (node as Record<string, unknown>)[key] as { memoizedProps?: { client?: unknown }; return?: unknown } | null;
    while (fiber) {
      const client = fiber.memoizedProps?.client as QueryClient | undefined;
      if (client && typeof client.setQueryData === "function" && typeof client.getQueryData === "function") return client;
      fiber = fiber.return as typeof fiber;
    }
    return null;
  }
  return null;
}

let active: ReturnType<typeof createPaseoThemes> | null = null;
let cachedClient: QueryClient | null = null;

export function startPaseoThemes(client: PluginClientContext): () => void {
  const storage = (globalThis as { localStorage?: Storage }).localStorage ?? null;
  const themes = createPaseoThemes({ storage, addTheme: theme => client.addTheme(theme), findClient: () => cachedClient ??= findQueryClient() });
  const stop = themes.start();
  active = themes;
  return () => { stop(); if (active === themes) active = null; cachedClient = null; };
}
/** Undefined until the plugin starts; reader panels offer Set only when defined. */
export function paseoThemeWriter(): PaseoThemeWriter | undefined { return active?.writer(); }
export function setPaseoTheme(raw: unknown): void { active?.apply(raw); }
export function subscribePaseoThemeWriter(listener: () => void): () => void { return active?.subscribe(listener) ?? (() => {}); }
