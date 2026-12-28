import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebglAddon } from "@xterm/addon-webgl";
import { defined } from "../defined.ts";
import { showDesktop } from "./desktop.ts";
import { lamp } from "./dialog.ts"; // and the styles of the dock with it
import { el } from "./dom.ts";
import { COLORS } from "./viz/model.ts";

/** Xterm's stylesheet, loaded with this chunk so the first paint does not pay for it. */
let xtermCssLoaded = false;
/** Whether the stylesheet failed: the next terminal to open says so. */
let xtermCssFailed = false;
function loadXtermCss(): void {
  if (xtermCssLoaded) return;
  xtermCssLoaded = true;
  // `warmDock` in `app.ts` may have asked for it already; its dataset then says whether that failed.
  const warmed = document.querySelector<HTMLLinkElement>('link[href$="xterm.css"]');
  if (warmed) {
    if (warmed.dataset.xtermCssFailed) xtermCssFailed = true;
    else warmed.addEventListener("error", () => { xtermCssFailed = true; }, { once: true });
    return;
  }
  const link = el("link", { rel: "stylesheet", href: "/xterm.css" });
  link.addEventListener("error", () => {
    xtermCssFailed = true;
    console.warn("sortie-manager: terminal stylesheet failed to load, terminals will be unstyled");
  }, { once: true });
  document.head.append(link);
}

/** Mirrors xterm's CSP-blocked inline `<style>` blocks into an adopted `CSSStyleSheet`. Returns cleanup. */
function adoptXtermStyles(screen: Element): () => void {
  const sheet = new CSSStyleSheet();
  const observed = new WeakSet<Element>();
  let lastCss = "";
  const copy = () => {
    const blocks = [...screen.querySelectorAll("style")];
    for (const b of blocks) {
      if (!observed.has(b)) {
        observed.add(b);
        watch.observe(b, { childList: true });
      }
    }
    const nextCss = blocks.map((b) => b.textContent).join("\n");
    if (nextCss === lastCss) return;
    lastCss = nextCss;
    sheet.replaceSync(nextCss);
  };
  const watch = new MutationObserver(copy);
  watch.observe(screen, { childList: true }); // a lost WebGL context brings a new renderer with its own blocks
  copy();
  document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
  return () => {
    watch.disconnect();
    document.adoptedStyleSheets = document.adoptedStyleSheets.filter((s) => s !== sheet);
  };
}

/** Breaks a line at its spaces where a terminal of `cols` columns would break inside a word. */
export function wrapWords(line: string, cols: number): string {
  const lines: string[] = [];
  let last = "";
  for (const word of line.split(" ")) {
    if (last && last.length + 1 + word.length > cols) {
      lines.push(last);
      last = word;
    } else last = last ? `${last} ${word}` : word;
  }
  return [...lines, last].join("\r\n");
}

type XtermCell = { isInverse(): number; isBgDefault(): boolean };
type XtermRows = {
  _themeService?: { colors: { background: unknown } };
  _addStyle?: (e: HTMLElement, css: string) => void;
  _applyMinimumContrast?: (e: HTMLElement, bg: unknown, fg: unknown, cell: XtermCell, ...overrides: unknown[]) => boolean;
};
type XtermRenderer = { _rowFactory?: XtermRows };

/** Prototypes whose contrast check is already wrapped. */
const patched = new WeakSet<object>();

/** Patches xterm's DOM renderer prototype once post-`open()` to set 24-bit colors via `.style` (CSP-safe) and fix inverse-text contrast. */
function allowXtermColors(term: Terminal): void {
  const core = (term as unknown as { _core?: { _renderService?: { _renderer?: { value?: XtermRenderer } } } })._core;
  const rows = core?._renderService?._renderer?.value?._rowFactory;
  if (!rows) return;
  const proto = Object.getPrototypeOf(rows) as XtermRows;
  if (proto._addStyle) proto._addStyle = (e, css) => { e.style.cssText += `${css};`; };
  const check = proto._applyMinimumContrast;
  if (check && !patched.has(proto)) {
    patched.add(proto);
    proto._applyMinimumContrast = function (e, bg, fg, cell, ...overrides) {
      const drawn = cell.isInverse() && cell.isBgDefault() ? this._themeService?.colors.background ?? fg : fg;
      return check.call(this, e, bg, drawn, cell, ...overrides);
    };
  }
}

