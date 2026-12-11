import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebglAddon } from "@xterm/addon-webgl";
import { showDesktop } from "./desktop.ts";
import { COLORS } from "./viz/model.ts";

/** Xterm's stylesheet, loaded with this chunk so the first paint does not pay for it. */
let xtermCssLoaded = false;
function loadXtermCss(): void {
  if (xtermCssLoaded || document.querySelector('link[href$="xterm.css"]')) return;
  xtermCssLoaded = true;
  const link = document.createElement("link");
  link.rel = "stylesheet";
  link.href = "/xterm.css";
  document.head.append(link);
}

/**
 * Remote output chooses terminal links. xterm's default OSC 8 handler asks once, then
 * opens the URI with no scheme check, so a javascript: (or data:) link printed by a
 * machine, or by anything the machine runs, could execute in this origin on click,
 * with the session cookie. Only http(s) opens, and only in a new tab (noopener severs
 * the opener); everything else is ignored. Exported for tests.
 */
export function openTerminalLink(uri: string): boolean {
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return false;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  window.open(url.href, "_blank", "noopener,noreferrer");
  return true;
}

const THEME = {
  background: COLORS.night,
  foreground: COLORS.text,
  cursor: COLORS.magenta,
  selectionBackground: COLORS.selection,
  cyan: COLORS.cyan,
  magenta: COLORS.magenta,
  yellow: COLORS.amber,
  red: COLORS.red,
  green: COLORS.green,
};

/** `shown` runs when the tab comes to the front; `dispose` ends its connection. */
type Tab = { tab: HTMLElement; pane: HTMLElement; shown: () => void; dispose: () => void };

export class Dock {
  private readonly tabs = new Map<number, Tab>();
  private seq = 0;
  private readonly root: HTMLElement;
  private readonly tablist: HTMLElement;
  private readonly panes: HTMLElement;
  /** Folds the open tabs down to their tab strip. */
  private readonly toggle: HTMLButtonElement;
  /** False in potato mode: terminals use xterm's DOM renderer. */
  private readonly gpu: () => boolean;

  constructor(
    root: HTMLElement,
    tablist: HTMLElement,
    panes: HTMLElement,
    toggle: HTMLButtonElement,
    gpu: () => boolean,
  ) {
    this.root = root;
    this.tablist = tablist;
    this.panes = panes;
    this.toggle = toggle;
    this.gpu = gpu;
    loadXtermCss();
    toggle.addEventListener("click", () => this.fold(!root.classList.contains("folded")));
    // APG tabs: arrows/Home/End move focus; Enter/Space activate (a button's native keys).
    // Roaming focus without activating lets a keyboard user inspect tabs without a
    // terminal's focus() stealing the input and its output (WCAG 2.1.1, 3.2.1).
    this.tablist.addEventListener("keydown", (e) => {
      const keys = [...this.tabs.keys()];
      // Step from the focused tab, not the selected one: after arrows move focus without
      // activating, selected-based stepping would bounce between two tabs (WCAG 2.1.1).
      const focused = (e.target as HTMLElement).closest<HTMLElement>("[id^='tab-']")?.id;
      const cur = focused ? keys.findIndex((k) => `tab-${k}` === focused) : keys.findIndex((k) => this.tabs.get(k)?.tab.querySelector(".tab-select")?.getAttribute("aria-selected") === "true");
      if (cur < 0 || !keys.length) return;
      let next: number | undefined;
      if (e.key === "ArrowRight" || e.key === "ArrowDown") next = keys[(cur + 1) % keys.length];
      else if (e.key === "ArrowLeft" || e.key === "ArrowUp") next = keys[(cur - 1 + keys.length) % keys.length];
      else if (e.key === "Home") next = keys[0];
      else if (e.key === "End") next = keys[keys.length - 1];
      if (next === undefined) return;
      e.preventDefault();
      const sel = this.tabs.get(next)?.tab.querySelector<HTMLButtonElement>(".tab-select");
      if (sel) {
        // Roving tabindex follows focus; activation stays on Enter/Space/click.
        for (const [k, t] of this.tabs) t.tab.querySelector<HTMLElement>(".tab-select")?.setAttribute("tabindex", k === next ? "0" : "-1");
        sel.focus();
      }
    });
  }

