import { iconSvg } from "./icons";

/**
 * The app's copy button, as the setup notice's prompt and code blocks show it: the copy icon, a tooltip, and a
 * check once copied. Without clipboard access it selects `select`'s text so the person can copy it by hand.
 */
export function createCopyButton(text: string, label: string, select?: Node): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "tether-tool-button tether-copy-button";
  button.innerHTML = iconSvg("copy");
  button.title = label;
  button.setAttribute("aria-label", label);
  button.onclick = async () => {
    try {
      await navigator.clipboard.writeText(text);
      button.innerHTML = iconSvg("circle-check");
      button.title = "Copied";
      button.setAttribute("aria-label", "Copied");
    } catch { if (select) getSelection()?.selectAllChildren(select); }
  };
  return button;
}

/**
 * A command to paste into Terminal, as every message shows one: monospace on its own line, scrolling sideways
 * rather than breaking the path, with the copy button beside it. The button copies exactly what is shown.
 */
export function renderCommand(command: string): HTMLElement {
  const row = document.createElement("span");
  row.className = "tether-command";
  const code = document.createElement("code");
  code.textContent = command;
  row.append(code, createCopyButton(command, "Copy command", code));
  return row;
}
