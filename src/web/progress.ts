/**
 * The unobtrusive loading animation: a small turning ring, shown while work is under way. It appears only after
 * a moment, so quick work shows nothing. Its label is for assistive technology; the page shows no text.
 */
export function createProgress(label: string): HTMLSpanElement {
  const node = document.createElement("span");
  node.className = "tether-progress";
  node.setAttribute("role", "progressbar");
  node.setAttribute("aria-label", label);
  node.title = label;
  return node;
}
