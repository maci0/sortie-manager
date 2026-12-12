import { el } from "./dom.ts";

// Polls rebuild the dashboard. Preserve only the user's choices for this tab.
const folded = new Set<string>();

export function disclosure(title: string, ...content: HTMLElement[]): HTMLDetailsElement {
  const heading = el("h3", {}, title);
  heading.style.display = "inline";
  const summary = el("summary", {}, heading);
  summary.dataset.focusKey = `card:${title}`;
  summary.style.lineHeight = "1.6rem";
  const card = el("details", { className: "card", open: !folded.has(title) }, summary, ...content);
  card.style.alignSelf = "start";
  card.addEventListener("toggle", () => {
    if (!card.isConnected) return;
    if (card.open) folded.delete(title);
    else folded.add(title);
  });
  return card;
}