/** The emoji that programs count as two cells (glibc `wcwidth`). A flag is two of these characters, one cell each. */
const WIDE_EMOJI = /(?!\p{RI})\p{Emoji_Presentation}/u;

/** xterm's width table is Unicode 6 and gives an emoji one cell, which would put the rest of its line left of where the program has it. */
function widenEmoji(term: Terminal): void {
  const table = (term as unknown as { _core?: { unicodeService?: { _activeProvider?: { wcwidth: (c: number) => number } } } })._core?.unicodeService?._activeProvider;
  if (!table) return;
  const { wcwidth } = table;
  table.wcwidth = (c) => c > 0x2300 && WIDE_EMOJI.test(String.fromCodePoint(c)) ? 2 : wcwidth(c);
}

/** The most output one terminal keeps waiting for xterm, twice: handed over, and still queued. */
const BACKLOG_BYTES = 8_000_000;

/** OSC 8 link handler: opens only `http:`/`https:` in a new tab with `noopener` (blocks `javascript:`/`data:`). */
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

// Every ANSI slot has a color of the page: a slot left out would take xterm's own. Bright slots
// repeat the normal ones; brightBlack is the idle color.
const THEME = {
  background: COLORS.night,
  foreground: COLORS.text,
  cursor: COLORS.route,
  selectionBackground: COLORS.selection,
  black: COLORS.night,
  red: COLORS.red,
  green: COLORS.green,
  yellow: COLORS.amber,
  blue: COLORS.cyan,
  magenta: COLORS.route, // the page has no magenta: periwinkle
  cyan: COLORS.cyan,
  white: COLORS.text,
  brightBlack: COLORS.idle,
  brightRed: COLORS.red,
  brightGreen: COLORS.green,
  brightYellow: COLORS.amber,
  brightBlue: COLORS.cyan,
  brightMagenta: COLORS.route,
  brightCyan: COLORS.cyan,
  brightWhite: COLORS.text,
};
/** The DOM renderer puts the selection in place of a cell's background, so dark text needs another color there. WebGL mixes the two and dark text stays readable. */
const DOM_THEME = { ...THEME, selectionForeground: COLORS.text };

/** Measured rendered px size for `size` (accounts for browser minimum font size affecting DOM cells). */
const drawnFontCache = new Map<number, number>();
function drawnSize(size: number): number {
  const hit = drawnFontCache.get(size);
  if (hit !== undefined) return hit;
  const line = el("div", {}, "0");
  line.style.fontSize = `${size}px`;
  line.style.lineHeight = "1";
  document.body.append(line);
  const drawn = Math.round(line.getBoundingClientRect().height);
  line.remove();
  const out = Math.max(size, drawn);
  drawnFontCache.set(size, out);
  return out;
}

/** `shown` runs when the tab comes to the front; `dispose` ends its connection. */
type Tab = { tab: HTMLElement; select: HTMLButtonElement; lamp: Element | null; pane: HTMLElement; shown: (focus?: boolean) => void; dispose: () => void };

