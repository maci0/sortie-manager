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
/** Whether the stylesheet failed: a failed load left every terminal unstyled with no trace (the chunk itself loaded fine, so no caller saw an error). Set once, named on the next terminal open. */
let xtermCssFailed = false;
function loadXtermCss(): void {
  if (xtermCssLoaded) return;
  xtermCssLoaded = true;
  // `app.ts` `warmDock` may have started this stylesheet in parallel with the
  // chunk: adopt it (its dataset carries a pre-construction failure) instead
  // of injecting a second copy.
  const warmed = document.querySelector<HTMLLinkElement>('link[href$="xterm.css"]');
  if (warmed) {
    if (warmed.dataset.xtermCssFailed) xtermCssFailed = true;
    else warmed.addEventListener("error", () => { xtermCssFailed = true; }, { once: true });
    return;
  }
  const link = document.createElement("link");
  link.rel = "stylesheet";
  link.href = "/xterm.css";
  link.addEventListener("error", () => {
    xtermCssFailed = true;
    console.warn("sortie-manager: terminal stylesheet failed to load, terminals will be unstyled");
  }, { once: true });
  document.head.append(link);
}

/**
 * xterm writes the rules of its DOM renderer and scrollbar into style blocks, which this page's policy
 * (`style-src 'self'`) blocks: text had no monospace font, colors, cursor or selection. The policy allows
 * an adopted sheet, so one carries the same text. Returns the function that removes it.
 */
