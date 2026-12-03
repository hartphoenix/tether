import { iconSvg } from "./icons";

/** What the service sends when a setup step after converting an older store failed (`src/server/setup-notice.ts`). */
export type SetupNotice = { summary: string; backup: string; prompt: string };

const element = (tag: string, className: string, text?: string) => {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};
const icon = (name: Parameters<typeof iconSvg>[0], title?: string) => {
  const node = element("span", "tether-setup-notice-icon");
  node.innerHTML = iconSvg(name);
  if (title) node.title = title;
  return node;
};
const iconButton = (name: Parameters<typeof iconSvg>[0], label: string, className: string) => {
  const button = element("button", `tether-tool-button ${className}`) as HTMLButtonElement;
  button.type = "button";
  button.innerHTML = iconSvg(name);
  button.title = label;
  button.setAttribute("aria-label", label);
  return button;
};

/**
 * The reader's and the Folio's notice, top right, until the user dismisses it: what failed, what's safe, and a prompt
 * for their coding agent. The service keeps the dismissal, so it never shows again for that update.
 */
export function createSetupNotice(api: string) {
  let shown: { notice: HTMLElement; prompt: string } | undefined;
  const remove = () => { shown?.notice.remove(); shown = undefined; };

  const build = (notice: SetupNotice) => {
    const aside = element("aside", "tether-notice tether-notice--warning tether-setup-notice");
    aside.setAttribute("role", "alert");

    const head = element("div", "tether-setup-notice-head");
    const close = iconButton("x", "Dismiss", "tether-setup-notice-close");
    close.onclick = async () => {
      close.disabled = true;
      try {
        const response = await fetch(`${api}/updates/setup-notice/dismiss`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
        if (!response.ok) throw new Error("Dismiss failed");
        remove();
      } catch { close.disabled = false; }
    };
    head.append(icon("unplug"), element("p", "", notice.summary), close);

    const safe = element("div", "tether-setup-notice-safe");
    const line = element("p", "", "Your documents and notes are converted and working. Backup: ");
    line.append(element("code", "", notice.backup));
    safe.append(icon("shield-check"), line);

    const prompt = element("div", "tether-setup-notice-prompt");
    const copy = iconButton("copy", "Copy prompt", "tether-setup-notice-copy");
    const text = element("pre", "", notice.prompt);
    copy.onclick = async () => {
      try {
        await navigator.clipboard.writeText(notice.prompt);
        copy.innerHTML = iconSvg("circle-check");
        copy.title = "Copied";
        copy.setAttribute("aria-label", "Copied");
      } catch {
        // Without clipboard access, select the prompt so the user can copy it.
        getSelection()?.selectAllChildren(text);
      }
    };
    prompt.append(icon("bot", "For your agent"), text, copy);

    aside.append(head, safe, element("p", "tether-setup-notice-instruction", "Copy this prompt and paste it to your coding agent."), prompt);
    return aside;
  };

  return {
    /** Show the notice the update status carries, or remove it once there is none. */
    render(notice: SetupNotice | null | undefined) {
      if (!notice) { remove(); return; }
      if (shown?.prompt === notice.prompt) return;
      remove();
      shown = { notice: build(notice), prompt: notice.prompt };
      document.body.append(shown.notice);
    },
    dispose: remove,
  };
}
