import { adoptStyles } from "./dom.ts";
import win2k from "./win2k/win2k.min.css" with { type: "text" };
import native from "./win2k/native.min.css" with { type: "text" };
import bridge from "./win2k.css" with { type: "text" };

let loaded = false;

/** Installs the vendored win2kcss sheets and sortie-manager bridge once. Every rule is scoped to `[data-theme="win2k"]`. */
export function loadWin2kTheme(): void {
  if (loaded) return;
  loaded = true;
  adoptStyles(win2k);
  adoptStyles(native);
  adoptStyles(bridge);
}
