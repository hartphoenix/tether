import type { AgentHostStatus } from '../cli/bundle';
import { createMenu } from './menus';
import { iconSvg } from './icons';

type Status = { hosts: AgentHostStatus[]; reload: string };
const names = { claude: 'Claude Code', codex: 'Codex' } as const;
const changes = {
  claude: "Install Tether's plugin in Claude Code and let it run Tether's tools without asking",
  codex: "Install Tether's plugin in Codex",
} as const;
const icon = { connected: 'circle-check', set_up: 'hourglass', differs: 'triangle-alert', available: 'unplug' } as const;

const capitalized = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

function reached(at: string): string {
  const seconds = (new Date(at).getTime() - Date.now()) / 1000;
  if (seconds > -60) return 'Reached Tether just now';
  const format = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });
  for (const [unit, size] of [['day', 86_400], ['hour', 3_600], ['minute', 60]] as const) {
    if (-seconds >= size) return `Reached Tether ${format.format(Math.round(seconds / size), unit)}`;
  }
  return 'Reached Tether just now';
}

/** The reader's connection panel: where each agent host stands, and one click to connect a host Tether was never installed into. */
export function createAgentHosts(options: {
  /** Fresh when the panel opens; the dot on load may reuse the service's last comparison. */
  status(fresh: boolean): Promise<Status>;
  connect(host: string): Promise<{ hosts: AgentHostStatus[]; failed: string[] }>;
}) {
  const root = document.createElement('span');
  root.className = 'wm-agent-hosts';
  root.innerHTML = `<button type="button" class="wm-rail-button" title="Agent connections" aria-label="Agent connections" aria-expanded="false">${iconSvg('plug')}</button>`;
  const trigger = root.querySelector('button')!;
  const panel = document.createElement('div');
  panel.className = 'wm-agent-hosts-panel tether-menu';
  panel.setAttribute('role', 'dialog');
  panel.setAttribute('aria-label', 'Agent connections');
  panel.tabIndex = -1;
  panel.hidden = true;
  document.body.append(panel);
  const dropdown = createMenu(trigger, panel);
  let last: Status | undefined;
  const failures = new Map<string, string[]>();
  let connecting: string | undefined;
  let problem: string | undefined;

  const render = () => {
    const shown = last?.hosts?.filter(host => host.state !== 'not_found') ?? [];
    // Shape carries the attention: a dot on the plug when a host can be connected or differs.
    root.classList.toggle('needs-attention', shown.some(host => host.state === 'available' || host.state === 'differs'));
    panel.replaceChildren();
    if (problem || !last) {
      const line = document.createElement('p');
      line.className = problem ? 'wm-agent-hosts-note tether-menu-error' : 'wm-agent-hosts-note';
      line.textContent = problem ?? 'Checking…';
      panel.append(line);
      return;
    }
    if (!shown.length) {
      const line = document.createElement('p');
      line.className = 'wm-agent-hosts-note';
      line.textContent = 'Neither Claude Code nor Codex was found.';
      panel.append(line);
    }
    for (const host of shown) {
      const row = document.createElement('div');
      row.className = 'wm-agent-host';
      row.dataset.host = host.host;
      row.dataset.state = host.state;
      const mark = document.createElement('span');
      mark.className = 'wm-agent-host-mark';
      mark.innerHTML = iconSvg(icon[host.state as keyof typeof icon]);
      const text = document.createElement('div');
      text.className = 'wm-agent-host-text';
      const name = document.createElement('strong');
      name.textContent = names[host.host];
      text.append(name);
      const details = host.state === 'connected' ? [reached(host.lastReached!)]
        : host.state === 'set_up' ? [last.reload]
        // Under the host's name, its own part needs no prefix; «Claude Code permission:» and the like keep theirs.
        : host.state === 'differs' ? host.differences.map(line => line.startsWith(`${names[host.host]}: `) ? capitalized(line.slice(names[host.host].length + 2)) : line) : [];
      for (const detail of [...details, ...failures.get(host.host) ?? []]) {
        const line = document.createElement('span');
        line.className = 'wm-agent-host-detail';
        line.textContent = detail;
        text.append(line);
      }
      if (host.state === 'connected') text.title = new Date(host.lastReached!).toLocaleString();
      row.append(mark, text);
      if (host.state === 'available') {
        const connect = document.createElement('button');
        connect.type = 'button';
        connect.className = 'tether-button';
        connect.textContent = connecting === host.host ? 'Connecting…' : 'Connect';
        connect.title = changes[host.host];
        connect.disabled = connecting !== undefined;
        connect.addEventListener('click', () => void run(host.host));
        row.append(connect);
      }
      panel.append(row);
    }
  };

  const refresh = async (fresh = false) => {
    try { last = await options.status(fresh); problem = undefined; }
    catch (error) { problem = (error as Error).message; }
    render();
  };
  const run = async (host: string) => {
    connecting = host; failures.delete(host); render();
    try {
      const result = await options.connect(host);
      last = { ...last!, hosts: result.hosts };
      if (result.failed.length) failures.set(host, result.failed);
    } catch (error) { failures.set(host, [(error as Error).message]); }
    connecting = undefined; render();
    // The button is gone once the host is set up; keep focus in the panel.
    panel.focus({ preventScroll: true });
  };
  const place = () => {
    const box = trigger.getBoundingClientRect();
    panel.style.left = `${Math.max(8, Math.min(box.right - panel.offsetWidth, window.innerWidth - panel.offsetWidth - 8))}px`;
    panel.style.top = `${box.bottom + 4}px`;
  };
  trigger.onclick = () => {
    if (!panel.hidden) { dropdown.close(); return; }
    render(); dropdown.open(); place();
    void refresh(true).then(place);
  };
  const close = () => dropdown.close();
  window.addEventListener('resize', close);
  document.addEventListener('wm-before-rail-layout', close);
  void refresh();
  return { root, destroy() { dropdown.destroy(); window.removeEventListener('resize', close); document.removeEventListener('wm-before-rail-layout', close); root.remove(); panel.remove(); } };
}
