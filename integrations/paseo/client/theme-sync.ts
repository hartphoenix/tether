import { isViewPath } from "../../../src/shared/view-path";
import type { PluginTheme } from '@getpaseo/plugin';
import { tetherThemes } from './themes';
import type { Intent } from '../shared/contracts';

declare const localStorage: { getItem(key: string): string | null; setItem(key: string, value: string): void };
declare const crypto: { randomUUID(): string };
let clientId: string;
export function themeClientId(): string {
  if (clientId) return clientId;
  try { const saved = localStorage.getItem('tether.theme-client.v1'); if (saved && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(saved)) return clientId = saved; } catch {}
  clientId = crypto.randomUUID();
  try { localStorage.setItem('tether.theme-client.v1', clientId); } catch {}
  return clientId;
}

// Identify by three unmodified source colors; ambiguous palettes do not match.
const paletteMatches = [
  ...tetherThemes.map(t => [t.id, t.colors.background, t.colors.foreground, t.colors.accent!] as const),
  ['paseo-light', '#ffffff', '#1a1a1e', '#20744a'],
  ['paseo-dark', '#181b1a', '#fafafa', '#20744a'],
  ['paseo-zinc', '#18181b', '#fafafa', '#e4e4e7'],
  ['paseo-midnight', '#161820', '#fafafa', '#3b6fcf'],
  ['paseo-claude', '#1f1f1e', '#fafafa', '#d97757'],
  ['paseo-ghostty', '#282c34', '#fafafa', '#3570e0'],
  ['paseo-pure-black', '#000000', '#fafafa', '#20744a'],
  ['paseo-nikus', '#222222', '#dad7cb', '#e1cd81'],
];
function normalize(color: string): string {
  const value = color.toLowerCase();
  return /^#[0-9a-f]{3}$/.test(value) ? '#' + [...value.slice(1)].map(c => c + c).join('') : value;
}
export function matchingTheme(theme: PluginTheme): string | null {
  const c = theme.colors;
  const matches = paletteMatches.filter(([, bg, fg, accent]) => normalize(c.surface0) === bg.toLowerCase() && normalize(c.foreground) === fg.toLowerCase() && normalize(c.accent) === accent.toLowerCase());
  return matches.length === 1 ? matches[0]![0]! : null;
}
/**
 * A one-use ticket launch, which Paseo on Linux or a Tether older than this plugin sends. The plugin no longer
 * opens one, and every later launch would be another, so it is not retried.
 */
export class RefusedLaunch extends Error {
  constructor() { super('Tether sent a launch ticket'); }
}

/** Throws `RefusedLaunch` for a ticket launch; any other malformed launch fails the ordinary way. */
export function refuseTicketLaunch(url: URL): void {
  if (['/launch', '/recents/launch'].includes(url.pathname) || url.searchParams.has('ticket')) throw new RefusedLaunch();
}

/** Only a local view URL opens. */
export function themedLaunch(value: string): string {
  const url = new URL(value);
  refuseTicketLaunch(url);
  if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || !isViewPath(url.pathname)) throw new Error('Invalid Tether launch');
  url.searchParams.set('themeClient', themeClientId());
  return url.href;
}

export function intentBrowserUrl(intent: Intent): string {
  if (intent.kind === "agent-chat") throw new Error("An agent chat intent is not a browser launch.");

  return themedLaunch(intent.url);
}

const reports = new Map<string, { theme: string | null; promise: Promise<unknown> }>();
/** Sends a connection's theme once: a report of the same theme joins the last one, and a failed one is forgotten so the next sends. */
export function reportTheme(connection: string, theme: string | null, send: () => Promise<unknown>): Promise<unknown> {
  const previous = reports.get(connection);
  if (previous?.theme === theme) return previous.promise;
  const promise = (previous?.promise.catch(() => {}) ?? Promise.resolve()).then(send);
  const report = { theme, promise };
  reports.set(connection, report);
  void promise.catch(() => { if (reports.get(connection) === report) reports.delete(connection); });
  return promise;
}
export function clearThemeReports(): void { reports.clear(); }
