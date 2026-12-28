import win2kCore from "./win2k/win2k-core.min.css" with { type: "text" };
import win2kDisplays from "./win2k/displays.min.css" with { type: "text" };
import native from "./win2k/native.min.css" with { type: "text" };
import bridge from "./win2k.css" with { type: "text" };

let sheets: CSSStyleSheet[] | null = null;
let active = false;

function getSheets(): CSSStyleSheet[] {
  if (!sheets) {
    sheets = [win2kCore, win2kDisplays, native, bridge].map((css) => {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(css);
      return sheet;
    });
  }
  return sheets;
}

/** Installs the vendored win2kcss sheets and sortie-manager bridge. Every rule is scoped to `[data-theme="win2k"]`. */
export function loadWin2kTheme(): void {
  if (active || typeof document === "undefined" || !("adoptedStyleSheets" in document)) return;
  active = true;
  document.adoptedStyleSheets = [...document.adoptedStyleSheets, ...getSheets()];
}

/** Removes the Win2K sheets when dark mode is active so dark-mode style recalcs pay zero Win2K selector overhead. */
export function unloadWin2kTheme(): void {
  if (!active || !sheets || typeof document === "undefined" || !("adoptedStyleSheets" in document)) return;
  active = false;
  const drop = new Set(sheets);
  document.adoptedStyleSheets = document.adoptedStyleSheets.filter((s) => !drop.has(s));
}

/** Lays every scrolled box out again: WebKit keeps the scroll bars a box already has when `::-webkit-scrollbar` rules start or stop matching. */
export function renewScrollbars(): void {
  const boxes = [...document.querySelectorAll<HTMLElement>("body, body *")].filter((e) => e.scrollHeight > e.clientHeight && getComputedStyle(e).overflowY === "auto");
  for (const box of boxes) box.style.overflowY = "hidden";
  for (const box of boxes) { void box.offsetWidth; box.style.overflowY = ""; }
}
