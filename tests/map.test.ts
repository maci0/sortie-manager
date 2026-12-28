import { defined } from "../defined.ts";
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { refocus } from "../web/dom.ts";
import { lanes } from "../web/lanes.ts";
import type { Item } from "../web/types.ts";
import { type Layout, type TopologyView, widthOf } from "../web/viz/flow.ts";
import { lampOf, type Graph } from "../web/viz/model.ts";

type Fire = Record<string, unknown>;
/** As much of an element as the map uses: a tree, attributes, events that bubble, and focus. */
class FakeElement {
  static active: FakeElement | null = null;
  static get focused(): FakeElement | null { return FakeElement.active; }
  attrs: Record<string, string> = {};
  dataset: Record<string, string> = {};
  style: Record<string, string> = {};
  kids: (FakeElement | string)[] = [];
  up: FakeElement | null = null;
  on = new Map<string, ((e: Fire) => void)[]>();
  className = "";
  hidden = false;
  tabIndex = -1;
  offsetTop = 0;
  offsetWidth = 60;
  offsetHeight = 20;
  clientLeft = 1;
  clientTop = 1;
  clientWidth = 900;
  clientHeight = 270;
  readonly tag: string;
  readonly root: boolean;
  constructor(tag: string, root = false) { this.tag = tag; this.root = root; }
  get classList() { return { add: (c: string) => { this.className += ` ${c}`; } }; }
  get isConnected(): boolean { return this.root || (this.up?.isConnected ?? false); }
  get textContent(): string { return this.kids.map((k) => (typeof k === "string" ? k : k.textContent)).join(""); }
  set textContent(text: string) { this.kids = [text]; }
  setAttribute(k: string, v: string) { this.attrs[k] = v; }
  getAttribute(k: string): string | null { return k === "data-focus-key" ? this.dataset["focusKey"] ?? null : this.attrs[k] ?? null; }
  append(...kids: (FakeElement | string)[]) { for (const k of kids.flatMap((c) => (c instanceof FakeElement && c.tag === "#fragment" ? c.kids : [c]))) { this.kids.push(k); if (k instanceof FakeElement) k.up = this; } }
  replaceChildren(...kids: (FakeElement | string)[]) {
    for (const k of this.kids) if (k instanceof FakeElement) { if (FakeElement.active && k.contains(FakeElement.active)) FakeElement.active = null; k.up = null; }
    this.kids = [];
    this.append(...kids);
  }
  after() {}
  contains(e: unknown): boolean { for (let n = e as FakeElement | null; n; n = n.up) if (n === this) return true; return false; }
  closest(): FakeElement | null { return this.dataset["machine"] ? this : this.up?.closest() ?? null; }
  matches(): boolean { return true; }
  all(): FakeElement[] { return this.kids.flatMap((k) => (k instanceof FakeElement ? [k, ...k.all()] : [])); }
  querySelectorAll(): FakeElement[] { return this.all().filter((e) => e.dataset["machine"]); }
  querySelector(q: string): FakeElement | null {
    const [, name, value] = defined(/^\[data-([a-z-]+)="(.*)"\]$/.exec(q));
    return this.all().find((e) => e.dataset[name === "machine" ? "machine" : "focusKey"] === value) ?? null;
  }
  addEventListener(type: string, f: (e: Fire) => void) { this.on.set(type, [...this.on.get(type) ?? [], f]); }
  getBoundingClientRect() { return { left: 100, top: 50 }; }
  focus() {
    const was = FakeElement.active;
    if (was === this) return;
    FakeElement.active = this;
    was?.fire("focusout", { relatedTarget: this });
    this.fire("focusin", { relatedTarget: was });
  }
  private hear(type: string, e: Fire): void { for (const f of this.on.get(type) ?? []) f(e); this.up?.hear(type, e); }
  fire(type: string, props: Fire = {}): boolean {
    let kept = true;
    const e = { detail: 1, target: this, preventDefault: () => { kept = false; }, ...props };
    this.hear(type, e);
    return kept;
  }
}

const item = (id: string, over: Partial<Item> = {}): Item => ({ id, machine: "running", profile: "shell", backend: "grok", repo: "acme/docs", branch: null, created: "2026-12-12T00:00:00Z", sortie_version: null, gauntlet_version: null, microagent_version: null, ...over });
const graphOf = (items: Item[], over: Partial<Graph["machines"][number]> = {}, selected: string | null = null): Graph => ({
  selected, activity: 0, machines: items.map((i) => ({ id: i.id, label: i.id, detail: i.profile, lamp: lampOf(i.machine), backend: i.backend, rate: null, ...over })),
});

