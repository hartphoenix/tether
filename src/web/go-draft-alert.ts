import { placeOverlay } from "./overlay";

let open: (() => void) | undefined;
/** Close the held Go's alert, if one is open. */
export function dismissDraftAlert(): void { open?.(); }

/**
 * A Go held by unsent text in the agent's prompt (requirement change 37): a click on it opens this alert, apart
 * from the Go menu. It says why, offers Cancel, and Go to agent chat when that is available. It sits above the
 * Go button, which stays reachable: a double-click sends the Go with the text.
 */
export function openDraftAlert(options: {
  origin: HTMLElement; message: string; notice(message: string): void;
  cancel(): Promise<void>; chat?: { available(): Promise<boolean>; open(): Promise<void> };
}): void {
  dismissDraftAlert();
  const alert = document.createElement("div");
  alert.className = "wm-go-alert tether-menu";
  alert.setAttribute("role", "alertdialog");
  const text = document.createElement("p");
  text.textContent = options.message;
  text.id = `wm-go-alert-${crypto.randomUUID()}`;
  alert.setAttribute("aria-describedby", text.id);
  alert.setAttribute("aria-label", "Go is held");
  const actions = document.createElement("div");
  actions.className = "wm-go-alert-actions";
  const button = (label: string, run: () => Promise<void>) => {
    const node = document.createElement("button");
    node.type = "button";
    node.className = "tether-button";
    node.textContent = label;
    node.onclick = () => { close(); void run().catch(error => options.notice((error as Error).message)); };
    return node;
  };
  actions.append(button("Cancel", options.cancel));
  if (options.chat) {
    const chat = button("Go to agent chat", options.chat.open);
    chat.hidden = true;
    actions.append(chat);
    // Asked on each opening: a session's chat can come and go.
    void options.chat.available().then(available => { if (open === close && available) { chat.hidden = false; place(); } }).catch(() => {});
  }
  alert.append(text, actions);
  document.body.append(alert);
  let stopPlacing = () => {};
  // Placed again when its contents change, as when Go to agent chat appears.
  const place = () => { stopPlacing(); stopPlacing = placeOverlay(alert, { reference: () => options.origin.getBoundingClientRect(), above: true, close: () => close() }); };
  const outside = (event: Event) => { if (!alert.contains(event.target as Node) && event.target !== options.origin) close(); };
  const keyboard = (event: KeyboardEvent) => { if (event.key === "Escape") { event.preventDefault(); close(); options.origin.focus({ preventScroll: true }); } };
  function close() {
    if (open !== close) return;
    open = undefined;
    stopPlacing();
    alert.remove();
    document.removeEventListener("pointerdown", outside, true);
    document.removeEventListener("keydown", keyboard, true);
  }
  open = close;
  place();
  document.addEventListener("pointerdown", outside, true);
  document.addEventListener("keydown", keyboard, true);
}