function adoptXtermStyles(screen: Element): () => void {
  const sheet = new CSSStyleSheet();
  const copy = () => {
    const blocks = [...screen.querySelectorAll("style")];
    for (const b of blocks) watch.observe(b, { childList: true });
    sheet.replaceSync(blocks.map((b) => b.textContent).join("\n"));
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

type XtermCell = { isInverse(): number; isBgDefault(): boolean };
type XtermRows = {
  _themeService?: { colors: { background: unknown } };
  _addStyle?: (e: HTMLElement, css: string) => void;
  _applyMinimumContrast?: (e: HTMLElement, bg: unknown, fg: unknown, cell: XtermCell, ...overrides: unknown[]) => boolean;
};
type XtermRenderer = { _rowFactory?: XtermRows };

/** Prototypes whose contrast check is already wrapped. */
const patched = new WeakSet<object>();

/**
 * xterm's DOM renderer writes 24-bit colors into `style` attributes, which the policy blocks too. It allows
 * the same text set through `style`. For inverse text it also checks the contrast of the foreground color where it
 * draws the background color, which turned dark text on white gray, so it is given the color that it draws.
 * The patched prototype serves every later renderer. Call it after `open`.
 */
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

/** xterm's width table is Unicode 6 and gives an emoji one cell, so the rest of its line stood left of where the program had it. */
function widenEmoji(term: Terminal): void {
  const table = (term as unknown as { _core?: { unicodeService?: { _activeProvider?: { wcwidth: (c: number) => number } } } })._core?.unicodeService?._activeProvider;
  if (!table) return;
  const { wcwidth } = table;
  table.wcwidth = (c) => c > 0x2300 && WIDE_EMOJI.test(String.fromCodePoint(c)) ? 2 : wcwidth(c);
}

/** The most output one terminal keeps waiting for xterm, twice: handed over, and still queued. */
const BACKLOG_BYTES = 8_000_000;

/**
 * Remote output controls terminal links. xterm’s default OSC 8 handler prompts once without
 * checking schemes. Clicking javascript: or data: from a machine or its workloads could
 * execute in this origin with the session cookie. Open only http(s) in a new tab with
 * noopener to sever the opener. Ignore all other schemes. Exported for tests.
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

// Every ANSI slot is a cockpit-plate paint: xterm's stock VOODOO defaults would
// leak a second (framework) palette into remote output. Bright slots reuse
// their normal slots; brightBlack takes the idle step.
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
  magenta: COLORS.route, // terminal ANSI 13 slot; the paint is the periwinkle route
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

/**
 * The size in px at which the browser draws text of `size`. Its minimum font size applies to the letters of the DOM
 * renderer, but not to the canvas where xterm measures a cell, so larger letters stood in cells for the smaller size.
 */
function drawnSize(size: number): number {
  const line = el("div", {}, "0");
  line.style.fontSize = `${size}px`;
  line.style.lineHeight = "1";
  document.body.append(line);
  const drawn = Math.round(line.getBoundingClientRect().height);
  line.remove();
  return Math.max(size, drawn);
}

/** `shown` runs when the tab comes to the front; `dispose` ends its connection. */
type Tab = { tab: HTMLElement; pane: HTMLElement; shown: (focus?: boolean) => void; dispose: () => void };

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
    // Name the count so a folded strip with tabs still open does not read as "no
    // terminals": the user path back is this button, and its label is the only cue.
    const open = this.tabs.size;
    this.toggle.textContent = !on ? "Hide terminals" : open === 1 ? "Show 1 terminal" : open ? `Show ${open} terminals` : "Show terminals";
    this.toggle.setAttribute("aria-expanded", String(!on));
  }

  /** Shows on tab `n` how its session stands: a lamp class, and the words behind it. */
  private mark(n: number, state: string, words: string) {
    const select = this.tabs.get(n)?.tab.querySelector<HTMLElement>(".tab-select");
    const mark = select?.querySelector(".lamp");
    if (!select || !mark) return;
    mark.className = `lamp ${state}`;
    select.title = words;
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
    const pane = document.createElement("div");
    pane.className = "pane";
    pane.id = `pane-${n}`;
    pane.setAttribute("role", "tabpanel");
    pane.hidden = behind;
    const tab = document.createElement("div");
    tab.className = "tab";
    const select = document.createElement("button");
    select.type = "button";
    select.className = "tab-select";
    select.setAttribute("role", "tab");
    select.setAttribute("aria-selected", "false");
    select.tabIndex = -1;
    select.id = `tab-${n}`;
    select.setAttribute("aria-controls", pane.id);
    // No aria-labelledby on the tab itself: self-reference collapses the name in
    // some AT (WCAG 4.1.2) — the tab's text is its accessible name.
    select.append(lamp("busy"), title);
    pane.setAttribute("aria-labelledby", `tab-${n}`);
    pane.tabIndex = -1;
    const close = document.createElement("button");
    close.type = "button";
    close.className = "close shut";
    close.setAttribute("aria-label", `Close ${title}`);
    close.textContent = "Close";
    tab.append(select, close);
    this.tablist.append(tab);
    this.panes.append(pane);
    this.root.classList.add("open");
    const entry: Tab = { tab, pane, shown: () => {}, dispose };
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

  /**
   * Opens a terminal on a server WebSocket path; resolves with the process exit code, null when the connection ended without one.
   * `live` is a connection that runs already. `quiet` leaves the keyboard, the page and the shown terminal where they are.
   */
  open(title: string, path: string, params: Record<string, string>, live?: WebSocket, quiet = false): Promise<number | null> {
    let dispose = () => {};
    const { n, pane, entry } = this.addTab(title, () => dispose(), quiet);
    try {
      return this.openTerm(title, n, pane, entry, path, params, (d) => {
        dispose = d;
      }, live, quiet);
    } catch (e) {
      // A setup throw (xterm open, fit, WebSocket construct) must not leave a blank
      // tab whose close button disposes a no-op: the error reaches the caller
      // (guard/status), and no tab or terminal leaks.
      this.close(n);
      throw e;
    }
  }

  private openTerm(title: string, n: number, pane: HTMLElement, entry: Tab, path: string, params: Record<string, string>, setDispose: (d: () => void) => void, live: WebSocket | undefined, quiet: boolean): Promise<number | null> {
    // A failed stylesheet leaves the terminal usable but unstyled (xterm layout helpers gone): say so at the top of the pane instead of letting it read as a broken terminal. The hint survives term.open (xterm appends its own nodes, it does not clear the pane).
    if (xtermCssFailed) pane.append(el("p", { className: "hint" }, "Terminal styles failed to load, so this terminal is unstyled. Reload the page to retry."));
    // 13px terminal face is --step--1 (0.8125rem) in the pinned mono, like potato labels; xterm takes a number, so quote the step's px.
    // Several ANSI slots share a paint (blue and cyan), and programs set one on the other: 4.5:1 keeps such text readable (WCAG 1.4.3).
    const term = new Terminal({ fontFamily: "'B612 Mono', monospace", fontSize: drawnSize(13), minimumContrastRatio: 4.5, theme: DOM_THEME, cursorBlink: false, scrollback: 5000, screenReaderMode: true, linkHandler: { activate: (_e, uri) => { openTerminalLink(uri); } } });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(pane);
    const screen = defined(pane.querySelector(".xterm-screen"));
    const dropStyles = adoptXtermStyles(screen);
    allowXtermColors(term);
    widenEmoji(term);
    // Xterm's off-screen helper textarea is the keyboard/IME stop for the pane;
    // its bare "Terminal input" name does not say which machine it drives, so
    // name it after the tab (WCAG 4.1.2). The pane itself stays the labeled
    // tabpanel; this only disambiguates the one stop inside it.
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
          // xterm's WebGL renderer disposes itself on a lost context and the DOM renderer takes over
          // (same session). Log the switch once: a silent fallback would read as a frozen terminal.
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
      if (inView) requestAnimationFrame(resize); // xterm's own observer has run by then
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
    const resize = () => {
      if (pane.hidden || !inView) return;
      fit.fit();
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ t: "r", c: term.cols, r: term.rows }));
    };
    const ro = new ResizeObserver(resize);
    let opened = false;
    // The URL carries the size from before the socket opened.
    const connected = () => { opened = true; this.mark(n, "running", "Connected"); resize(); };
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
    let queued = 0;
    const put = (d: string | Uint8Array) => {
      if (queue.length || backlog >= BACKLOG_BYTES) {
        queue.push(d);
        queued += d.length;
        while (queued > BACKLOG_BYTES) queued -= queue.shift()?.length ?? 0;
        return;
      }
      backlog += d.length;
      term.write(d, () => {
        backlog -= d.length;
        if (backlog) return;
        const next = queue;
        queue = [];
        queued = 0;
        for (const q of next) put(q);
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
          // A JSON scalar/null frame carries no command; reading .t of null would throw
          // out of the listener (the server twin guards this shape the same way).
          if (typeof m !== "object" || m === null) return;
          if (m.t === "exit") code = m.code ?? null;
          return;
        }
        // The first output replaces the "Connecting to…" line instead of running on after it.
        if (waiting) term.write("\r\x1b[2K");
        waiting = false;
        put(new Uint8Array(e.data as ArrayBuffer));
      });
      ws.addEventListener("error", () => {
        // The close event that follows already reports the failure in the pane;
        // this handler only keeps the browser from logging an unhandled ws error.
        console.warn("sortie-manager: terminal websocket error");
      });
      ws.addEventListener("close", (e) => {
        // `e.reason` carries the server's refusal (for example, "too many live streams");
        // a bare numeric code tells the user nothing about what to do next. With 1011 the server
        // refused or ended the stream, so an exit code before it is no process's.
        const cut = code === null || e.code === 1011;
        const why = cut ? (e.reason || (opened ? `connection closed (${e.code})` : "sortie-manager did not accept the connection")) : `exited ${code}`;
        // A components update the server took is detached from its tab (keepOnClose), and a second one is refused while it runs.
        const lost = opened && code === null && e.code !== 1011;
        const hint = lost && params.kind === "components" && params.mode !== "check" ? " The update keeps running without this tab. Press Check updates later to see whether it finished." : lost && path === "/ws/launch" ? " The launch may still be running. Look for the machine in the fleet before you launch it again." : cut ? " Close this tab and try again." : code !== 0 ? " See the output above; close this tab when done." : " Close this tab to finish.";
        // The session is over: hide the cursor too. Every open() builds a new Terminal, which shows its own.
        put(`\x1b[?25l\r\n\x1b[2m[${why}]${hint}\x1b[0m\r\n`);
        // The server closes with 1008 and no exit frame for a component check or update that it refuses while one runs.
        const refused = code === null && e.code === 1008;
        this.mark(n, lost && !refused ? "caution" : cut || code !== 0 ? "failed" : "idle", refused ? "Refused" : lost ? "Connection lost" : cut ? "Not connected" : `Exited ${code}`);
        resolve(code);
      });
    });
  }

  private activate(n: number, focusTerm = true, show = true) {
    for (const [k, t] of this.tabs) {
      t.pane.hidden = k !== n;
      const sel = t.tab.querySelector<HTMLElement>(".tab-select");
      sel?.setAttribute("aria-selected", String(k === n));
      sel?.setAttribute("tabindex", k === n ? "0" : "-1");
    }
    const box = this.tabs.get(n)?.tab.getBoundingClientRect();
    const strip = this.tablist.getBoundingClientRect();
    // Tabs that do not fit scroll in their strip. `scrollIntoView` would move the page too when the dock is out of view.
    if (box) this.tablist.scrollLeft += Math.min(box.left - strip.left, Math.max(0, box.right - strip.right));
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
      if (hadFocus) this.tabs.get(next)?.tab.querySelector<HTMLButtonElement>(".tab-select")?.focus();
    }
  }
}