  private fold(on: boolean) {
    this.root.classList.toggle("folded", on);
    this.toggle.textContent = on ? "Show terminals" : "Hide terminals";
    this.toggle.setAttribute("aria-expanded", String(!on));
  }

  private addTab(title: string, dispose: () => void): { n: number; pane: HTMLElement; entry: Tab } {
    const n = ++this.seq;
    const pane = document.createElement("div");
    pane.className = "pane";
    pane.id = `pane-${n}`;
    pane.setAttribute("role", "tabpanel");
    const tab = document.createElement("div");
    tab.className = "tab";
    const select = document.createElement("button");
    select.type = "button";
    select.className = "tab-select";
    select.setAttribute("role", "tab");
    select.id = `tab-${n}`;
    select.setAttribute("aria-controls", pane.id);
    select.setAttribute("aria-labelledby", `tab-${n}`);
    select.textContent = title;
    pane.setAttribute("aria-labelledby", `tab-${n}`);
    pane.tabIndex = -1;
    const close = document.createElement("button");
    close.type = "button";
    close.className = "close";
    close.setAttribute("aria-label", `Close ${title}`);
    close.textContent = "×";
    tab.append(select, close);
    this.tablist.append(tab);
    this.panes.append(pane);
    this.root.classList.add("open");
    this.fold(false);
    const entry: Tab = { tab, pane, shown: () => {}, dispose };
    this.tabs.set(n, entry);
    select.addEventListener("click", () => this.activate(n));
    close.addEventListener("click", () => this.close(n));
    return { n, pane, entry };
  }

  /** Opens machine `id`'s desktop in a tab. */
  desktop(title: string, id: string): void {
    let end = () => {};
    const { n, pane } = this.addTab(title, () => end());
    pane.classList.add("desktop");
    end = showDesktop(pane, id, false);
    this.activate(n);
  }

  /** Opens a terminal on a server WebSocket path; resolves with the process exit code. */
  open(title: string, path: string, params: Record<string, string>): Promise<number | null> {
    let dispose = () => {};
    const { n, pane, entry } = this.addTab(title, () => dispose());
    try {
      return this.openTerm(n, pane, entry, title, path, params, (d) => {
        dispose = d;
      });
    } catch (e) {
      // A setup throw (xterm open, fit, WebSocket construct) must not leave a blank
      // tab whose close button disposes a no-op: the error reaches the caller
      // (guard/status), and no tab or terminal leaks.
      this.close(n);
      throw e;
    }
  }