type Map = {
  panel: FakeElement; host: FakeElement; ids: Record<string, FakeElement>; picker: { value: string };
  draw: (items: Item[], graph?: Graph, empty?: string) => void;
  tiles: () => Record<string, FakeElement>;
  /** What was picked, in order, and what the renderer was asked for. */
  picks: string[]; traced: (string | null)[]; drawn: Layout[];
  /** Pointer coordinates of a machine's mark. */
  over: (id: string) => { clientX: number; clientY: number };
  page: (type: string) => void;
};
function onMap(body: (m: Map) => void): void {
  const ids: Record<string, FakeElement> = Object.fromEntries(["topology", "topo-tip", "topo-live", "map-note", "machine-title"].map((id) => [id, new FakeElement("div", true)]));
  const host = defined(ids["topology"]);
  const panel = ids["lanes"] = new FakeElement("div");
  host.append(panel);
  // `onchange` is set: the panes around the map have a page of their own.
  const picker = { value: "backend", options: [{ textContent: "" }], onchange: () => {} };
  const listeners: Record<string, () => void> = {};
  const globals: Record<string, unknown> = {
    HTMLElement: FakeElement, CSS: { escape: (s: string) => s },
    ResizeObserver: class { observe() {} disconnect() {} },
    requestAnimationFrame: (f: () => void) => { f(); return 1; }, cancelAnimationFrame() {},
    addEventListener: (type: string, f: () => void) => { listeners[type] = f; },
    document: {
      get activeElement() { return FakeElement.active; }, querySelector: () => picker, getElementById: (id: string) => ids[id] ?? null,
      createElement: (tag: string) => new FakeElement(tag), createDocumentFragment: () => new FakeElement("#fragment"),
    },
  };
  const saved = Object.keys(globals).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)] as const);
  for (const [k, value] of Object.entries(globals)) Object.defineProperty(globalThis, k, { value, configurable: true, writable: true });
  FakeElement.active = null;
  const picks: string[] = [];
  const traced: Map["traced"] = [];
  const drawn: Layout[] = [];
  const view = { renderer: "", render: (_: Graph, L: Layout) => { if (drawn.at(-1) !== L) drawn.push(L); }, onFocus: (id: string | null) => { traced.push(id); }, dispose() {} } satisfies TopologyView;
  try {
    body({
      panel, host, ids, picker, picks, traced, drawn, page: (type) => { defined(listeners[type])(); },
      draw: (items, graph = graphOf(items), empty = "") => { lanes(graph, items, (id) => { picks.push(id); }, () => {}, empty, () => view); },
      tiles: () => Object.fromEntries(panel.querySelectorAll().map((e) => [e.dataset["machine"], e])),
      over: (id) => { const p = defined(defined(drawn.at(-1)).machines.get(id)); return { clientX: p.x + 101, clientY: p.y + 51 }; },
    });
  } finally {
    FakeElement.active = null;
    for (const [k, d] of saved) if (d) Object.defineProperty(globalThis, k, d); else Reflect.deleteProperty(globalThis, k);
  }
}

test("a double click on a machine picks it once and does not take the pick back", () => {
  onMap(({ draw, tiles, picks, over, panel }) => {
    draw([item("a"), item("b")]);
    const b = defined(tiles()["b"]);
    b.fire("click", { detail: 1, ...over("b") });
    b.fire("click", { detail: 2, ...over("b") });
    expect(picks).toEqual(["b"]);
    // By the drawn climb, not by the button under the pointer: above the airway it leans over the next one.
    b.fire("click", { detail: 1, ...over("a") });
    // Enter, Space and a screen reader press the button itself: no pointer, `detail` 0.
    b.fire("click", { detail: 0, clientX: 0, clientY: 0 });
    panel.fire("click", { detail: 1, clientX: 0, clientY: 0 }); // beside every machine
    expect(picks).toEqual(["b", "a", "b"]);
  });
});

test("focus stays on its machine through a rebuild, and goes to the machine's heading when it leaves the fleet", () => {
  onMap(({ draw, tiles, ids }) => {
    const all = [item("a"), item("b")];
    draw(all);
    defined(tiles()["b"]).focus();
    draw(all, graphOf(all, { rate: 5 }));
    expect(FakeElement.focused).toBe(defined(tiles()["b"]));
    draw([defined(all[0])]);
    expect(FakeElement.focused).toBe(defined(ids["machine-title"]));
    // Focus that was elsewhere stays there.
    const search = new FakeElement("input", true);
    search.focus();
    draw(all);
    draw([]);
    expect(FakeElement.focused).toBe(search);
  });
});

