import { el } from "./dom.ts";

// Polls rebuild the dashboard: what the user folded stays folded, for as long as this page is open.
const folded = new Set<string>();

export function disclosure(title: string, ...content: HTMLElement[]): HTMLDetailsElement {
  // In NFC, so that a title spelled in NFD the next time is still the same card.
  const key = title.normalize("NFC");
  const heading = el("h3", {}, title);
  heading.style.display = "inline";
  const summary = el("summary", {}, heading);
  summary.dataset.focusKey = `card:${title}`;
  summary.style.lineHeight = "1.6rem";
  const card = el("details", { className: "card", open: !folded.has(key) }, summary, ...content);
  card.addEventListener("toggle", () => {
    if (!card.isConnected) return;
    if (card.open) folded.delete(key);
    else folded.add(key);
  });
  return card;
}