  private openTerm(n: number, pane: HTMLElement, entry: Tab, _title: string, path: string, params: Record<string, string>, setDispose: (d: () => void) => void): Promise<number | null> {
    const term = new Terminal({ fontFamily: "'B612 Mono', monospace", fontSize: 13, theme: THEME, cursorBlink: false, scrollback: 5000, screenReaderMode: true, linkHandler: { activate: (_e, uri) => { openTerminalLink(uri); } } });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(pane);
    // Shift+Tab leaves the terminal pane (xterm turns a bare Tab into a literal tab);
    // the pane ring shows focus has arrived here, from where one more Shift+Tab reaches the tab strip.
    term.attachCustomKeyEventHandler((e) => {
      if (e.type === "keydown" && e.key === "Tab" && e.shiftKey) {
        pane.focus();
        return false;
      }
      return true;
    });
    if (this.gpu()) {
      try {
        const webgl = new WebglAddon();
        webgl.onContextLoss(() => {
          // xterm's WebGL renderer disposes itself on a lost context and the DOM renderer takes over
          // (same session). Log the switch once: a silent fallback would read as a frozen terminal.
          try {
            webgl.dispose();
          } finally {
            console.warn("sortie-manager: terminal WebGL context lost, using the DOM renderer");
          }
        });
        term.loadAddon(webgl);
      } catch (e) {
        // Without WebGL2, keep xterm's initial DOM renderer.
        console.warn("sortie-manager: WebGL renderer unavailable, using the DOM renderer", e);
      }
    }
    entry.shown = () => {
      fit.fit();
      term.focus();
    };
    this.activate(n);
    fit.fit();
    term.write("Connecting…");
    const q = new URLSearchParams({ ...params, cols: String(term.cols), rows: String(term.rows) });
    const ws = new WebSocket(`${location.origin.replace(/^http/, "ws")}${path}?${q}`);
    ws.binaryType = "arraybuffer";
    const ro = new ResizeObserver(() => {
      if (pane.hidden) return;
      fit.fit();
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ t: "r", c: term.cols, r: term.rows }));
    });
    ro.observe(pane);
    setDispose(() => {
      ro.disconnect();
      ws.close();
      term.dispose();
    });
    term.onData((d) => ws.readyState === WebSocket.OPEN && ws.send(JSON.stringify({ t: "i", d })));

    return new Promise((resolve) => {
      let code: number | null = null;
      ws.addEventListener("message", (e) => {
        if (typeof e.data === "string") {
          let m: { t?: string; code?: number };
          try {
            m = JSON.parse(e.data) as typeof m;
          } catch {
            console.warn("sortie-manager: terminal frame is not JSON, ignored", e.data);
            return;
          }
          // A JSON scalar/null frame carries no command; reading .t of null would throw
          // out of the listener (the server twin guards this shape the same way).
          if (typeof m !== "object" || m === null) return;
          if (m.t === "exit") code = m.code ?? null;
          return;
        }
        term.write(new Uint8Array(e.data as ArrayBuffer));
      });
      ws.addEventListener("error", () => {
        // The close event that follows already reports the failure in the pane;
        // this handler only keeps the browser from logging an unhandled ws error.
        console.warn("sortie-manager: terminal websocket error");
      });
      ws.addEventListener("close", (e) => {
        // e.reason carries the server's refusal (e.g. "component update already in progress");
        // a bare numeric code tells the user nothing about what to do next.
        const why = code === null ? (e.reason || `connection closed (${e.code})`) : `exited ${code}`;
        const hint = code === null ? " Close this tab and try again, or open Shell instead." : code !== 0 ? " See the output above; close this tab when done." : " Close this tab to finish.";
        term.write(`\r\n\x1b[2m[${why}]${hint}\x1b[0m\r\n`);
        resolve(code);
      });
    });
  }

  private activate(n: number) {
    for (const [k, t] of this.tabs) {
      t.pane.hidden = k !== n;
      const sel = t.tab.querySelector<HTMLElement>(".tab-select");
      sel?.setAttribute("aria-selected", String(k === n));
      sel?.setAttribute("tabindex", k === n ? "0" : "-1");
    }
    requestAnimationFrame(() => this.tabs.get(n)?.shown());
  }

  private close(n: number) {
    const t = this.tabs.get(n);
    if (!t) return;
    const hadFocus = t.tab.contains(document.activeElement) || t.pane.contains(document.activeElement);
    t.dispose();
    t.tab.remove();
    t.pane.remove();
    this.tabs.delete(n);
    const keys = [...this.tabs.keys()];
    const next = keys.pop();
    if (next === undefined) {
      this.root.classList.remove("open");
      if (hadFocus) this.toggle.focus();
    } else {
      this.activate(next);
      if (hadFocus) this.tabs.get(next)?.tab.querySelector<HTMLButtonElement>(".tab-select")?.focus();
    }
  }
}