test("focus that comes back after a poll takes neither Escape's choice nor the pointer's machine", () => {
  onMap(({ draw, tiles, over, panel, traced, ids }) => {
    const all = [item("a"), item("b")];
    let rate = 1;
    const poll = () => { draw(all, graphOf(all, { rate: ++rate })); };
    poll();
    defined(tiles()["b"]).focus();
    expect(traced.at(-1)).toBe("b");
    poll();
    expect(traced.at(-1)).toBe("b");
    defined(tiles()["b"]).fire("keydown", { key: "Escape" });
    poll();
    expect([traced.at(-1), defined(ids["topo-tip"]).hidden, FakeElement.focused]).toEqual([null, true, defined(tiles()["b"])]);
    defined(tiles()["a"]).fire("pointermove", over("a"));
    poll();
    expect([traced.at(-1), defined(ids["topo-tip"]).textContent]).toEqual(["a", expect.stringContaining("a · ")]);
    panel.fire("pointerleave");
  });
});

test("refocus: the element itself, else its successor by key, else the one named for that", () => {
  onMap(() => {
    const box = new FakeElement("div", true), gone = new FakeElement("h2", true);
    const [old, next] = [new FakeElement("button"), new FakeElement("button")];
    old.dataset["focusKey"] = next.dataset["focusKey"] = "tile:a";
    const go = (fallback?: FakeElement) => { FakeElement.active = null; refocus(old as unknown as HTMLElement, box as unknown as ParentNode, fallback as unknown as HTMLElement); return FakeElement.focused; };
    box.append(old);
    expect(go(gone)).toBe(old);
    box.replaceChildren(next);
    expect(go(gone)).toBe(next);
    box.replaceChildren();
    expect(go(gone)).toBe(gone);
    expect(go()).toBeNull();
  });
});

test("the arrow keys walk the machines, one stop in the tab order, and say where they stand", () => {
  onMap(({ draw, tiles, ids, traced, picks }) => {
    draw(["a", "b", "c"].map((id) => item(id)), undefined);
    const stops = () => Object.values(tiles()).filter((t) => t.tabIndex === 0).map((t) => t.dataset["machine"]);
    expect(stops()).toEqual(["a"]);
    defined(tiles()["a"]).focus();
    const press = (key: string, over: Fire = {}) => defined(FakeElement.active).fire("keydown", { key, ...over });
    for (const [key, at, said] of [["ArrowRight", "b", "2 of 3"], ["End", "c", "3 of 3"], ["ArrowRight", "a", "1 of 3"], ["ArrowLeft", "c", "3 of 3"], ["Home", "a", "1 of 3"]] as const) {
      expect(press(key), `${key} does not scroll the page`).toBe(false);
      expect([FakeElement.active?.dataset["machine"], stops(), defined(ids["topo-live"]).textContent, traced.at(-1)]).toEqual([at, [at], said, at]);
    }
    expect(press("ArrowRight", { ctrlKey: true })).toBe(true); // the browser's own shortcut
    expect(press("x")).toBe(true);
    expect(FakeElement.active?.dataset["machine"]).toBe("a");
    press("Escape");
    expect(traced.at(-1)).toBeNull();
    // Focus that leaves the map takes the light and the announcement along.
    new FakeElement("input", true).focus();
    expect(traced.at(-1)).toBeNull();
    expect(defined(ids["topo-live"]).textContent).toBe("");
    expect(picks).toEqual([]);
  });
});

test("Tab enters the map on the selected machine", () => {
  onMap(({ draw, tiles }) => {
    const all = ["a", "b", "c"].map((id) => item(id));
    draw(all, graphOf(all, {}, "c"));
    expect(Object.values(tiles()).map((t) => [t.dataset["machine"], t.tabIndex, t.attrs["aria-pressed"]])).toEqual([["a", -1, "false"], ["b", -1, "false"], ["c", 0, "true"]]);
  });
});

