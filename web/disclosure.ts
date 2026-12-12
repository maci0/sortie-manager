import { el } from "./dom.ts";

// Polls rebuild the dashboard. Preserve only the user's choices for this tab.
const folded = new Set<string>();

export function disclosure(title: string, ...content: HTMLElement[]): HTMLDetailsElement {
  // The folded-memory key folds to NFC, like every other identity comparison in the page
  // (`groupByBackend`, `breakdown`, preset names): a title spelled NFD on one rebuild and
  // NFC on the next is the same card, so its folded choice carries across.
  const key = title.normalize("NFC");
  const heading = el("h3", {}, title);
  heading.style.display = "inline";
  const summary = el("summary", {}, heading);
  summary.dataset.focusKey = `card:${title}`;
  summary.style.lineHeight = "1.6rem";
  const card = el("details", { className: "card", open: !folded.has(key) }, summary, ...content);
  card.style.alignSelf = "start";
  card.addEventListener("toggle", () => {
    if (!card.isConnected) return;
    if (card.open) folded.delete(key);
    else folded.add(key);
  });
  return card;
}
