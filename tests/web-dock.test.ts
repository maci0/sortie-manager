import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { FitAddon } from "@xterm/addon-fit";
import { WebglAddon } from "@xterm/addon-webgl";
import { Terminal } from "@xterm/xterm";
import { readFileSync } from "node:fs";
import { showDesktop } from "../web/desktop.ts";
import { mountPanes } from "../web/panes.ts";
import { Dock, wrapWords } from "../web/term.ts";
import { FakeElement, installDom, settle } from "./fixtures/fake-dom.ts";
import { fakeTimers } from "./fixtures/fake-timers.ts";

// The terminal dock and the desktop pane, with their sockets and the noVNC client driven by hand.

class Socket {
  static readonly OPEN = 1;
  static all: Socket[] = [];
  readyState = 0;
  sent: string[] = [];
  readonly url: string;
  private readonly on: [string, (e: unknown) => void][] = [];
  constructor(url: string) { this.url = url; Socket.all.push(this); }
  addEventListener(type: string, fn: (e: unknown) => void) { this.on.push([type, fn]); }
  send(frame: string) { this.sent.push(frame); }
  close() { this.readyState = 3; }
  fire(type: string, event: unknown = {}) {
    if (type === "open") this.readyState = Socket.OPEN;
    for (const [t, fn] of this.on) if (t === type) fn(event);
  }
}

/** The members of noVNC's `RFB` that `web/desktop.ts` uses. It has no `error` event. */
class Client extends EventTarget {
  static last: Client;
  ended = false;
  pasted: string[] = [];
  constructor() { super(); Client.last = this; }
  disconnect() { this.ended = true; }
  focus() {}
  clipboardPasteFrom(text: string) { this.pasted.push(text); }
  tell(type: string, detail: unknown = {}) { this.dispatchEvent(new CustomEvent(type, { detail })); }
}
void mock.module("/novnc/core/rfb.js", () => ({ default: Client }));

/** A constructed sheet, and the observers of `web/term.ts` with what each observes. */
class Sheet { text = ""; replaceSync(css: string) { this.text = css; } }
class Watcher {
  static all: Watcher[] = [];
  readonly on = new Set<unknown>();
  readonly run: (records?: unknown[]) => void;
  constructor(run: (records?: unknown[]) => void) { this.run = run; Watcher.all.push(this); }
  observe(target: unknown) { this.on.add(target); }
  disconnect() { this.on.clear(); }
}
class SizeWatcher extends Watcher {}
class ViewWatcher extends Watcher {}
const watcher = (kind: typeof Watcher) => Watcher.all.find((w) => w instanceof kind);
const sheets = () => (dom.document as unknown as { adoptedStyleSheets: Sheet[] }).adoptedStyleSheets;
/** Xterm's `open` puts a screen element, with style blocks, into the pane. */
const openXterm = () => spyOn(Terminal.prototype, "open").mockImplementation((pane) => {
  pane.insertAdjacentHTML("beforeend", `<div class="xterm-screen"><style>.xterm-fg-1 {}</style></div>`);
});

let dom: ReturnType<typeof installDom>;
let clipboard: PromiseWithResolvers<string>;
let fonts: { ready: boolean; loaded: PromiseWithResolvers<FontFace[]> };
beforeEach(() => {
  Socket.all = [];
  Watcher.all = [];
  clipboard = Promise.withResolvers<string>();
  dom = installDom({
    WebSocket: Socket,
    location: { origin: "http://127.0.0.1:7777" },
    navigator: { clipboard: { readText: () => clipboard.promise } },
    ResizeObserver: SizeWatcher,
    IntersectionObserver: ViewWatcher,
    CSSStyleSheet: Sheet,
    MutationObserver: Watcher,
    requestAnimationFrame: (fn: () => void) => { fn(); return 0; },
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    localStorage: { getItem: () => null, setItem() {} },
  });
  fonts = { ready: true, loaded: Promise.withResolvers<FontFace[]>() };
  Object.assign(dom.document, { adoptedStyleSheets: [], fonts: { check: () => fonts.ready, load: () => fonts.loaded.promise } });
});
afterEach(() => { mock.restore(); dom.restore(); });

function dock(gpu = () => false) {
  const { document } = dom;
  document.body.insertAdjacentHTML("beforeend", `<h1 id="machine-title" tabindex="-1">Machine</h1><button type="button" id="opener">Desktop</button>
    <div class="dock"><button type="button" id="dock-toggle">Show terminals</button><div id="tabs"></div><div id="panes"></div></div>`);
  const root = document.querySelector(".dock") as FakeElement;
  // `style.css`: `.dock:not(.open) { display: none; }`
  document.concealed = (e) => e === root && !root.classList.contains("open");
  const as = (e: FakeElement) => e as unknown as HTMLElement;
  const d = new Dock(as(root), as(dom.get("tabs")), as(dom.get("panes")), as(dom.get("dock-toggle")) as HTMLButtonElement, gpu);
  const tab = (title: string) => root.querySelectorAll(".tab").find((t) => t.querySelector(".tab-select")?.textContent === title) as FakeElement;
  const press = (e: FakeElement | null) => { e?.focus(); e?.click(); };
  return {
    d,
    select: (title: string) => press(tab(title).querySelector(".tab-select")),
    close: (title: string) => press(tab(title).querySelector(".close")),
    shown: () => root.querySelectorAll(".tab-select").filter((t) => t.getAttribute("aria-selected") === "true").map((t) => t.textContent),
    visiblePanes: () => dom.get("panes").children.filter((p) => !p.hidden).length,
  };
}

test("a tab picked in the folded dock unfolds it", () => {
  const k = dock();
  for (const title of ["one", "two"]) k.d.desktop(title, "20261211-122115");
  const root = dom.document.querySelector(".dock") as FakeElement;
  dom.get("dock-toggle").click();
  expect(root.classList.contains("folded")).toBe(true);
  expect(dom.get("dock-toggle").textContent).toBe("Show 2 terminals");
  k.select("one");
  expect(root.classList.contains("folded")).toBe(false);
  expect([k.shown(), dom.get("dock-toggle").textContent]).toEqual([["one"], "Hide terminals"]);
});