test("the pointer lights a machine's route and names it beside its mark, and a new view goes on from there", () => {
  onMap(({ draw, tiles, over, panel, ids, traced, drawn }) => {
    const all = [item("a"), item("b", { machine: "unknown" })];
    draw(all);
    const tip = defined(ids["topo-tip"]);
    defined(tiles()["b"]).fire("pointermove", over("b"));
    expect([traced.at(-1), tip.hidden, tip.textContent, panel.style["cursor"]]).toEqual(["b", false, "b · shell · grok · unknown", "pointer"]);
    const count = traced.length;
    defined(tiles()["b"]).fire("pointermove", over("b"));
    expect(traced).toHaveLength(count); // the same machine: nothing to draw again
    draw(all, graphOf(all, { rate: 4 })); // a rebuild or another renderer lights it again
    expect(traced.at(-1)).toBe("b");
    panel.fire("pointermove", { clientX: 0, clientY: 0 });
    expect([traced.at(-1), tip.hidden, panel.style["cursor"]]).toEqual([null, true, ""]);
    defined(tiles()["a"]).fire("pointermove", { ...over("a"), pointerType: "touch" }); // a tap picks; it does not hover
    expect(traced.at(-1)).toBeNull();
    defined(tiles()["a"]).fire("pointermove", over("a"));
    expect(parseFloat(defined(tip.style["left"]))).toBeCloseTo(defined(defined(drawn.at(-1)).machines.get("a")).left, 9);
    panel.fire("pointerleave");
    expect([traced.at(-1), tip.hidden]).toEqual([null, true]);
  });
});

test("the picked machine keeps its name where the marks have none, and a hovered one takes the place", () => {
  onMap(({ draw, tiles, over, panel, ids, drawn }) => {
    const all = Array.from({ length: 150 }, (_, i) => item(`m${i}`));
    draw(all, graphOf(all, {}, "m7"));
    const tip = defined(ids["topo-tip"]);
    expect(defined(drawn.at(-1)).lines).toBe(0);
    expect([tip.hidden, tip.textContent, tip.className]).toEqual([false, "m7", "topo-tip picked"]);
    defined(tiles()["m9"]).fire("pointermove", over("m9"));
    expect([tip.textContent, tip.className]).toEqual(["m9 · shell · grok · running", "topo-tip"]);
    panel.fire("pointerleave");
    expect([tip.hidden, tip.textContent]).toEqual([false, "m7"]);
    draw(all, graphOf(all));
    expect(tip.hidden).toBe(true);
    draw(all.slice(0, 3), graphOf(all.slice(0, 3), {}, "m1")); // its own label tells
    expect(tip.hidden).toBe(true);
  });
});

test("a new layout names what lies under the resting pointer now, with its new reading", () => {
  onMap(({ draw, picker, over, panel, ids, traced }) => {
    picker.value = "profile";
    const all = Array.from({ length: 40 }, (_, i) => item(`m${i}`, { profile: "gauntlet" }));
    const tip = defined(ids["topo-tip"]);
    draw(all, graphOf(all, { detail: "4 tok/s" }));
    const rest = over("m9");
    panel.fire("pointermove", rest);
    expect(tip.textContent).toBe("m9 · 4 tok/s · gauntlet · grok · running");
    draw(all, graphOf(all, { detail: "6 tok/s" }));
    expect(tip.textContent).toBe("m9 · 6 tok/s · gauntlet · grok · running");
    // The search leaves other machines, and one of them stands there now.
    draw(all.slice(0, 2));
    expect([traced.at(-1), tip.textContent]).toEqual(["m1", "m1 · gauntlet · grok · running"]);
    draw([]);
    expect([traced.at(-1), tip.hidden]).toEqual([null, true]);
    draw(all.slice(0, 2));
    const other = over("m1");
    panel.fire("pointermove", other);
    draw(all);
    expect(traced.at(-1)).not.toBe("m1");
  });
});

test("the middle of a machine's button is that machine's at every density", () => {
  // Voice control and some screen readers press the middle, where no text may stand and a neighbour's climb leans over.
  onMap(({ draw, tiles, picks, drawn }) => {
    for (const n of [3, 12, 40, 150]) {
      const all = Array.from({ length: n }, (_, i) => item(`m${i}`));
      draw(all);
      picks.length = 0;
      for (const b of Object.values(tiles())) {
        const mid = (from: string, size: string) => parseFloat(defined(b.style[from])) + parseFloat(defined(b.style[size])) / 2;
        b.fire("click", { detail: 1, clientX: mid("left", "width") + 101, clientY: mid("top", "height") + 51 });
      }
      expect(picks, `${n} machines, ${defined(drawn.at(-1)).lines} lines`).toEqual(Object.keys(tiles()));
    }
  });
});

