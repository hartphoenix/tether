/**
 * The unobtrusive loading animation: a small turning ring, shown while work is under way. It appears only after
 * a moment, so quick work shows nothing. Its label is for assistive technology; the page shows no text.
 */
export function createProgress(label: string): HTMLSpanElement {
  const node = document.createElement("span");
  node.className = "tether-progress";
  node.setAttribute("role", "progressbar");
  setProgressStatus(node, label);
  return node;
}

/** One line saying what the work is, shown on hover and read by assistive technology. */
export function setProgressStatus(node: HTMLElement, label: string): void {
  if (node.title === label) return;
  node.title = label;
  node.setAttribute("aria-label", label);
  node.setAttribute("aria-valuetext", label);
}
