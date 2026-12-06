import { useEffect, useRef } from 'react';
import { useRpc, type PluginHostProps } from '@getpaseo/plugin/client';
import { themeRpc } from '../shared/contracts';
import { RETRY_DELAYS_MS } from '../shared/retry';
import { useTetherSettings } from './use-tether-settings';
import { matchingTheme, reportTheme, themeClientId } from './theme-sync';
import { useTetherState } from './state';

/**
 * Report only while a host component supplying live theme props is mounted. The theme is sent once per connection and again
 * only when it changes; the plugin server re-sends it after Tether restarts. A failed send retries four times, then waits
 * quietly for the next change, focus or visible page.
 */
export function useThemeReport(props: PluginHostProps) {
  const settings = useTetherSettings();
  const send = useRpc(themeRpc);
  const generation = useTetherState(state => state.connection?.generation);
  const serverPath = useTetherState(state => state.connection?.tetherPath);
  const serverProfile = useTetherState(state => state.connection?.profile);
  const theme = matchingTheme(props.theme);
  const path = settings.status === 'ready' ? settings.values.tetherPath : undefined;
  const profile = settings.status === 'ready' ? settings.values.profile : undefined;
  const ready = useRef<Promise<unknown>>(Promise.resolve());
  useEffect(() => {
    if (!generation || path === undefined || profile === undefined || serverPath !== path || serverProfile !== profile) return;
    let stopped = false, failures = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const clientId = themeClientId();
    const connection = JSON.stringify([clientId, props.host.id, path, profile, generation]);
    const attempt = () => {
      const promise = reportTheme(connection, theme, () => send({ clientId, theme, tetherPath: path, profile, generation }));
      // Folio can load on older daemons without theme reporting; optional sync is never a launch failure.
      ready.current = promise.catch(() => undefined);
      void promise.then(() => { failures = 0; }, () => {
        const delay = RETRY_DELAYS_MS[failures++];
        if (!stopped && delay !== undefined) timer = setTimeout(attempt, delay);
      });
    };
    const acted = () => {
      if (stopped || failures <= RETRY_DELAYS_MS.length || (typeof document !== 'undefined' && document.hidden)) return;
      failures = 0;
      attempt();
    };
    const win = typeof window === 'undefined' ? undefined : window;
    win?.addEventListener('focus', acted);
    win?.document.addEventListener('visibilitychange', acted);
    attempt();
    return () => {
      stopped = true; clearTimeout(timer);
      win?.removeEventListener('focus', acted);
      win?.document.removeEventListener('visibilitychange', acted);
    };
  }, [theme, props.host.id, path, profile, send, generation, serverPath, serverProfile]);
  return ready;
}