export class Dock {
  private readonly tabs = new Map<number, Tab>();
  private seq = 0;
  /** What held focus when the first tab opened; it gets focus back when the last one closes. */
  private opener: Element | null = null;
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
    drawnFontCache.clear();
    loadXtermCss();
    toggle.addEventListener("click", () => this.fold(!root.classList.contains("folded")));
    // APG tabs: arrows, Home and End move the focus; Enter and Space, a button's own keys, open the
    // tab. Opening on focus would put the next key into that terminal (WCAG 2.1.1, 3.2.1).
    this.tablist.addEventListener("keydown", (e) => {
      const keys = [...this.tabs.keys()];
      // From the focused tab: the arrows do not move the selected one, so from that one they would go
      // back and forth between two tabs (WCAG 2.1.1).
      const focused = (e.target as HTMLElement).closest<HTMLElement>("[id^='tab-']")?.id;
      const cur = focused ? keys.findIndex((k) => `tab-${k}` === focused) : keys.findIndex((k) => this.tabs.get(k)?.select.getAttribute("aria-selected") === "true");
      if (cur < 0 || !keys.length) return;
      let next: number | undefined;
      if (e.key === "ArrowRight" || e.key === "ArrowDown") next = keys[(cur + 1) % keys.length];
      else if (e.key === "ArrowLeft" || e.key === "ArrowUp") next = keys[(cur - 1 + keys.length) % keys.length];
      else if (e.key === "Home") next = keys[0];
      else if (e.key === "End") next = keys[keys.length - 1];
      if (next === undefined) return;
      e.preventDefault();
      const sel = this.tabs.get(next)?.select;
      if (sel) {
        // Roving tabindex follows focus; activation stays on Enter/Space/click.
        for (const [k, t] of this.tabs) t.select.setAttribute("tabindex", k === next ? "0" : "-1");
        sel.focus();
      }
    });
  }

  private fold(on: boolean) {
    this.root.classList.toggle("folded", on);
    // The count says that a folded strip still has terminals.
    const open = this.tabs.size;
    this.toggle.textContent = !on ? "Hide terminals" : open === 1 ? "Show 1 terminal" : open ? `Show ${open} terminals` : "Show terminals";
    this.toggle.setAttribute("aria-expanded", String(!on));
  }

  /** Shows on tab `n` how its session stands: a lamp class, and the words behind it. */
  private mark(n: number, state: string, words: string) {
    const entry = this.tabs.get(n);
    if (!entry?.lamp) return;
    entry.lamp.className = `lamp ${state}`;
    entry.select.title = words;
  }

  /** The pane of the tab opened last. */
  get newest(): HTMLElement | undefined {
    return [...this.tabs.values()].at(-1)?.pane;
  }

  /** `quiet` puts the tab behind the one that is shown, if there is one, and leaves a folded dock folded. */
  private addTab(title: string, dispose: () => void, quiet = false): { n: number; pane: HTMLElement; entry: Tab } {
    const n = ++this.seq;
    const behind = quiet && this.tabs.size > 0;
    if (!this.tabs.size) this.opener = document.activeElement;
    const pane = el("div", { className: "pane", id: `pane-${n}`, role: "tabpanel", hidden: behind, tabIndex: -1, "aria-labelledby": `tab-${n}` });
    // No aria-labelledby on the tab: some screen readers find no name in one that points at itself (WCAG 4.1.2). Its text is its name.
    const mark = lamp("busy");
    const select = el("button", { type: "button", className: "tab-select", role: "tab", tabIndex: -1, id: `tab-${n}`, "aria-selected": "false", "aria-controls": pane.id }, mark, title);
    const closeLabel = `Close ${title}`;
    const close = el("button", { type: "button", className: "close shut", "aria-label": closeLabel }, "Close");
    const tab = el("div", { className: "tab" }, select, close);
    this.tablist.append(tab);
    this.panes.append(pane);
    this.root.classList.add("open");
    const entry: Tab = { tab, select, lamp: mark, pane, shown: () => {}, dispose };
    this.tabs.set(n, entry);
    this.fold(behind && this.root.classList.contains("folded"));
    select.addEventListener("click", () => { this.fold(false); this.activate(n); }); // the strip stays in view when folded
    close.addEventListener("click", () => this.close(n));
    return { n, pane, entry };
  }

  /** Opens machine `id`'s desktop in a tab. */
  desktop(title: string, id: string): void {
    let end = () => {};
    const { n, pane } = this.addTab(title, () => end());
    pane.classList.add("desktop");
    end = showDesktop(pane, id, false, undefined, (state, words) => this.mark(n, state, words));
    this.activate(n);
  }

  /** Opens a terminal WS tab (reuses optional `live` socket; `quiet` keeps current focus/tab); resolves exit code or `null`. */
  open(title: string, path: string, params: Record<string, string>, live?: WebSocket, quiet = false): Promise<number | null> {
    let dispose = () => {};
    const { n, pane, entry } = this.addTab(title, () => dispose(), quiet);
    try {
      return this.openTerm(title, n, pane, entry, path, params, (d) => {
        dispose = d;
      }, live, quiet);
    } catch (e) {
      // Else a blank tab would stay, with a close button that does nothing. The caller shows the error.
      this.close(n);
      throw e;
    }
  }

  private openTerm(title: string, n: number, pane: HTMLElement, entry: Tab, path: string, params: Record<string, string>, setDispose: (d: () => void) => void, live: WebSocket | undefined, quiet: boolean): Promise<number | null> {
    // Without the sheet the terminal works, but looks broken: say so above it. `term.open` adds to the pane and keeps this.
    if (xtermCssFailed) pane.append(el("p", { className: "hint" }, "Terminal styles failed to load, so this terminal is unstyled. Reload the page to retry."));
    // 13 px is --step--1 (0.8125rem); xterm takes a number.
    // Several ANSI slots share a paint (blue and cyan), and programs set one on the other: 4.5:1 keeps such text readable (WCAG 1.4.3).
    const term = new Terminal({ fontFamily: "'B612 Mono', monospace", fontSize: drawnSize(13), minimumContrastRatio: 4.5, theme: DOM_THEME, cursorBlink: false, scrollback: 5000, screenReaderMode: true, linkHandler: { activate: (_e, uri) => { openTerminalLink(uri); } } });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(pane);
    const screen = defined(pane.querySelector(".xterm-screen"));
    const dropStyles = adoptXtermStyles(screen);
    allowXtermColors(term);
    widenEmoji(term);
    // Keys go to a textarea that xterm keeps out of sight, named only "Terminal input": say which terminal it is (WCAG 4.1.2).
    const field = pane.querySelector<HTMLTextAreaElement>(".xterm-helper-textarea");
    field?.setAttribute("aria-label", `Terminal input for ${title}`);
    // With its accessibility tree on, xterm drops text that comes without a key: from an emoji picker, or dictated.
    let keyDown = false;
    field?.addEventListener("keydown", () => { keyDown = true; });
    field?.addEventListener("keyup", () => { keyDown = false; });
    field?.addEventListener("blur", () => { keyDown = false; }); // the key went up elsewhere
    field?.addEventListener("input", (e) => {
      const { data, inputType } = e as InputEvent;
      if (data && inputType === "insertText" && !keyDown) term.input(data);
    });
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
          // The DOM renderer takes over in the same session; the console says so.
          try {
            webgl.dispose();
          } finally {
            term.options.theme = DOM_THEME;
            console.warn("sortie-manager: terminal WebGL context lost, using the DOM renderer");
          }
        });
        term.loadAddon(webgl);
        term.options.theme = THEME;
      } catch (e) {
        // Without WebGL2, keep xterm's initial DOM renderer.
        console.warn("sortie-manager: WebGL renderer unavailable, using the DOM renderer", e);
      }
    }
    // Out of view, xterm goes on with the old drawing height. With fewer rows it then takes the next output for
    // a scroll by the user and no longer follows it. So a new size waits until the terminal is in view.
    let inView = true;
    const view = new IntersectionObserver((e) => {
      inView = e.at(-1)?.isIntersecting ?? true;
      if (inView) requestAnimationFrame(() => resize()); // xterm's own observer has run by then
    });
    view.observe(screen);
    entry.shown = (focus = true) => { if (focus) term.focus(); };
    if (!pane.hidden) this.activate(n, !quiet, !quiet);
    fit.fit();
    term.write(`Connecting to ${title}…`);
    this.mark(n, "busy", "Connecting");
    const q = new URLSearchParams({ ...params, cols: String(term.cols), rows: String(term.rows) });
    const ws = live ?? new WebSocket(`${location.origin.replace(/^http/, "ws")}${path}?${q}`);
    ws.binaryType = "arraybuffer";
    let lastPaneW = 0;
    let lastPaneH = 0;
    const resize = (force = false) => {
      if (pane.hidden || !inView) return;
      const pw = pane.clientWidth;
      const ph = pane.clientHeight;
      if (!force && pw > 0 && ph > 0 && pw === lastPaneW && ph === lastPaneH) return;
      lastPaneW = pw;
      lastPaneH = ph;
      fit.fit();
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ t: "r", c: term.cols, r: term.rows }));
    };
    const ro = new ResizeObserver(() => resize());
    // The font loads on first use. Until then xterm measures its cells on the next font in the list, whose letters are
    // narrower: the last column was cut off. It measures again only for another value.
    const mono = "13px 'B612 Mono'";
    if (!document.fonts.check(mono)) document.fonts.load(mono).then(() => {
      if (!pane.isConnected) return;
      term.options.fontFamily = "'B612 Mono', ui-monospace, monospace";
      lastPaneW = 0; // out of view, the next `resize` fits it
      resize();
    }, () => {}); // not loaded: the cells fit the font that stands in
    let opened = false;
    // The URL carries the size from before the socket opened.
    const connected = () => { opened = true; this.mark(n, "running", "Connected"); resize(true); };
    if (live) connected();
    else ws.addEventListener("open", connected);
    ro.observe(pane);
    setDispose(() => {
      ro.disconnect();
      view.disconnect();
      ws.close();
      term.dispose();
      dropStyles();
    });
    // xterm throws away what comes in past a backlog of 50 MB: the end of a long listing, and the prompt after Ctrl+C.
    // Skip the oldest waiting output instead, which the scrollback of 5,000 lines would drop anyway.
    let backlog = 0;
    let queue: (string | Uint8Array)[] = [];
    let queueHead = 0;
    let queued = 0;
    const put = (d: string | Uint8Array) => {
      if (queueHead < queue.length || backlog >= BACKLOG_BYTES) {
        queue.push(d);
        queued += d.length;
        while (queued > BACKLOG_BYTES && queueHead < queue.length) {
          const dropped = queue[queueHead];
          queue[queueHead++] = "";
          queued -= dropped?.length ?? 0;
        }
        if (queueHead === queue.length) {
          queue = [];
          queueHead = 0;
        } else if (queueHead >= 64 && queueHead * 2 >= queue.length) {
          queue = queue.slice(queueHead);
          queueHead = 0;
        }
        return;
      }
      backlog += d.length;
      term.write(d, () => {
        backlog -= d.length;
        if (backlog) return;
        const next = queue;
        const from = queueHead;
        queue = [];
        queueHead = 0;
        queued = 0;
        for (let i = from; i < next.length; i++) put(defined(next[i]));
      });
    };
    term.onData((d) => ws.readyState === WebSocket.OPEN && ws.send(JSON.stringify({ t: "i", d })));

    return new Promise((resolve) => {
      let code: number | null = null;
      let waiting = true;
      ws.addEventListener("message", (e) => {
        if (typeof e.data === "string") {
          let m: { t?: string; code?: number };
          try {
            m = JSON.parse(e.data) as typeof m;
          } catch {
            console.warn("sortie-manager: terminal frame is not JSON, ignored", e.data);
            return;
          }
          // "null" and "42" are valid JSON too.
          if (typeof m !== "object" || m === null) return;
          if (m.t === "exit") code = m.code ?? null;
          return;
        }
        // The first output replaces the "Connecting to…" text, which takes two lines on a phone.
        if (waiting) term.write("\x1b[H\x1b[J");
        waiting = false;
        put(new Uint8Array(e.data as ArrayBuffer));
      });
      ws.addEventListener("error", () => {
        // The close event that follows writes the reason into the pane.
        console.warn("sortie-manager: terminal websocket error");
      });
      ws.addEventListener("close", (e) => {
        // `e.reason` is the server's own refusal (such as "too many live streams"), where a code says
        // nothing. With 1011 the server refused or ended the stream, so an exit code before it is no process's.
        const cut = code === null || e.code === 1011;
        const why = cut ? (e.reason || (opened ? `connection closed (${e.code})` : "sortie-manager did not accept the connection")) : `exited ${code}`;
        // A components update the server took is detached from its tab (keepOnClose), and a second one is refused while it runs.
        const lost = opened && code === null && e.code !== 1011;
        const hint = lost && params.kind === "components" && params.mode !== "check" ? " The update keeps running without this tab. Press Check updates later to see whether it finished." : lost && path === "/ws/launch" ? " The launch may still be running. Look for the machine in the fleet before you launch it again." : cut ? " Close this tab and try again." : code !== 0 ? " See the output above; close this tab when done." : " Close this tab to finish.";
        // The session is over: hide the cursor too. Every open() builds a new Terminal, which shows its own.
        put(`\x1b[?25l\r\n\x1b[2m${wrapWords(`[${why}]${hint}`, term.cols)}\x1b[0m\r\n`);
        // The server closes with 1008 and no exit frame for a component check or update that it refuses while one runs.
        const refused = code === null && e.code === 1008;
        this.mark(n, lost && !refused ? "caution" : cut || code !== 0 ? "failed" : "idle", refused ? "Refused" : lost ? "Connection lost" : cut ? "Not connected" : `Exited ${code}`);
        resolve(code);
      });
    });
  }

  private activate(n: number, focusTerm = true, show = true) {
    // Read tab geometry BEFORE unhiding the pane so scrolling the tab strip never forces layout of the new pane.
    if (this.tabs.size > 1) {
      const box = this.tabs.get(n)?.tab.getBoundingClientRect();
      const strip = this.tablist.getBoundingClientRect();
      // Tabs that do not fit scroll in their strip. `scrollIntoView` would move the page too when the dock is out of view.
      if (box) this.tablist.scrollLeft += Math.min(box.left - strip.left, Math.max(0, box.right - strip.right));
    }
    for (const [k, t] of this.tabs) {
      t.pane.hidden = k !== n;
      t.select.setAttribute("aria-selected", String(k === n));
      t.select.setAttribute("tabindex", k === n ? "0" : "-1");
    }
    requestAnimationFrame(() => {
      if (!this.tabs.has(n)) return;
      if (show) this.root.scrollIntoView({ block: "nearest" }); // on a small screen the dock is below the page
      this.tabs.get(n)?.shown(focusTerm);
    });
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
    // Closing a background tab leaves the shown one in front.
    const shown = keys.find((k) => !this.tabs.get(k)?.pane.hidden);
    const next = shown ?? keys.at(-1);
    // Keep the folded toggle's count current when its dock stays folded.
    if (this.root.classList.contains("folded")) this.fold(true);
    if (next === undefined) {
      this.root.classList.remove("open");
      // The closed dock hides its own toggle, so focus goes back to the page.
      if (hadFocus) {
        if (this.opener instanceof HTMLElement) this.opener.focus({ preventScroll: true });
        if (document.activeElement === document.body) document.getElementById("machine-title")?.focus({ preventScroll: true });
      }
    } else {
      if (shown === undefined) this.activate(next, !hadFocus);
      if (hadFocus) this.tabs.get(next)?.select.focus();
    }
  }
}