test("closing a background tab keeps the shown one in front and focus in the strip", () => {
  const k = dock();
  for (const title of ["one", "two", "three"]) k.d.desktop(title, "20261211-122115");
  k.select("one");
  k.close("two");
  expect(k.shown()).toEqual(["one"]);
  expect(k.visiblePanes()).toBe(1);
  expect(dom.document.activeElement.textContent).toBe("one");
  k.close("one");
  expect(k.shown()).toEqual(["three"]);
  expect(k.visiblePanes()).toBe(1);
});

test("closing the last tab returns focus to what opened the dock, or to the machine heading", () => {
  const k = dock();
  dom.get("opener").focus();
  k.d.desktop("one", "20261211-122115");
  k.d.desktop("two", "20261211-122115");
  k.close("two");
  k.close("one");
  expect(dom.document.activeElement.id).toBe("opener");
  k.d.desktop("three", "20261211-122115");
  dom.get("opener").disabled = true;
  k.close("three");
  expect(dom.document.activeElement.id).toBe("machine-title");
});

test("a terminal resized while its socket was connecting sends its size when the socket opens", () => {
  let size: [number, number] = [80, 24];
  openXterm();
  spyOn(FitAddon.prototype, "fit").mockImplementation(function (this: FitAddon) {
    (this as unknown as { _terminal: Terminal })._terminal.resize(size[0], size[1]);
  });
  const k = dock();
  void k.d.open("shell", "/ws/term", { kind: "shell", id: "20261211-122115" });
  const [ws] = Socket.all;
  if (!ws) throw new Error("no socket");
  expect(new URL(ws.url).searchParams.get("cols")).toBe("80");
  size = [120, 40];
  ws.fire("open");
  expect(ws.sent.map((f) => JSON.parse(f))).toEqual([{ t: "r", c: 120, r: 40 }]);
  k.close("shell");
});

test("a terminal out of view takes its new size once it is back in view", () => {
  let size: [number, number] = [80, 32];
  openXterm();
  spyOn(FitAddon.prototype, "fit").mockImplementation(function (this: FitAddon) {
    (this as unknown as { _terminal: Terminal })._terminal.resize(size[0], size[1]);
  });
  const k = dock();
  void k.d.open("shell", "/ws/term", { kind: "shell", id: "20261211-122115" });
  const [ws] = Socket.all;
  ws?.fire("open");
  const sizes = () => ws?.sent.splice(0).map((f) => JSON.parse(f).r);
  expect(sizes()).toEqual([32]);
  // xterm has stopped drawing. Resized now, it would stop following the output.
  watcher(ViewWatcher)?.run([{ isIntersecting: false }]);
  size = [120, 15];
  watcher(SizeWatcher)?.run();
  k.select("shell");
  expect(sizes()).toEqual([]);
  watcher(ViewWatcher)?.run([{ isIntersecting: true }]);
  expect(sizes()).toEqual([15]);
  k.close("shell");
  expect(watcher(ViewWatcher)?.on.size).toBe(0);
});

test("output that comes faster than xterm draws loses its oldest part, never its end", () => {
  openXterm();
  spyOn(FitAddon.prototype, "fit").mockImplementation(() => {});
  const done: (() => void)[] = [];
  const wrote: (string | Uint8Array)[] = [];
  let ahead = 0;
  let most = 0;
  spyOn(Terminal.prototype, "write").mockImplementation((data, drawn) => {
    if (!drawn) return;
    wrote.push(data);
    ahead += data.length;
    most = Math.max(most, ahead);
    done.push(() => { ahead -= data.length; drawn(); });
  });
  void dock().d.open("shell", "/ws/term", { kind: "shell", id: "20261211-122115" });
  const [ws] = Socket.all;
  ws?.fire("open");
  const MB = 1_000_000;
  for (let n = 0; n < 60; n++) ws?.fire("message", { data: new Uint8Array(MB).fill(n).buffer });
  ws?.fire("message", { data: JSON.stringify({ t: "exit", code: 0 }) });
  ws?.fire("close", { code: 1000, reason: "process exited" });
  while (done.length) done.shift()?.();
  // xterm throws past 50 MB.
  expect(most).toBeLessThan(10 * MB);
  expect(wrote.slice(0, -1).map((d) => d[0])).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 53, 54, 55, 56, 57, 58, 59]);
  expect(String(wrote.at(-1))).toContain("exited 0");
});

