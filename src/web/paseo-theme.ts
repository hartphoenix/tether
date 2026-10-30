import { contrastRatio, type ThemeDesign, type ThemeId } from '../shared/themes';

/** What the Paseo plugin reports into a reader panel; absent in other hosts and in Paseo browser tabs. */
export type PaseoHost = { channel: string; writer: 'direct' | 'fallback' };
export type PaseoThemeRequest = {
  id: ThemeId; name: string; appearance: 'light' | 'dark';
  colors: { background: string; foreground: string; raised: string; control: string; border: string; accent: string; mutedForeground: string; ring: string };
};

export function paseoHost(win: Window | undefined = globalThis.window): PaseoHost | undefined {
  const value = (win as (Window & { __tetherHostState?: { paseoTheme?: Partial<PaseoHost> } }) | undefined)?.__tetherHostState?.paseoTheme;
  if (!value || typeof value.channel !== 'string' || !/^tether:paseo-theme:[0-9a-f-]{36}:$/.test(value.channel)) return undefined;
  return value.writer === 'direct' || value.writer === 'fallback' ? { channel: value.channel, writer: value.writer } : undefined;
}

/** Paseo themes take eight colors, so this is a close match rather than a copy. */
export function paseoThemeRequest(id: ThemeId, name: string, design: ThemeDesign): PaseoThemeRequest {
  const c = design.colors;
  return {
    id, name, appearance: contrastRatio(c.background, '#000000') >= contrastRatio(c.background, '#ffffff') ? 'light' : 'dark',
    colors: { background: c.background, foreground: c['on-background'], raised: c.surface, control: c['inline-area'], border: c.hover, accent: c.primary, mutedForeground: c['on-surface-variant'], ring: c.outline },
  };
}

/** The panel reads its guest's console; the channel is the nonce the plugin handed this page. */
export function sendPaseoTheme(host: PaseoHost, request: PaseoThemeRequest): void {
  console.info(host.channel + JSON.stringify(request));
}