test("stations whose names begin alike show the ends, and on one line a figure cuts no name", () => {
  onMap(({ draw, picker, panel, tiles, drawn }) => {
    picker.value = "repo";
    const repos = ["acme/platform-team-customer-service-console", "acme/platform-team-customer-service-gateway", "acme/platform-team-customer-service-worker"];
    draw(Array.from({ length: 17 }, (_, i) => item(`m${i}`, { repo: defined(repos[i % 3]) })));
    const heads = panel.all().filter((e) => e.className.startsWith("station")).map((e) => defined(e.kids[0] as FakeElement).textContent);
    expect(new Set(heads).size).toBe(3);
    expect(heads).toEqual(["…customer-service-console", "…customer-service-gateway", "…customer-service-worker"]); // without the one owner: the list says it
    draw([item("a"), item("b", { repo: "acme/site" }), item("c", { repo: "other/docs" }), item("d", { repo: null })]);
    expect(panel.all().filter((e) => e.className.startsWith("station")).map((e) => defined(e.kids[0] as FakeElement).textContent)).toEqual(["acme/docs", "acme/site", "no repo", "other/docs"]);
    picker.value = "profile";
    const many = Array.from({ length: 26 }, (_, i) => item(`worker-${10 + i}`, { profile: "gauntlet" }));
    draw(many, graphOf(many, { rate: 415 }));
    const L = defined(drawn.at(-1));
    expect(L.lines).toBe(1);
    expect(L.pitch).toBeGreaterThan(92);
    // Beside its rate the name would be cut, so no machine has a rate there: the climb, the list and the tip have it.
    expect(defined(tiles()["worker-12"]).textContent).toBe("worker-12");
    const brief = many.map((i, n) => ({ ...i, id: `w${n}`, name: `w${n}` }));
    draw(brief, graphOf(brief, { rate: 415 }));
    expect(defined(tiles()["w2"]).textContent).toBe("w2 415 tok/s");
    // A name too long for its cell is cut either way, so it does not take the rates from the others.
    const long = [...brief.slice(1), item("a-name-that-no-cell-of-this-map-can-hold", { profile: "gauntlet" })];
    draw(long, graphOf(long, { rate: 415 }));
    expect(defined(tiles()["w2"]).textContent).toBe("w2 415 tok/s");
    // So it is with a state, a word for what mark and color say already.
    const few = [item("a", { profile: "gauntlet" })];
    const ended = many.map((i) => ({ ...i, machine: "stopped" }));
    draw([...ended.slice(1), item("w", { profile: "gauntlet", machine: "stopped" })]);
    expect(defined(drawn.at(-1)).lines).toBe(1);
    expect(defined(tiles()["worker-12"]).textContent).toBe("worker-12");
    expect(defined(tiles()["w"]).textContent).toBe("w");
    draw(ended.map((i, n) => ({ ...i, id: `w${n}`, name: `w${n}` })));
    expect(defined(tiles()["w2"]).textContent).toBe("w2 stopped");
    // A rate that is still to come is not a missing one.
    const [asked, missing] = [undefined, null].map((rate) => { draw(few, graphOf(few, { rate })); return defined(tiles()["a"]).textContent; });
    expect([asked, missing]).toEqual(["a …", "a n/a"]);
  });
});