test("24-bit colors, which the page's policy blocks as style attributes, apply through script", () => {
  // The installed xterm: its DOM renderer writes them in this one method.
  const xterm = readFileSync(new URL("../node_modules/@xterm/xterm/lib/xterm.mjs", import.meta.url), "utf8");
  expect(xterm.match(/setAttribute\("style"/g)).toHaveLength(1);
  expect(xterm).toMatch(/_addStyle\((\w),(\w)\)\{\1\.setAttribute\("style",/);
  expect(xterm).toMatch(/\{[^{}]*this\._rowFactory=/);
  class Rows { _addStyle(e: FakeElement, css: string) { e.setAttribute("style", css); } }
  const rows = new Rows();
  spyOn(Terminal.prototype, "open").mockImplementation(function (this: Terminal, pane) {
    pane.insertAdjacentHTML("beforeend", `<div class="xterm-screen"></div>`);
    Object.assign((this as unknown as { _core: object })._core, { _renderService: { _renderer: { value: { _rowFactory: rows } } } });
  });
  spyOn(FitAddon.prototype, "fit").mockImplementation(() => {});
  spyOn(Terminal.prototype, "write").mockImplementation(() => {});
  void dock().d.open("shell", "/ws/term", { kind: "shell", id: "20261211-122115" });
  const span = dom.document.createElement("span");
  span.style.cssText = "";
  rows._addStyle(span, "background-color:#faf0c8");
  rows._addStyle(span, "color:#ff7800");
  expect([span.style.cssText, span.getAttribute("style")]).toEqual(["background-color:#faf0c8;color:#ff7800;", null]);
});

test("an emoji takes the two cells that programs count for it", async () => {
  const opened = openXterm();
  spyOn(FitAddon.prototype, "fit").mockImplementation(() => {});
  void dock().d.open("shell", "/ws/term", { kind: "shell", id: "20261211-122115" });
  const term = opened.mock.contexts.at(-1) as unknown as Terminal;
  const cells = async (text: string) => {
    await new Promise<void>((done) => { term.write(`\r${text}`, done); });
    return term.buffer.active.cursorX;
  };
  // What glibc's `wcwidth` says of each. A flag is two characters of one cell, and a joined emoji the sum of its parts.
  for (const [text, width] of [["✅", 2], ["🙂🚀", 4], ["日本", 4], ["é→│", 3], ["⚠", 1], ["🇩🇪", 2], ["👩\u200d👧", 4]] as const) expect([text, await cells(text)]).toEqual([text, width]);
});

test("text that comes without a key reaches the program once", () => {
  spyOn(Terminal.prototype, "open").mockImplementation((pane) => {
    pane.insertAdjacentHTML("beforeend", `<div class="xterm-screen"></div><textarea class="xterm-helper-textarea"></textarea>`);
  });
  spyOn(FitAddon.prototype, "fit").mockImplementation(() => {});
  void dock().d.open("shell", "/ws/term", { kind: "shell", id: "20261211-122115" });
  const [ws] = Socket.all;
  ws?.fire("open");
  const field = dom.get("panes").querySelector("textarea") as FakeElement;
  const input = (inputType: string, data: string | null) => field.fire("input", { inputType, data });
  const typed = () => ws?.sent.map((f) => JSON.parse(f)).filter((m) => m.t === "i").map((m) => m.d);
  input("insertText", "✅");
  // Xterm itself sends a key, a composition and a paste.
  field.fire("keydown");
  input("insertText", "a");
  field.fire("keyup");
  input("insertCompositionText", "日本");
  input("insertFromPaste", null);
  expect(typed()).toEqual(["✅"]);
  input("insertText", "dictated words");
  expect(typed()).toEqual(["✅", "dictated words"]);
  // The key that opened an emoji picker goes up over there.
  field.fire("keydown");
  field.fire("blur");
  input("insertText", "😀");
  expect(typed()).toEqual(["✅", "dictated words", "😀"]);
});

test("the shown tab scrolls into a full strip", () => {
  const k = dock();
  const strip = dom.get("tabs");
  // A strip 250 px wide from x = 12, tabs of 100 px.
  strip.getBoundingClientRect = () => ({ left: 12, right: 262 });
  spyOn(FakeElement.prototype, "getBoundingClientRect").mockImplementation(function (this: FakeElement) {
    const left = 12 + strip.children.indexOf(this) * 100 - strip.scrollLeft;
    return { left, right: left + 100 };
  });
  const at = (step: () => void) => { step(); return strip.scrollLeft; };
  expect(at(() => k.d.desktop("one", "20261211-122115"))).toBe(0);
  expect(at(() => k.d.desktop("two", "20261211-122115"))).toBe(0);
  expect(at(() => k.d.desktop("three", "20261211-122115"))).toBe(50);
  expect(at(() => k.d.desktop("four", "20261211-122115"))).toBe(150);
  expect(at(() => k.select("three"))).toBe(150);
  expect(at(() => k.select("one"))).toBe(0);
  // The next shown tab is the last one, out of view on the right.
  expect(at(() => k.close("one"))).toBe(50);
});

test("a focus ring in a scrolling panel is drawn inside it, and a selected tab shows its own in forced colors", () => {
  const css = readFileSync("web/panels.css", "utf8");
  expect(css).toContain("\n.tab :focus-visible { outline-offset: -2px; }");
  expect(readFileSync("web/machine.css", "utf8")).toContain("\n#log-search-results:focus-visible { outline-offset: -2px; }");
  const forced = css.slice(css.indexOf("@media (forced-colors: active)"));
  expect(forced.slice(0, forced.indexOf("\n}"))).toContain('.tab-select[aria-selected="true"]:focus-visible { outline-width: 4px; outline-offset: -4px; }');
});

test("the history and a terminal keep their own palette in forced colors", () => {
  // The canvas paints its own dark ground: on that of a light contrast theme the bright line would vanish.
  const history = readFileSync("web/history.css", "utf8");
  expect(history.slice(history.indexOf("@media (forced-colors: active)"))).toContain(":where(.history) .history-graph, :where(.history) .cursor, :where(.history) .flag { forced-color-adjust: none; }");
  expect(readFileSync("web/history.ts", "utf8")).toContain("ctx.fillStyle = COLORS.night;\n  ctx.fillRect(0, 0, width, height);");
  // Forced colors would take the cursor, the selection, reverse video and all colors from a terminal without Full graphics.
  const css = readFileSync("web/panels.css", "utf8");
  const forced = css.slice(css.indexOf("@media (forced-colors: active)"));
  const rules = forced.slice(0, forced.indexOf("\n}"));
  expect(rules).toContain(".pane .xterm { forced-color-adjust: none; background: var(--night); }");
  // The terminal's own background would cover a ring drawn inside the pane.
  expect(rules).toContain("\n  .dock:has(.pane:focus-within) .dock-bar { border-bottom-color: Highlight; }");
});

test("selected reverse video stays readable in both renderers", () => {
  const opened = openXterm();
  const webgl = spyOn(WebglAddon.prototype, "activate").mockImplementation(() => {});
  spyOn(FitAddon.prototype, "fit").mockImplementation(() => {});
  spyOn(console, "warn").mockImplementation(() => {});
  // The DOM renderer keeps the text's color on the selection: dark on dark. WebGL mixes the backgrounds, and light text would fade.
  const light = () => (opened.mock.contexts.at(-1) as unknown as Terminal).options.theme?.selectionForeground;
  void dock().d.open("shell", "/ws/term", { kind: "shell", id: "20261211-122115" });
  expect(light()).toBe("#f2f5ff");
  void dock(() => true).d.open("shell", "/ws/term", { kind: "shell", id: "20261211-122115" });
  expect(light()).toBeUndefined();
  (webgl.mock.contexts[0] as unknown as { _onContextLoss: { fire(): void } })._onContextLoss.fire();
  expect(light()).toBe("#f2f5ff");
});

test("a terminal takes the font size that the browser draws under its minimum font size", () => {
  const opened = openXterm();
  spyOn(FitAddon.prototype, "fit").mockImplementation(() => {});
  const size = (drawn: number) => {
    const rect = spyOn(FakeElement.prototype, "getBoundingClientRect").mockReturnValue({ left: 0, right: 0, height: drawn } as never);
    void dock().d.open("shell", "/ws/term", { kind: "shell", id: "20261211-122115" });
    rect.mockRestore();
    return (opened.mock.contexts.at(-1) as unknown as Terminal).options.fontSize;
  };
  expect([size(20), size(14.0057), size(12.9897), size(0)]).toEqual([20, 14, 13, 13]);
});

test("xterm's style blocks, which the page's policy blocks, apply through an adopted sheet", () => {
  openXterm();
  spyOn(FitAddon.prototype, "fit").mockImplementation(() => {});
  const k = dock();
  void k.d.open("shell", "/ws/term", { kind: "shell", id: "20261211-122115" });
  const css = () => sheets().map((s) => s.text);
  expect(css()).toEqual([".xterm-fg-1 {}"]);
  const [watch] = Watcher.all;
  const screen = dom.document.querySelector(".xterm-screen") as FakeElement;
  // A new theme rewrites the block; a lost WebGL context brings a renderer with another one.
  const block = screen.querySelector("style") as FakeElement;
  block.textContent = ".xterm-fg-2 {}";
  expect(watch?.on.has(block)).toBe(true);
  watch?.run();
  expect(css()).toEqual([".xterm-fg-2 {}"]);
  const late = dom.document.createElement("style");
  late.textContent = ".xterm-cursor {}";
  screen.append(late);
  expect(watch?.on.has(screen)).toBe(true);
  watch?.run();
  expect(css()).toEqual([".xterm-fg-2 {}\n.xterm-cursor {}"]);
  expect(watch?.on.has(late)).toBe(true);
  k.close("shell");
  expect([css(), watch?.on.size]).toEqual([[], 0]);
});

test("a terminal opened before its font is there measures its cells again when it is", async () => {
  openXterm();
  const fit = spyOn(FitAddon.prototype, "fit").mockImplementation(() => {});
  spyOn(Terminal.prototype, "write").mockImplementation(() => {});
  fonts.ready = false;
  const k = dock();
  const family = spyOn(Terminal.prototype, "options", "get");
  void k.d.open("shell ledger", "/ws/term", { kind: "shell" });
  const ws = Socket.all.at(-1);
  ws?.fire("open");
  fit.mockClear();
  const sent = ws?.sent.length ?? 0;
  fonts.loaded.resolve([]);
  await fonts.loaded.promise;
  await Promise.resolve();
  expect(family).toHaveBeenCalled();
  expect(fit).toHaveBeenCalledTimes(1);
  expect(ws?.sent.slice(sent)).toEqual([JSON.stringify({ t: "r", c: 80, r: 24 })]); // the machine gets the new size
});

test("on a phone the reason a terminal ended breaks between words, and its first output replaces all of the connecting text", () => {
  expect(wrapWords("[exited 1] See the output above; close this tab when done.", 40)).toBe("[exited 1] See the output above; close\r\nthis tab when done.");
  expect(wrapWords("[exited 0] Close this tab to finish.", 40)).toBe("[exited 0] Close this tab to finish.");
  expect(wrapWords(`${"x".repeat(12)} no`, 10)).toBe(`${"x".repeat(12)}\r\nno`); // no space to break at: the terminal does
  openXterm();
  spyOn(FitAddon.prototype, "fit").mockImplementation(() => {});
  const wrote = spyOn(Terminal.prototype, "write").mockImplementation(() => {});
  void dock().d.open("session shell mobile-api", "/ws/term", { kind: "session" });
  const ws = Socket.all.at(-1);
  ws?.fire("open");
  wrote.mockClear();
  ws?.fire("message", { data: new TextEncoder().encode("$ ").buffer });
  // Home, then clear to the end: `\x1b[2K` clears one line, and this text can take two.
  expect(wrote.mock.calls[0]?.[0]).toBe("\x1b[H\x1b[J");
});

test("a terminal says why it ended, and that its work runs on only where it does", () => {
  openXterm();
  spyOn(FitAddon.prototype, "fit").mockImplementation(() => {});
  const wrote = spyOn(Terminal.prototype, "write").mockImplementation(() => {});
  const k = dock();
  const ending = (params: Record<string, string>, opened: boolean, exit: number | null, close: { code: number; reason: string }, path = "/ws/term") => {
    void k.d.open("tab", path, params);
    const ws = Socket.all.at(-1);
    if (opened) ws?.fire("open");
    if (exit !== null) ws?.fire("message", { data: JSON.stringify({ t: "exit", code: exit }) });
    ws?.fire("close", close);
    return /\[(?!\d+m|\?)(.*?)\](.*?)\./.exec(String(wrote.mock.lastCall?.[0]))?.slice(1, 3);
  };
  const update = { kind: "components", mode: "update" };
  const again = " Close this tab and try again"; // not "open Shell": the same server would refuse that too
  // `src/server.ts` at `STREAMING_MAX`, and a sortie that cannot run.
  expect(ending({ kind: "shell" }, true, -1, { code: 1011, reason: "too many live streams" })).toEqual(["too many live streams", again]);
  expect(ending(update, true, -1, { code: 1011, reason: "cannot run sortie" })).toEqual(["cannot run sortie", again]);
  // Refused before the upgrade, or no server: nothing was started.
  expect(ending(update, false, null, { code: 1006, reason: "" })).toEqual(["sortie-manager did not accept the connection", again]);
  expect(ending({ kind: "shell" }, true, null, { code: 1006, reason: "" })).toEqual(["connection closed (1006)", again]);
  // A stalled reader: the server ends the update with its socket.
  expect(ending(update, true, null, { code: 1011, reason: "terminal reader stalled" })).toEqual(["terminal reader stalled", again]);
  expect(ending(update, true, null, { code: 1006, reason: "" })).toEqual(["connection closed (1006)", " The update keeps running without this tab"]);
  // The server lets a launch run on too, so these words do not ask for another try.
  expect(ending({ idem: "k" }, true, null, { code: 1006, reason: "" }, "/ws/launch")).toEqual(["connection closed (1006)", " The launch may still be running"]);
  expect(ending({ idem: "k" }, true, -1, { code: 1011, reason: "cannot run sortie" }, "/ws/launch")).toEqual(["cannot run sortie", again]);
  expect(ending({ kind: "shell" }, true, 1, { code: 1000, reason: "process exited" })).toEqual(["exited 1", " See the output above; close this tab when done"]);
});

test("a launch handed to the dock keeps its connection, and in the background takes no focus and scrolls nothing", async () => {
  openXterm();
  spyOn(FitAddon.prototype, "fit").mockImplementation(() => {});
  const wrote = spyOn(Terminal.prototype, "write").mockImplementation(() => {});
  const took = spyOn(Terminal.prototype, "focus").mockImplementation(() => {});
  const seen = spyOn(FakeElement.prototype, "scrollIntoView");
  const k = dock();
  const live = new Socket("ws://127.0.0.1:7777/ws/launch");
  live.fire("open");
  const code = k.d.open("launch site", "/ws/launch", {}, live as unknown as WebSocket, true);
  expect(Socket.all).toEqual([live]); // a second connection would be a second launch
  expect(JSON.parse(live.sent.at(-1) ?? "null")).toMatchObject({ t: "r" }); // the form guessed its size
  expect(took).not.toHaveBeenCalled();
  expect(seen).not.toHaveBeenCalled();
  live.fire("message", { data: new TextEncoder().encode("provisioning").buffer });
  expect(wrote.mock.lastCall?.[0]).toEqual(new TextEncoder().encode("provisioning"));
  live.fire("message", { data: JSON.stringify({ t: "exit", code: 0 }) });
  live.fire("close", { code: 1000, reason: "" });
  expect(await code).toBe(0);
  void k.d.open("launch docs", "/ws/launch", {}, live as unknown as WebSocket);
  expect(took).toHaveBeenCalled();
  expect(seen).toHaveBeenCalled();
  // Behind the terminal that is shown, in a folded dock too.
  void k.d.open("launch tools", "/ws/launch", {}, live as unknown as WebSocket, true);
  expect([k.shown(), k.visiblePanes(), k.d.newest?.hidden]).toEqual([["launch docs"], 1, true]);
  dom.get("dock-toggle").click();
  void k.d.open("launch lab", "/ws/launch", {}, live as unknown as WebSocket, true);
  expect([dom.get("dock-toggle").textContent, k.shown()]).toEqual(["Show 4 terminals", ["launch docs"]]);
  k.select("launch tools");
  expect([dom.get("dock-toggle").textContent, k.shown(), k.visiblePanes()]).toEqual(["Hide terminals", ["launch tools"], 1]);
});

test("a terminal ends with the code of its program, and without one where the connection ended first", async () => {
  openXterm();
  spyOn(FitAddon.prototype, "fit").mockImplementation(() => {});
  spyOn(Terminal.prototype, "write").mockImplementation(() => {});
  const k = dock();
  const ended = (close: { code: number; reason: string }, exit?: number) => {
    const code = k.d.open("tab", "/ws/term", { kind: "components" });
    const ws = Socket.all.at(-1);
    ws?.fire("open");
    if (exit !== undefined) ws?.fire("message", { data: JSON.stringify({ t: "exit", code: exit }) });
    ws?.fire("close", close);
    return code;
  };
  expect(await ended({ code: 1008, reason: "components update already in progress" })).toBeNull();
  expect(await ended({ code: 1008, reason: "Local machine budget is 1" }, 2)).toBe(2); // refused before anything ran
  expect(await ended({ code: 1006, reason: "" })).toBeNull();
});

test("a tab shows how its session stands, and opening or picking one brings the dock into view", async () => {
  openXterm();
  spyOn(FitAddon.prototype, "fit").mockImplementation(() => {});
  spyOn(Terminal.prototype, "write").mockImplementation(() => {});
  const seen = spyOn(FakeElement.prototype, "scrollIntoView");
  const k = dock();
  const open = (title: string) => { void k.d.open(title, "/ws/term", { kind: "shell" }); return Socket.all.at(-1) as Socket; };
  const state = (title: string) => {
    const tab = dom.get("tabs").querySelectorAll(".tab-select").find((t) => t.textContent === title);
    return [tab?.querySelector(".lamp")?.className, (tab as unknown as HTMLElement).title];
  };
  const shell = open("shell");
  // On a small screen the dock is below the page, and the keys already went to it.
  expect(seen.mock.contexts).toEqual([dom.document.querySelector(".dock")] as never);
  expect(state("shell")).toEqual(["lamp busy", "Connecting"]);
  shell.fire("open");
  expect(state("shell")).toEqual(["lamp running", "Connected"]);
  shell.fire("close", { code: 1006, reason: "" });
  expect(state("shell")).toEqual(["lamp caution", "Connection lost"]);
  for (const [title, code, words] of [["ended", 0, ["lamp idle", "Exited 0"]], ["broken", 2, ["lamp failed", "Exited 2"]]] as const) {
    const ws = open(title);
    ws.fire("open");
    ws.fire("message", { data: JSON.stringify({ t: "exit", code }) });
    ws.fire("close", { code: 1000, reason: "" });
    expect(state(title)).toEqual([...words]);
  }
  open("refused").fire("close", { code: 1006, reason: "" });
  expect(state("refused")).toEqual(["lamp failed", "Not connected"]);
  seen.mockClear();
  k.select("shell");
  expect(seen).toHaveBeenCalledTimes(1);
});

async function desktop(thumbnail = false) {
  const timers = fakeTimers();
  const pane = dom.document.createElement("div");
  pane.tabIndex = -1;
  dom.document.body.append(pane);
  showDesktop(pane as unknown as HTMLElement, "20261211-122115", thumbnail, timers);
  await settle();
  await new Promise((r) => setTimeout(r));
  const button = (label: string) => pane.querySelectorAll("button").find((b) => b.textContent === label) as FakeElement;
  return { pane, button, timers, note: () => pane.querySelector(".desktop-note")?.textContent, said: () => pane.querySelector("[role=alert]")?.textContent };
}

test("a refused desktop shows the server's reason", async () => {
  const d = await desktop();
  Socket.all.at(-1)?.fire("close", { code: 1011, reason: "no VNC server on port 5901" });
  Client.last.tell("disconnect", { clean: false });
  expect(d.note()).toBe("No desktop: no VNC server on port 5901. Press Reconnect to try again.");
  expect(d.button("Reconnect").disabled).toBe(false);
  // Without a reason the likely cause is named: the machine was asked only once the socket opened.
  d.button("Reconnect").click();
  await new Promise((r) => setTimeout(r));
  Client.last.tell("disconnect", { clean: false });
  expect(d.note()).toBe("No desktop: sortie-manager did not accept the connection. Press Reconnect to try again.");
  d.button("Reconnect").click();
  await new Promise((r) => setTimeout(r));
  Socket.all.at(-1)?.fire("open");
  Client.last.tell("disconnect", { clean: false });
  expect(d.note()).toBe("No desktop: the machine's VNC server did not answer. Press Reconnect to try again.");
});

test("a desktop that ends after connecting says so, with the reason when there is one", async () => {
  const d = await desktop();
  Client.last.tell("connect");
  Client.last.tell("disconnect", { clean: true });
  expect(d.note()).toBe("Desktop disconnected. Press Reconnect to connect again.");
  d.button("Reconnect").click();
  await new Promise((r) => setTimeout(r));
  Client.last.tell("connect");
  Socket.all.at(-1)?.fire("close", { code: 1011, reason: "desktop reader stalled" });
  Client.last.tell("disconnect", { clean: false });
  expect(d.note()).toBe("Desktop disconnected: desktop reader stalled. Press Reconnect to connect again.");
});

test("a VNC server that wants a password ends the attempt and says why", async () => {
  const d = await desktop();
  const client = Client.last;
  client.tell("credentialsrequired", { types: ["password"] });
  expect(client.ended).toBe(true);
  client.tell("disconnect", { clean: true });
  expect(d.note()).toBe("No desktop: the VNC server asks for a password, which this page cannot send. Press Reconnect to try again.");
  expect(d.button("Reconnect").disabled).toBe(false);
});

test("a VNC server that asks to confirm its key ends the attempt and says why", async () => {
  const d = await desktop();
  Client.last.tell("serververification", { type: "RSA" });
  expect(Client.last.ended).toBe(true);
  Client.last.tell("disconnect", { clean: true });
  expect(d.note()).toBe("No desktop: the VNC server asks to confirm its key, which this page cannot do. Press Reconnect to try again.");
});

test("a VNC server that accepts and then says nothing is given up after a minute", async () => {
  const d = await desktop();
  Socket.all.at(-1)?.fire("open");
  d.timers.advance(59_999);
  expect(Client.last.ended).toBe(false);
  d.timers.advance(1);
  expect(Client.last.ended).toBe(true);
  Client.last.tell("disconnect", { clean: true });
  expect(d.note()).toBe("No desktop: the machine's VNC server did not answer. Press Reconnect to try again.");
  // One that shows its desktop in time stays.
  d.button("Reconnect").click();
  await new Promise((r) => setTimeout(r));
  Client.last.tell("connect");
  d.timers.advance(120_000);
  expect(Client.last.ended).toBe(false);
});

test("a VNC server that did answer is not said to be silent", async () => {
  const d = await desktop();
  Socket.all.at(-1)?.fire("open");
  Socket.all.at(-1)?.fire("message");
  Client.last.tell("disconnect", { clean: false });
  expect(d.note()).toBe("No desktop: the VNC server uses a login or a version this page does not support. Press Reconnect to try again.");
  // The limit is another cause.
  d.button("Reconnect").click();
  await new Promise((r) => setTimeout(r));
  Socket.all.at(-1)?.fire("open");
  Socket.all.at(-1)?.fire("message");
  d.timers.advance(60_000);
  Client.last.tell("disconnect", { clean: true });
  expect(d.note()).toBe("No desktop: the VNC server did not finish connecting within a minute. Press Reconnect to try again.");
});

test("the keyboard gets into the desktop with a button and out with Ctrl+Alt+Shift", async () => {
  const d = await desktop();
  const keyboard = d.button("Keyboard");
  expect(keyboard.disabled).toBe(true);
  Client.last.tell("connect");
  const canvas = dom.document.createElement("canvas");
  canvas.tabIndex = -1;
  d.pane.querySelector(".desktop-screen")?.append(canvas);
  Client.last.focus = () => canvas.focus();
  keyboard.focus();
  keyboard.click();
  expect(dom.document.activeElement).toBe(canvas);
  expect(d.said()).toBe("Typing goes to the desktop. Press Ctrl+Alt+Shift to come back here.");
  let altGr = false;
  const press = (type: "keydown" | "keyup", ...codes: string[]) => {
    // With `grp:alt_shift_toggle` the second of the two comes under another name: only the code tells the key.
    for (const code of codes) canvas.fire(type, { code, key: code === "ShiftLeft" ? "ISO_Next_Group" : code, getModifierState: () => altGr });
    d.timers.advance(1);
  };
  const chord = ["ControlLeft", "AltLeft", "ShiftLeft"];
  // A shortcut of the remote desktop that holds the three as well is not the way out.
  press("keydown", ...chord, "KeyR");
  press("keyup", "KeyR", ...chord);
  expect(dom.document.activeElement).toBe(canvas);
  press("keydown", ...chord, "MetaLeft");
  press("keyup", ...chord, "MetaLeft");
  expect(dom.document.activeElement).toBe(canvas);
  // On Windows, AltGr comes as Ctrl and Alt.
  altGr = true;
  press("keydown", ...chord);
  press("keyup", ...chord);
  expect(dom.document.activeElement).toBe(canvas);
  altGr = false;
  press("keydown", ...chord);
  press("keyup", "ShiftLeft", "AltLeft");
  expect(dom.document.activeElement).toBe(canvas); // the others are still down
  press("keyup", "ControlLeft");
  expect(dom.document.activeElement).toBe(keyboard);
  expect(d.said()).toBe("");
  // A key that goes up in another window is not told here, and does not lock the way out.
  keyboard.click();
  press("keydown", "AltLeft");
  keyboard.focus();
  expect(d.said()).toBe("");
  keyboard.click();
  press("keydown", "ShiftRight", "ControlRight", "AltLeft");
  press("keyup", "ShiftRight", "ControlRight", "AltLeft");
  expect(dom.document.activeElement).toBe(keyboard);
});

test("on a touch screen, Keyboard says that it is for a connected one", async () => {
  (globalThis as { matchMedia: unknown }).matchMedia = (query: string) => ({ matches: query === "(hover: none) and (pointer: coarse)", addEventListener() {} });
  const d = await desktop();
  Client.last.tell("connect");
  d.button("Keyboard").click();
  expect(d.said()).toBe("Typing on a connected keyboard goes to the desktop; the on-screen keyboard does not open for it. Press Ctrl+Alt+Shift to come back here.");
});

test("Send clipboard says what becomes of characters that VNC has no place for", async () => {
  const d = await desktop();
  Client.last.tell("connect");
  for (const [text, said] of [["caf\u00e9", ""], ["\u20ac 5 \u4f60", " A VNC server that takes only Western European characters gets ? for the others."]] as const) {
    clipboard = Promise.withResolvers<string>();
    d.button("Send clipboard").click();
    clipboard.resolve(text);
    await settle();
    expect(Client.last.pasted.at(-1)).toBe(text);
    expect(d.said()).toBe(`Clipboard text sent to the machine.${said}`);
  }
});

test("Send clipboard says when there is no text in it", async () => {
  const d = await desktop();
  Client.last.tell("connect");
  d.button("Send clipboard").click();
  clipboard.resolve("");
  await settle();
  expect(Client.last.pasted).toEqual([]);
  expect(d.said()).toBe("The clipboard holds no text. Nothing was sent.");
});

test("a VNC server that refuses the handshake shows its reason", async () => {
  const d = await desktop();
  Client.last.tell("securityfailure", { status: 1, reason: "Too many security failures" });
  Client.last.tell("disconnect", { clean: false });
  expect(d.note()).toBe("No desktop: Too many security failures. Press Reconnect to try again.");
});

test("a wall preview names why it has no picture", async () => {
  const d = await desktop(true);
  Socket.all.at(-1)?.fire("close", { code: 1011, reason: "no VNC server on port 5901" });
  Client.last.tell("disconnect", { clean: false });
  expect(d.note()).toBe("No desktop preview: no VNC server on port 5901.");
});

test("Send clipboard claims nothing when the desktop ended before the clipboard was read", async () => {
  const d = await desktop();
  const client = Client.last;
  client.tell("connect");
  d.button("Send clipboard").click();
  client.tell("disconnect", { clean: true });
  clipboard.resolve("secret");
  await settle();
  expect(client.pasted).toEqual([]);
  expect(d.said()).toBe("The desktop disconnected before the clipboard was read. Nothing was sent. Press Reconnect, then Send clipboard.");
});

test("keyboard focus stays in the desktop pane when it reconnects or disconnects", async () => {
  const d = await desktop();
  Client.last.tell("connect");
  d.button("Ctrl+Alt+Del").focus();
  Client.last.tell("disconnect", { clean: true });
  expect(dom.document.activeElement.textContent).toBe("Reconnect");
  d.button("Reconnect").click();
  expect(dom.document.activeElement).toBe(d.pane);
});

test("a desktop that ends while it is being typed into keeps keyboard focus in its pane", async () => {
  const d = await desktop();
  Client.last.tell("connect");
  const canvas = dom.document.createElement("canvas");
  canvas.tabIndex = -1;
  d.pane.querySelector(".desktop-screen")?.append(canvas);
  canvas.focus();
  expect(dom.document.activeElement).toBe(canvas);
  // noVNC takes its canvas down before it reports the end, and, where it ends the connection itself, before the socket closes.
  canvas.remove();
  Socket.all.at(-1)?.fire("close", { code: 1011, reason: "" });
  Client.last.tell("disconnect", { clean: true });
  expect(dom.document.activeElement).toBe(d.pane);
});

test("the map's splitter announces the height shown and never moves against its key", () => {
  const { document } = dom;
  Object.assign(document, { createElementNS: (_ns: string, tag: string) => document.createElement(tag) });
  document.body.insertAdjacentHTML("beforeend", `<a href="#fleet-filter"></a><div class="bar-actions"></div><div class="deck"><div class="fleet"></div><div class="map"><div id="lanes"></div></div><div class="machine"><div id="machine-body"></div></div><div class="toasts"></div><div class="dock"></div></div>`);
  const deck = document.querySelector(".deck") as FakeElement;
  const map = document.querySelector(".map") as FakeElement;
  const set = new Map<string, string>();
  Object.assign(deck.style, { setProperty: (k: string, v: string) => { set.set(k, v); }, getPropertyValue: (k: string) => set.get(k) ?? "", removeProperty: (k: string) => { set.delete(k); } });
  const bar = new Map<string, string>();
  Object.assign(document.body.style, { setProperty: (k: string, v: string) => { bar.set(k, v); } });
  // 1280x900 with a terminal open and no machine picked: by default the map takes more than leaves 260 px below it.
  let room = 806.40625;
  let terminals = 348;
  let notices = 0;
  let usual = "264.6";
  // Its scroll bar stands in the margin of the page: the sheet takes the width off.
  Object.assign(document.querySelector(".machine") as FakeElement, { offsetWidth: 960, clientWidth: 950 });
  let reads = 0;
  deck.getBoundingClientRect = () => { reads++; return { left: 0, right: 0, width: 1280, height: room }; };
  (document.querySelector(".dock") as FakeElement).getBoundingClientRect = () => ({ left: 0, right: 0, height: terminals });
  (document.querySelector(".toasts") as FakeElement).getBoundingClientRect = () => ({ left: 0, right: 0, height: notices });
  map.getBoundingClientRect = () => ({ left: 0, right: 0, width: 960, height: Number.parseFloat(set.get("--rows") || usual) });
  (document.querySelector(".fleet") as FakeElement).getBoundingClientRect = () => ({ left: 0, right: 0, width: Number.parseFloat(set.get("--columns") || "360"), height: room });
  mountPanes();
  // The dock and notices are in the deck: the map and the machine share what they leave, and follow when either changes.
  for (const w of Watcher.all) if (w.on.has(document.querySelector(".dock"))) w.run();
  expect(set.get("--dock")).toBe("348px");
  expect(set.get("--bar")).toBe("10px");
  notices = 70;
  for (const w of Watcher.all) if (w.on.has(document.querySelector(".toasts"))) w.run();
  expect(set.get("--dock")).toBe("418px");
  notices = 0;
  for (const w of Watcher.all) if (w.on.has(document.querySelector(".toasts"))) w.run();
  expect(set.get("--dock")).toBe("348px");
  const grip = deck.children.find((e) => e.getAttribute("aria-orientation") === "horizontal") as FakeElement;
  const at = () => ["aria-valuenow", "aria-valuemax", "aria-valuetext"].map((k) => grip.getAttribute(k));
  const press = (key: string) => { (grip as unknown as { onkeydown(e: object): void }).onkeydown({ key, preventDefault() {} }); return at()[0]; };
  expect(at()).toEqual(["265", "265", "Topology panel 265 pixels tall"]);
  expect(["ArrowDown", "End", "ArrowUp", "ArrowUp", "ArrowDown", "PageDown", "Home"].map(press)).toEqual(["265", "265", "241", "217", "241", "265", "265"]);
  const pointer = grip as unknown as Record<"onpointerdown" | "onpointermove", (e: object) => void>;
  Object.assign(grip, { setPointerCapture() {}, hasPointerCapture: () => true });
  pointer.onpointerdown({ button: 0, clientY: 265 });
  reads = 0;
  expect([295, 255, 100].map((clientY) => { pointer.onpointermove({ clientY }); return at()[0]; })).toEqual(["265", "255", "170"]);
  // Each read between the writes of a drag would lay out the page once more.
  expect(reads).toBe(0);
  // A fleet without rates lowers the map's default, and with it the limit of a chosen height.
  expect(press("End")).toBe("265");
  usual = "192.5";
  for (const w of Watcher.all) if (w.on.has(document.getElementById("lanes"))) w.run();
  expect(at().slice(0, 2)).toEqual(["198", "198"]);
  expect(press("ArrowDown")).toBe("198");
  press("Home");
  // A chosen height is no default: in a lower window it still leaves the other panel its room.
  room = 900;
  terminals = 0;
  expect(["ArrowDown", "PageDown"].map(press)).toEqual(["217", "457"]);
  room = 600;
  for (const w of Watcher.all) w.run();
  expect(at().slice(0, 2)).toEqual(["340", "340"]);
  // 1280x720 with a machine picked: the default is below the least height of a resize.
  press("Home");
  room = 323.5;
  usual = "135.9";
  for (const w of Watcher.all) w.run();
  expect([...at().slice(0, 2), grip.getAttribute("aria-valuemin")]).toEqual(["136", "170", "136"]);
  expect(["ArrowUp", "ArrowDown", "End", "PageUp"].map(press)).toEqual(["136", "160", "170", "136"]);
  // The brand in the header stands on the list's column: it follows its width, and shrinks to its text once the list is away.
  expect(bar.get("--side")).toBe("");
  const side = deck.children.find((e) => e.getAttribute("aria-orientation") === "vertical") as FakeElement;
  (side as unknown as { onkeydown(e: object): void }).onkeydown({ key: "End", preventDefault() {} });
  expect(bar.get("--side")).toBe("790px");
  ([...document.querySelectorAll("button")].find((b) => b.getAttribute("aria-label") === "Hide Machines panel") as unknown as FakeElement).click();
  expect(bar.get("--side")).toBe("auto");
  // Without the map its row stays, with no height: what is below keeps its place in the grid.
  ([...document.querySelectorAll("button")].find((b) => b.getAttribute("aria-label") === "Hide Topology panel") as unknown as FakeElement).click();
  expect(set.get("--rows")).toBe("0 minmax(0, 1fr)");
});

test("disposing a desktop clears its connect deadline even if disconnect throws", async () => {
  const timers = fakeTimers();
  const pane = dom.document.createElement("div");
  dom.document.body.append(pane);
  const end = showDesktop(pane as unknown as HTMLElement, "20261211-122115", false, timers);
  await settle();
  await new Promise((r) => setTimeout(r));
  let disconnects = 0;
  Client.last.disconnect = () => {
    disconnects++;
    throw new Error("disconnect boom");
  };
  expect(() => end()).toThrow("disconnect boom");
  expect(disconnects).toBe(1);
  timers.advance(60_000);
  expect(disconnects).toBe(1);
});
