import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import { Dock } from "../web/term.ts";
import { type FakeElement, installDom } from "./fixtures/fake-dom.ts";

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
  clipboardPasteFrom(text: string) { this.pasted.push(text); }
  tell(type: string, detail: unknown = {}) { this.dispatchEvent(new CustomEvent(type, { detail })); }
}
void mock.module("/novnc/core/rfb.js", () => ({ default: Client }));

let dom: ReturnType<typeof installDom>;
let clipboard: PromiseWithResolvers<string>;
beforeEach(() => {
  Socket.all = [];
  clipboard = Promise.withResolvers<string>();
  dom = installDom({
    WebSocket: Socket,
    location: { origin: "http://127.0.0.1:7777" },
    navigator: { clipboard: { readText: () => clipboard.promise } },
    ResizeObserver: class { observe() {} disconnect() {} },
    requestAnimationFrame: (fn: () => void) => { fn(); return 0; },
  });
});
afterEach(() => { mock.restore(); dom.restore(); });

function dock() {
  const { document } = dom;
  document.body.insertAdjacentHTML("beforeend", `<h1 id="machine-title" tabindex="-1">Machine</h1><button type="button" id="opener">Desktop</button>
    <div class="dock"><button type="button" id="dock-toggle">Show terminals</button><div id="tabs"></div><div id="panes"></div></div>`);
  const root = document.querySelector(".dock") as FakeElement;
  // `style.css`: `.dock:not(.open) { display: none; }`
  document.concealed = (e) => e === root && !root.classList.contains("open");
  const as = (e: FakeElement) => e as unknown as HTMLElement;
  const d = new Dock(as(root), as(dom.get("tabs")), as(dom.get("panes")), as(dom.get("dock-toggle")) as HTMLButtonElement, () => false);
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
  spyOn(Terminal.prototype, "open").mockImplementation(() => {});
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