test("the map is as high with a machine open as without, and lower only where nothing can climb", () => {
  // A height of its own for an open machine would move the page under the pointer and leave less room for names.
  expect(readFileSync("web/style.css", "utf8").match(/\.deck[^{]*\{[^}]*grid-template-rows/g)).toHaveLength(2); // side by side, and stacked
  onMap(({ draw, panel }) => {
    const few = [item("a"), item("b")];
    draw(few);
    expect(panel.className).toBe("lines-3 low");
    draw([item("a", { profile: "gauntlet" }), item("b")]);
    expect(panel.className).toBe("lines-3"); // its rate is still to come
    const many = Array.from({ length: 40 }, (_, i) => item(`m${i}`));
    draw(many);
    expect(panel.className).not.toContain("low");
  });
});

test("the map is rebuilt only when what it shows changes, not on every telemetry tick or selection toggle", () => {
  onMap(({ draw, picker, drawn, tiles }) => {
    const all = [item("a"), item("b")];
    const graph = (over: Partial<Graph> = {}): Graph => ({ ...graphOf(all, {}, "a"), ...over });
    const builds = (g: Graph, list = all) => { draw(list, g); return drawn.length; };
    expect(builds(graph())).toBe(1);
    const tileA = tiles()["a"];
    const tileB = tiles()["b"];
    // A tick of the open machine only moves its traffic, which the renderer reads from the graph.
    // A rebuild here drops a click held across it and focuses the focused button again.
    expect(builds(graph({ activity: 0.7 }))).toBe(1);
    // Picking another machine updates aria-pressed in place without tearing down the map DOM or recomputing layout.
    expect(builds(graph({ selected: "b" }))).toBe(1);
    expect(tiles()["a"]).toBe(tileA);
    expect(tiles()["b"]).toBe(tileB);
    expect(tileA?.getAttribute("aria-pressed")).toBe("false");
    expect(tileB?.getAttribute("aria-pressed")).toBe("true");
    expect(builds(graph({ selected: "b", machines: graph().machines.map((m) => ({ ...m, rate: 5, detail: "5 tok/s" })) }))).toBe(2);
    expect(builds(graph())).toBe(3);
    picker.value = "repo";
    expect(builds(graph())).toBe(4);
    expect(builds(graph(), all.map((i) => ({ ...i, repo: "acme/site" })))).toBe(5);
    // Finished and unknown share a mark, and the button names which it is.
    expect(builds(graph(), all.map((i) => ({ ...i, repo: "acme/site", machine: "unknown" })))).toBe(6);
  });
});

test("a machine shows its rate while it runs, else the state it is in, whatever the view", () => {
  onMap(({ draw, picker, tiles }) => {
    const states: Item["machine"][] = ["running", "finished", "unknown", "refused", "stopped"];
    const all = states.map((machine) => item(machine, { machine }));
    const texts = (over = {}) => { draw(all, graphOf(all, { label: "m", ...over })); return Object.fromEntries(Object.entries(tiles()).map(([id, t]) => [id, t.textContent])); };
    for (const mode of ["backend", "state", "links", "repo", "profile"]) {
      picker.value = mode;
      // The station says the profile, and gauntlet reports a rate even where none was read.
      expect(texts(), mode).toEqual({ running: mode === "profile" ? "m" : "m shell", finished: "m finished", unknown: "m unknown", refused: "m refused", stopped: "m stopped" });
      expect(texts({ rate: 1234, age: "2h", flight: 3 }), mode).toEqual({
        running: "m 1.2k tok/s 2h · 3 in flight", finished: "m finished 2h · 3 in flight", unknown: "m unknown 2h · 3 in flight", refused: "m refused 2h · 3 in flight", stopped: "m stopped 2h · 3 in flight",
      });
    }
    draw([item("g", { profile: "gauntlet" })]);
    expect(defined(tiles()["g"]).textContent).toBe("g n/a");
    texts({ rate: 1234 });
    // Names are in any script: each has a direction of its own, so a figure after a right-to-left name stays whole.
    const [name, reading] = defined(tiles()["running"]).kids.filter((k): k is FakeElement => k instanceof FakeElement);
    expect(name).toMatchObject({ tag: "strong", lang: "und", dir: "auto" });
    expect(reading?.textContent).toBe("1.2k tok/s");
  });
});

test("names cut to their cell stay apart: the end of a name shows where others begin like it", () => {
  onMap(({ draw, tiles, drawn }) => {
    const shown = (labels: string[]) => {
      const all = labels.map((_, i) => item(`m${i}`));
      draw(all, { ...graphOf(all), machines: graphOf(all).machines.map((m, i) => ({ ...m, label: defined(labels[i]) })) });
      return Object.values(tiles()).map((t) => (defined(t.kids[0]) as FakeElement).textContent);
    };
    const pad = (n: number, name: (i: string) => string) => Array.from({ length: n }, (_, i) => name(String(i).padStart(2, "0")));
    // Room for all of it on a small fleet.
    expect(shown(pad(4, (i) => `worker-${i}`))).toEqual(["worker-00", "worker-01", "worker-02", "worker-03"]);
    const many = shown(pad(30, (i) => `render-worker-${i}`));
    expect(many.slice(0, 2)).toEqual(["…worker-00", "…worker-01"]);
    expect(shown(pad(44, (i) => `render-worker-${i}`)).slice(0, 2)).toEqual(["…00", "…01"]);
    expect(new Set(many).size).toBe(30);
    // The part after a break says nothing where all share it.
    const same = shown(pad(44, (i) => `render-worker-${i}-eu`));
    expect(new Set(same).size).toBe(44);
    // What is shown of a name fits its cell, or the sheet would cut the very letters that tell two apart.
    for (const [name, digits] of [["worker-", 3], ["gpu-node-", 2], ["MMWW-", 2], ["illi-", 3]] as const) for (let n = 8; n < 60; n += 4) {
      const texts = shown(Array.from({ length: n }, (_, i) => name + String(i).padStart(digits, "0")));
      const L = defined(drawn.at(-1));
      if (!L.lines) continue;
      expect(new Set(texts).size, `${name} ${n}`).toBe(n);
      expect(Math.max(...texts.map((t) => widthOf(defined(t), defined([0, 12, 13, 15][L.lines])))), `${name} ${n}`).toBeLessThanOrEqual(L.pitch);
    }
    // A name like no other keeps its beginning, which the sheet cuts; whole letters only.
    const mixed = shown([...pad(28, (i) => `render-worker-${i}`), "reconcile-the-monorepo", "render-worker-\u{1F600}\u{1F600}\u{1F600}\u{1F600}\u{1F600}\u{1F600}\u{1F600}\u{1F600}\u{1F600}"]);
    expect(mixed[28]).toBe("reconcile-the-monorepo");
    expect(mixed[29]).toMatch(/^…(?:\u{1F600})+$/u);
    expect(defined(tiles()["m3"]).attrs["aria-label"]).toStartWith("render-worker-03 · ");
  });
});

test("a screen reader hears all of a machine and of its station at every density", () => {
  onMap(({ draw, picker, panel, tiles }) => {
    for (const n of [2, 40, 300]) {
      const all = Array.from({ length: n }, (_, i) => item(`m${i}`, { backend: "ssh build-01.example.net", machine: i ? "running" : "failed" }));
      for (const mode of ["backend", "links"]) {
        picker.value = mode;
        draw(all, { ...graphOf(all), machines: graphOf(all).machines.map((m, i) => ({ ...m, rate: i ? 50 * (i % 2 + 1) : null, flight: i ? 2 : null })) });
        expect(defined(tiles()["m0"]).attrs["aria-label"]).toBe("m0 · ssh build-01.example.net · shell · failed");
        expect(defined(tiles()["m1"]).attrs["aria-label"]).toBe("m1 · ssh build-01.example.net · shell · running · 2 in flight · 100% of the fastest visible rate");
        const station = defined(panel.all().find((e) => e.className === "lane"));
        expect([station.attrs["role"] ?? (station as unknown as Fire)["role"], station.attrs["aria-label"]]).toEqual(["group", `ssh build-01.example.net, 1\u00a0failed, ${n - 1}\u00a0running`]);
      }
    }
  });
});

test("a station's caption is the longest that fits beside its name, and its short name is no other's", () => {
  onMap(({ draw, picker, panel }) => {
    const heads = () => panel.all().filter((e) => e.className.startsWith("station")).map((e) => e.textContent);
    const on = (...backends: string[]) => backends.flatMap((backend, b) => [0, 1].map((i) => item(`${b}-${i}`, { backend })));
    draw(on("ssh build-01.example.net", "grok"));
    expect(heads()).toEqual(["grok 2\u00a0running", "build-01 ssh · 2\u00a0running"]);
    draw(on("ssh build-01.example.net", "ssh build-01.example.org", "ssh dev@10.0.0.7"));
    expect(heads().map((h) => h.split(" ")[0])).toEqual(["…example.net", "…example.org", "dev@10.0.0.7"]);
    draw(on("ssh dev@web.example.net", "ssh fe80::1", "ssh 192.168.0.12", "provider gpu"));
    expect(heads().map((h) => h.split(" ")[0])).toEqual(["gpu", "192.168.0.12", "dev@web", "fe80::1"]);
    picker.value = "links";
    draw(on("grok", "constructor"));
    expect(heads()).toEqual(["constructor link · 2/2\u00a0running", "grok tailcat relay · 2/2\u00a0running"]);
    // With no line under the name the way stands beside it: it is what the view is for.
    draw(["grok", "agy", ...[1, 2, 3, 4].map((n) => `ssh build-0${n}.example.net`)].flatMap((backend, b) => Array.from({ length: 6 }, (_, i) => item(`${b}-${i}`, { backend }))));
    expect(heads()).toEqual(["agy tailcat relay", "grok tailcat relay", "build-01 SSH", "build-02 SSH", "build-03 SSH", "build-04 SSH"]);
  });
});

test("the scale stands once on the map and says what the fastest machine is measured by", () => {
  onMap(({ draw, panel, ids }) => {
    const figures = () => panel.all().filter((e) => e.className === "scale").map((e) => e.textContent);
    const all = [item("a", { profile: "gauntlet" }), item("b", { profile: "gauntlet" }), item("c", { backend: "agy", profile: "gauntlet" })];
    const g = graphOf(all);
    draw(all, g);
    expect([figures(), defined(ids["map-note"]).textContent]).toEqual([[], ""]);
    draw(all, { ...g, machines: g.machines.map((m, i) => ({ ...m, rate: [169, 40, 12][i] ?? null })) });
    expect(figures()).toEqual(["200", "100"]);
    expect(defined(ids["map-note"]).textContent).toBe("Height is tok/s"); // each figure stands under its machine
    const many = Array.from({ length: 60 }, (_, i) => item(`m${i}`, { profile: "gauntlet" }));
    draw(many, graphOf(many, { rate: 169 }));
    expect(defined(ids["map-note"]).textContent).toBe("Height is tok/s. Fastest: m0 169");
    // A line names the value it stands at: half of 3 is not 2, and 10 thousand is not 10.0k.
    for (const [rate, lines] of [[2.6, ["3", "1.5"]], [2.2, ["2.5", "1.25"]], [2400, ["2.5k", "1.25k"]], [9000, ["10k", "5k"]], [0.9, ["1", "0.5"]]] as const) {
      draw(all, graphOf(all, { rate }));
      expect(figures(), String(rate)).toEqual([...lines]);
    }
  });
});

test("every view says why it is empty, and what to do about it", () => {
  onMap(({ draw, picker, panel }) => {
    for (const mode of ["auto", "backend", "profile", "repo", "state", "links"]) {
      picker.value = mode;
      draw([]);
      expect(panel.textContent, mode).toBe("No machine matches. Clear the filters to see the fleet.");
      draw([], graphOf([]), "The fleet is empty.");
      expect(panel.textContent, mode).toBe("The fleet is empty.");
    }
  });
});

test("a map without a size keeps its picture, and a print gets one of its own", () => {
  onMap(({ draw, host, drawn, tiles, page }) => {
    const all = [item("a")];
    draw(all);
    host.clientWidth = 0;
    draw([]);
    expect(drawn).toHaveLength(1);
    expect(Object.keys(tiles())).toEqual(["a"]);
    host.clientWidth = 900;
    draw(all);
    page("beforeprint");
    expect(host.style).toMatchObject({ width: "42rem", height: "15rem", flex: "none" });
    host.clientWidth = 672;
    page("beforeprint");
    expect(drawn.at(-1)?.w).toBe(672);
    host.clientWidth = 900;
    page("afterprint");
    expect(host.style).toMatchObject({ width: "", height: "", flex: "" });
    expect(drawn.at(-1)?.w).toBe(900);
  });
});

test("nothing of the map shows before its own sheet, and a chunk that fails gives its parts back", () => {
  const read = (f: string) => readFileSync(`web/${f}`, "utf8");
  // The first sheet holds the place, and the map's own sheet shows what stands in it.
  expect(read("style.css")).toContain(".map > * { visibility: hidden; }");
  expect(read("branches.css")).toContain(".map > * { visibility: visible; }");
  expect(read("app.ts")).toContain('for (const part of $("topology").parentElement?.children ?? []) (part as HTMLElement).style.visibility = "visible";');
});

test("a state count is n/a until the fleet has been read, and only a count above zero draws the eye", () => {
  const app = readFileSync("web/app.ts", "utf8");
  const html = readFileSync("web/index.html", "utf8");
  const css = readFileSync("web/branches.css", "utf8");
  // Never zero for a fleet that could not be read: "0 failed" reads as all well.
  expect(app).toContain('textContent = fleetLoaded ? String(n) : "n/a"');
  expect(app).toContain('chip.classList.toggle("none", !n)');
  expect(css).toContain(".state-chips .none .n { color: var(--dim);");
  const chips = html.slice(html.indexOf('class="state-chips"')).split("</div>")[0] ?? "";
  expect(chips.match(/<button[^>]*class="none"/g)).toHaveLength(4);
  expect(chips.match(/class="n">n\/a</g)).toHaveLength(4);
});
