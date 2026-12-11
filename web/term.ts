import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebglAddon } from "@xterm/addon-webgl";
import { showDesktop } from "./desktop.ts";
import { COLORS } from "./viz/model.ts";

/** xterm's stylesheet, loaded with this chunk so the first paint does not pay for it. */
let xtermCssLoaded = false;
function loadXtermCss(): void {
  if (xtermCssLoaded || document.querySelector('link[href$="xterm.css"]')) return;
  xtermCssLoaded = true;
  const link = document.createElement("link");
  link.rel = "stylesheet";
  link.href = "/xterm.css";
  document.head.append(link);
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

  constructor(
    private readonly root: HTMLElement,
    private readonly tablist: HTMLElement,
    private readonly panes: HTMLElement,
    /** Folds the open tabs down to their tab strip. */
    private readonly toggle: HTMLButtonElement,
    /** false in potato mode: terminals use xterm's DOM renderer. */
    private readonly gpu: () => boolean,
  ) {
    loadXtermCss();
    toggle.addEventListener("click", () => this.fold(!root.classList.contains("folded")));
  }

  private fold(on: boolean) {
    this.root.classList.toggle("folded", on);
    this.toggle.textContent = on ? "Show" : "Hide";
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
    select.setAttribute("aria-controls", pane.id);
    select.textContent = title;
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
  desktop(title: string, id: string) {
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

    const term = new Terminal({ fontFamily: "'B612 Mono', monospace", fontSize: 13, theme: THEME, cursorBlink: false, scrollback: 5000 });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(pane);
    if (this.gpu()) {
      try {
        const webgl = new WebglAddon();
        webgl.onContextLoss(() => webgl.dispose()); // back to the DOM renderer, same session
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
    const q = new URLSearchParams({ ...params, cols: String(term.cols), rows: String(term.rows) });
    const ws = new WebSocket(`${location.origin.replace(/^http/, "ws")}${path}?${q}`);
    ws.binaryType = "arraybuffer";
    const ro = new ResizeObserver(() => {
      if (pane.hidden) return;
      fit.fit();
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ t: "r", c: term.cols, r: term.rows }));
    });
    ro.observe(pane);
    dispose = () => {
      ro.disconnect();
      ws.close();
      term.dispose();
    };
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
          if (m.t === "exit") code = m.code ?? null;
          return;
        }
        term.write(new Uint8Array(e.data as ArrayBuffer));
      });
      ws.addEventListener("close", (e) => {
        term.write(`\r\n\x1b[2m[${code === null ? `connection closed: ${e.reason || e.code}` : `exited ${code}`}]\x1b[0m\r\n`);
        resolve(code);
      });
    });
  }

  private activate(n: number) {
    for (const [k, t] of this.tabs) {
      t.pane.hidden = k !== n;
      t.tab.querySelector(".tab-select")?.setAttribute("aria-selected", String(k === n));
    }
    requestAnimationFrame(() => this.tabs.get(n)?.shown());
  }

  private close(n: number) {
    const t = this.tabs.get(n);
    if (!t) return;
    t.dispose();
    t.tab.remove();
    t.pane.remove();
    this.tabs.delete(n);
    const next = [...this.tabs.keys()].pop();
    if (next === undefined) this.root.classList.remove("open");
    else this.activate(next);
  }
}
