import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebglAddon } from "@xterm/addon-webgl";
import "@xterm/xterm/css/xterm.css";
import { COLORS } from "./viz/model.ts";

const THEME = {
  background: COLORS.night,
  foreground: COLORS.text,
  cursor: COLORS.magenta,
  selectionBackground: "#3a1f4a",
  cyan: COLORS.cyan,
  magenta: COLORS.magenta,
  yellow: COLORS.amber,
  red: COLORS.red,
  green: COLORS.green,
};

type Tab = { tab: HTMLElement; pane: HTMLElement; term: Terminal; ws: WebSocket; fit: FitAddon; ro: ResizeObserver };

export class Dock {
  private readonly tabs = new Map<number, Tab>();
  private seq = 0;

  constructor(
    private readonly root: HTMLElement,
    private readonly tablist: HTMLElement,
    private readonly panes: HTMLElement,
    /** Folds the open terminals down to their tab strip. */
    private readonly toggle: HTMLButtonElement,
    /** false in potato mode: terminals use xterm's DOM renderer. */
    private readonly gpu: () => boolean,
  ) {
    toggle.addEventListener("click", () => this.fold(!root.classList.contains("folded")));
  }

  private fold(on: boolean) {
    this.root.classList.toggle("folded", on);
    this.toggle.textContent = on ? "Show" : "Hide";
    this.toggle.setAttribute("aria-expanded", String(!on));
  }

  /** Opens a terminal on a server WebSocket path; resolves with the process exit code. */
  open(title: string, path: string, params: Record<string, string>): Promise<number | null> {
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

    const term = new Terminal({ fontFamily: "'B612 Mono', monospace", fontSize: 13, theme: THEME, cursorBlink: false, scrollback: 5000 });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(pane);
    if (this.gpu()) {
      try {
        const webgl = new WebglAddon();
        webgl.onContextLoss(() => webgl.dispose()); // back to the DOM renderer, same session
        term.loadAddon(webgl);
      } catch {
        // no WebGL2: the DOM renderer xterm started with stays in place
      }
    }
    this.activate(n, select, pane);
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
    const entry: Tab = { tab, pane, term, ws, fit, ro };
    this.tabs.set(n, entry);
    term.onData((d) => ws.readyState === WebSocket.OPEN && ws.send(JSON.stringify({ t: "i", d })));
    select.addEventListener("click", () => this.activate(n, select, pane));
    close.addEventListener("click", () => this.close(n));

    return new Promise((resolve) => {
      let code: number | null = null;
      ws.addEventListener("message", (e) => {
        if (typeof e.data === "string") {
          const m = JSON.parse(e.data) as { t?: string; code?: number };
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

  private activate(n: number, select: HTMLElement, pane: HTMLElement) {
    for (const [k, t] of this.tabs) {
      t.pane.hidden = k !== n;
      t.tab.querySelector(".tab-select")?.setAttribute("aria-selected", String(k === n));
    }
    pane.hidden = false;
    select.setAttribute("aria-selected", "true");
    requestAnimationFrame(() => this.tabs.get(n)?.fit.fit());
    this.tabs.get(n)?.term.focus();
  }

  private close(n: number) {
    const t = this.tabs.get(n);
    if (!t) return;
    t.ro.disconnect();
    t.ws.close();
    t.term.dispose();
    t.tab.remove();
    t.pane.remove();
    this.tabs.delete(n);
    const next = [...this.tabs.keys()].pop();
    if (next === undefined) this.root.classList.remove("open");
    else {
      const nt = this.tabs.get(next);
      const sel = nt?.tab.querySelector<HTMLElement>(".tab-select");
      if (nt && sel) this.activate(next, sel, nt.pane);
    }
  }
}
