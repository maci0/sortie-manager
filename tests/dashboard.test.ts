import { defined } from "../defined.ts";
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { countTicks, overview, sessionAges } from "../web/insights.ts";
import { compareReading, noReading, profileFocus, renderTotals } from "../web/profile-views.ts";
import { meanStep } from "../web/mean.ts";
import { breakdown, head, compareCreated } from "../web/dashboard.ts";
import { natural } from "../web/dom.ts";
import { lanes } from "../web/lanes.ts";
import { REAL_BROWSER_TIMERS } from "../web/timers.ts";
import { COLORS, LAMP_COLOR, lampOf, type Graph } from "../web/viz/model.ts";
import type { Item } from "../web/types.ts";

const fleet = [
  { machine: "running", backend: "grok" },
  { machine: "failed", backend: "grok" },
  { machine: "refused", backend: "grok" },
  { machine: "unknown", backend: "ssh" },
  { machine: "stopped", backend: "ssh" },
  { machine: "running", backend: "agy" },
];

test("breakdown counts machines and states per key, largest group first", () => {
  expect(breakdown(fleet, (i) => i.backend)).toEqual([
    { key: "grok", total: 3, lamps: { running: 1, caution: 0, failed: 2, idle: 0 } },
    { key: "ssh", total: 2, lamps: { running: 0, caution: 1, failed: 0, idle: 1 } },
    { key: "agy", total: 1, lamps: { running: 1, caution: 0, failed: 0, idle: 0 } },
  ]);
  expect(breakdown([], () => "x")).toEqual([]);
});

test("head keeps the first rows and counts what it left out", () => {
  const rows = breakdown(fleet, (i) => i.backend);
  expect(head(rows, 1)).toEqual({ shown: [defined(rows[0])], restGroups: 2, restMachines: 3 });
  expect(head(rows, 9)).toEqual({ shown: rows, restGroups: 0, restMachines: 0 });
  // Empty-fleet DASH_ROWS boundaries. Keeping 0 rows puts every group in rest. Negative keep
  // must never slice from the end.
  expect(head(rows, 0)).toEqual({ shown: [], restGroups: 3, restMachines: 6 });
  expect(head(rows, -1)).toEqual({ shown: [], restGroups: 3, restMachines: 6 });
  expect(head([], 6)).toEqual({ shown: [], restGroups: 0, restMachines: 0 });
});

test("breakdown folds NFC/NFD spellings of one key into one group", () => {
  const nfc = "caf\u00e9";
  const nfd = "cafe\u0301";
  expect(breakdown([{ machine: "running", backend: nfd }, { machine: "failed", backend: nfc }], (i) => i.backend)).toEqual([
    { key: nfc, total: 2, lamps: { running: 1, caution: 0, failed: 1, idle: 0 } },
  ]);
});

test("breakdown ties the base-sensitivity collator calls equal break by code point, not fleet order", () => {
  // `natural` (sensitivity "base") calls "Cafe"/"cafe" and "cafe"/"café" equal: without
  // the codepoint tie-break the row order followed Map insertion (fleet) order, so the
  // same groups rendered in different orders on different loads.
  for (const pair of [["Cafe", "cafe"], ["cafe", "Cafe"], ["caf\u00e9", "cafe"], ["cafe", "caf\u00e9"]] as const) {
    const rows = breakdown(pair.map((backend) => ({ machine: "running", backend })), (i) => i.backend);
    expect(rows.map((r) => r.key)).toEqual([...pair].sort());
  }
});

test("distro marks carry no foreign brand colour (behaviour-pinned in distro.test.ts)", () => {
  // distro.test.ts runs distroIcon with a fake document and asserts every mark's
  // fill is var(--dim) on the path element itself; this source check stays only
  // as a cheap brand-hex tripwire for values outside the path (e.g. a data: URI).
  const src = readFileSync("web/distro.ts", "utf8");
  expect(src).not.toMatch(/hex:/);
  expect(src).toContain("var(--dim)");
});

test("numeric names and chronological sorting keep unknown dates last", () => {
  expect(["node-10", "node-2", "Node-1"].sort(natural)).toEqual(["Node-1", "node-2", "node-10"]);
  const earlier = "2026-12-12T08:00:00+08:00";
  const later = "2026-12-12T01:00:00Z";
  const dates = ["unknown", later, earlier];
  expect([...dates].sort(compareCreated)).toEqual([earlier, later, "unknown"]);
  expect([...dates].sort((a, b) => compareCreated(a, b, true))).toEqual([later, earlier, "unknown"]);
  expect(sessionAges(dates.map((created) => ({ created, machine: "running", profile: "shell" })), Date.parse(later))).toEqual([3600, 0]);
  // A non-finite clock names no age (NaN would poison the median and the sort).
  expect(sessionAges(dates.map((created) => ({ created, machine: "running", profile: "shell" })), Number.NaN)).toEqual([]);
  expect(sessionAges(dates.map((created) => ({ created, machine: "running", profile: "shell" })), Number.POSITIVE_INFINITY)).toEqual([]);
});

test("profile views cover the launch catalog and arbitrary script names", () => {
  const names = "shell devcontainer code-server jupyter gauntlet paseo docker buildkit playwright postgres redis ollama vllm ray ghrunner blender nomad k0s bench geekbench custom".split(" ");
  expect(new Set(names.map((name) => profileFocus(name).title)).size).toBe(names.length);
  expect(profileFocus("__proto__")).toEqual(profileFocus("custom"));
});

test("render farm sums reported worker ranges and rejects invalid counts", () => {
  const frame = { kind: "progress", title: "Render", label: "frame 14 of 10 to 19", done: 5, total: 10 } as const;
  expect(renderTotals([])).toBeNull();
  expect(renderTotals([frame, { ...frame, done: 0 }])).toEqual({ started: 5, total: 20 });
  expect(renderTotals([{ ...frame, done: 11 }])).toBeNull();
});

test("running-mean step averages finite extremes instead of overflowing to Infinity", () => {
  expect(meanStep(1e308, 2, 1e308)).toBe(1e308);
  expect(meanStep(1e308, 2, -1e308)).toBe(0);
  expect(meanStep(0, 1, 7)).toBe(7);
  expect(Number.isFinite(meanStep(5, 2, Number.POSITIVE_INFINITY))).toBe(false);
});

test("workload metric sorting keeps zero and puts missing samples last in both directions", () => {
  const data = [null, 0, 77, 23, null];
  expect(data.toSorted((a, b) => compareReading(a, b, false))).toEqual([77, 23, 0, null, null]);
  expect(data.toSorted((a, b) => compareReading(a, b, true))).toEqual([0, 23, 77, null, null]);
  // Non-finite readings are missing readings (metric() renders them "n/a"):
  // they sort last in both directions, never first or by NaN comparator.
  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    const mixed = [bad, 77, null, 0, 23];
    expect(mixed.toSorted((a, b) => compareReading(a, b, false))).toEqual([77, 23, 0, bad, null]);
    expect(mixed.toSorted((a, b) => compareReading(a, b, true))).toEqual([0, 23, 77, bad, null]);
    expect(compareReading(bad, 5, true)).toBeGreaterThan(0);
    expect(compareReading(5, bad, false)).toBeLessThan(0);
    expect(compareReading(bad, null, true)).toBe(0);
  }
});

test("table cells are marked missing only while they hold no reading, never for a real 0", () => {
  for (const lines of [["n/a"], ["Review data n/a"], ["Frame range n/a", "Probe unavailable"]]) expect(noReading(lines), lines.join()).toBe(true);
  for (const lines of [[], ["0%"], ["0 B/s"], ["0.0 °C"], ["0 active · 0 completed"], ["bench-1", "Probe unavailable"], ["n/a", "Run · 12"]]) expect(noReading(lines), lines.join()).toBe(false);
  // Both painters toggle, so the mark goes when a reading arrives.
  const src = readFileSync("web/profile-views.ts", "utf8");
  expect(src).toContain('cell.classList.toggle("missing", noReading([cell.textContent]))');
  expect(src).toContain('info.classList.toggle("missing", noReading(');
  expect(src).toContain('el("td", { className: "num missing" }, "n/a")');
});

test("creation timeline ticks are even whole numbers up to the fleet size", () => {
  const expected: [number, number[]][] = [
    [1, [0, 1]], [3, [0, 1, 2, 3]], [4, [0, 1, 2, 3, 4]], [6, [0, 2, 4, 6]], [7, [0, 2, 4, 6]],
    [9, [0, 2, 4, 6, 8]], [46, [0, 10, 20, 30, 40]], [60, [0, 20, 40, 60]], [250, [0, 100, 200]], [0, [0]], [Infinity, [0]],
  ];
  for (const [count, ticks] of expected) expect(countTicks(count), String(count)).toEqual(ticks);
  expect(readFileSync("web/insights.ts", "utf8")).toContain("for (const value of countTicks(count)) {");
});

type FakeNode = { tag: string; attrs: Record<string, string>; children: (FakeNode | string)[]; style: Record<string, unknown>; dataset: Record<string, string>; on: Record<string, (e: unknown) => void>; tabIndex?: number; role?: string; scrollTop?: number; scrollLeft?: number; textContent?: string; value?: string; onclick?: () => void };
/** What `document.querySelectorAll` finds: the dashboard now on the page, reduced to its scroll regions. */
let page: FakeNode[] = [];
let frames: (() => void)[] = [];
/** Runs `body` with a document whose elements only record what the dashboard puts on them. */
function withRecordingDom<T>(body: () => T): T {
  type Made = ReturnType<typeof make>;
  function make(tag: string) {
    const node = {
      tag, attrs: {} as Record<string, string>, children: [] as unknown[], up: undefined as { children: unknown[] } | undefined,
      style: { setProperty() {} }, dataset: {}, on: {} as Record<string, unknown>, classList: { add() {}, toggle() {} },
      setAttribute(k: string, v: string) { node.attrs[k] = v; }, getAttribute: (k: string) => node.attrs[k] ?? null, removeAttribute(k: string) { delete node.attrs[k]; },
      addEventListener(k: string, f: unknown) { node.on[k] = f; }, querySelector: () => null,
      append(...kids: unknown[]) { node.replaceChildren(...node.children, ...kids); }, prepend(...kids: unknown[]) { node.replaceChildren(...kids, ...node.children); },
      replaceChildren(...kids: unknown[]) { node.children = kids; for (const k of kids) if (typeof k === "object") (k as Made).up = node; },
      after(kid: unknown) { place(1, kid); }, before(kid: unknown) { place(0, kid); }, remove() {},
      get childNodes() { return node.children; }, get cells() { return node.children; }, get rows() { return node.children; },
    };
    const place = (offset: number, kid: unknown) => { node.up?.children.splice(node.up.children.indexOf(node) + offset, 0, kid); (kid as Made).up = node.up; };
    return node;
  }
  const fakes = { requestAnimationFrame: (f: () => void) => frames.push(f), document: { querySelectorAll: () => page, createElement: make, createElementNS: (_: string, tag: string) => make(tag) }, HTMLElement: class {}, Option: function Option(_: string, value: string) { return Object.assign(make("option"), { value }); } };
  const had = Object.entries(fakes).map(([name, value]) => {
    const old = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true });
    return [name, old] as const;
  });
  try {
    return body();
  } finally {
    for (const [name, old] of had) {
      if (old) Object.defineProperty(globalThis, name, old);
      else Reflect.deleteProperty(globalThis, name);
    }
  }
}
const walk = (n: FakeNode | string): FakeNode[] => typeof n === "string" ? [] : [n, ...n.children.flatMap(walk)];
const words = (n: FakeNode): string => [n.textContent ?? "", ...n.children.map((c) => typeof c === "string" ? c : words(c))].join("");

function dashboard(view: string, machines: (Pick<Item, "machine" | "profile"> & Partial<Item>)[]): FakeNode[] {
  const items = machines.map((m, i): Item => ({ id: `s${i}`, backend: "grok", repo: "acme/docs", branch: null, created: "2026-12-12T00:00:00Z", sortie_version: null, gauntlet_version: null, microagent_version: null, ...m }));
  return withRecordingDom(() => overview(items, {
    view, now: Date.parse("2026-12-12T01:00:00Z"), interval: 2, nowMs: () => 0, monoMs: () => 0, timers: { ...REAL_BROWSER_TIMERS, setTimeout: () => 0 as unknown as ReturnType<typeof setTimeout> }, runs: {}, api: () => Promise.reject(new Error("no server")),
    duration: (s) => `${s}s`, since: (at) => at, setFilter() {}, changeView() {}, select() {}, shortName: (i) => i.id, hubOf: (i) => i.backend, tokRate: () => null, tok: String,
    sorters: { state: () => 0, rate: () => 0, oldest: () => 0 },
  }) as unknown as FakeNode[]).flatMap(walk);
}

test("a profile page paints every machine state in its own lamp color, all six at once", () => {
  // Largest first, so "stopped" is the sixth group: it used to take the sixth series color, the red of a failed machine.
  const states = ["running", "finished", "unknown", "failed", "refused", "stopped"];
  // The gauntlet board has no metrics, so this page needs no sampling.
  const nodes = dashboard("gauntlet", states.flatMap((machine, i) => Array.from({ length: 6 - i }, () => ({ machine, profile: "gauntlet" }))));
  const wanted = states.map((s) => LAMP_COLOR[lampOf(s)]);
  expect(nodes.filter((n) => n.tag === "circle").map((n) => n.attrs["stroke"])).toEqual(wanted);
  expect(nodes.filter((n) => typeof n.style["background"] === "string" && n.style["background"] !== "").map((n) => String(n.style["background"]))).toEqual(wanted);
});

test("the profile mix still folds profiles past the fifth into one arc", () => {
  const nodes = dashboard("", Array.from({ length: 8 }, (_, i) => ({ machine: "running", profile: `p${i}` })));
  const arcs = nodes.filter((n) => n.tag === "circle").map((n) => n.attrs["stroke"]);
  expect(arcs).toHaveLength(6);
  expect(arcs.at(-1)).toBe(COLORS.red);
});

test("a fleet of one reads in the singular", () => {
  const nodes = dashboard("", [{ machine: "running", profile: "shell" }]);
  expect(nodes.some((n) => words(n) === "Median age 3600s · 1 start")).toBe(true);
  const labels = nodes.map((n) => n.attrs["aria-label"] ?? "");
  expect(labels).toContain("grok, 1 machine, filter the fleet to grok");
  expect(labels.some((l) => l.startsWith("1 current session created between"))).toBe(true);
});

test("the lanes panel is rebuilt only when what it shows changes, not on every telemetry tick", () => {
  const items = ["a", "b"].map((id): Item => ({ id, machine: "running", profile: "shell", backend: "grok", repo: "acme/docs", branch: null, created: "2026-12-12T00:00:00Z", sortie_version: null, gauntlet_version: null, microagent_version: null }));
  const graph = (over: Partial<Graph> = {}): Graph => ({ selected: "a", activity: 0,
    machines: items.map((i) => ({ id: i.id, label: i.id, detail: i.profile, lamp: "running", backend: i.backend, rate: null })), ...over });
  withRecordingDom(() => {
    let builds = 0;
    const picker = { value: "auto", options: [{}], onchange: () => {} };
    const panel = { hidden: false, style: {}, querySelectorAll: () => [], replaceChildren() { builds++; } };
    Object.assign(document, { activeElement: null, querySelector: () => picker, getElementById: (id: string) => id === "lanes" ? panel : {} });
    const draw = (g: Graph, list = items) => { lanes(g, list, () => {}, () => {}, ""); return builds; };
    expect(draw(graph())).toBe(1);
    // A tick of the open machine only moves its traffic figure, which the lanes do not show.
    // A rebuild here drops a click held across it and focuses the focused tile again.
    expect(draw(graph({ activity: 0.7 }))).toBe(1);
    expect(draw(graph({ selected: "b" }))).toBe(2);
    expect(draw(graph({ selected: "b", machines: graph().machines.map((m) => ({ ...m, rate: 5, detail: "5 tok/s" })) }))).toBe(3);
    expect(draw(graph())).toBe(4);
    picker.value = "repo";
    expect(draw(graph())).toBe(5);
    expect(draw(graph(), items.map((i) => ({ ...i, repo: "acme/site" })))).toBe(6);
    // Finished and unknown share a lamp, and the tile names which it is.
    expect(draw(graph(), items.map((i) => ({ ...i, repo: "acme/site", machine: "unknown" })))).toBe(7);
  });
});

test("a tile names the machine's own state, not all that its lamp can mean", () => {
  const states: Item["machine"][] = ["running", "finished", "unknown", "refused", "stopped"];
  const items = states.map((machine): Item => ({ id: machine, machine, profile: "shell", backend: "grok", repo: null, branch: null, created: "2026-12-12T00:00:00Z", sortie_version: null, gauntlet_version: null, microagent_version: null }));
  const graph: Graph = { selected: null, activity: 0, machines: items.map((i) => ({ id: i.id, label: "m", detail: i.profile, lamp: lampOf(i.machine), backend: "grok", rate: null })) };
  withRecordingDom(() => {
    const picker = { value: "backend", options: [{}], onchange: () => {} };
    let drawn: FakeNode[] = [];
    const panel = { hidden: false, style: {}, querySelectorAll: () => [], replaceChildren(...nodes: FakeNode[]) { drawn = nodes.flatMap(walk); } };
    Object.assign(document, { activeElement: null, querySelector: () => picker, getElementById: (id: string) => id === "lanes" ? panel : {} });
    const tiles = (mode: string) => {
      picker.value = mode;
      lanes(graph, items, () => {}, () => {}, "");
      return Object.fromEntries(drawn.filter((n) => n.dataset["machine"]).map((n) => [n.dataset["machine"], words(n)]));
    };
    expect(tiles("backend")).toEqual({ running: " mrunning", finished: " mfinished\u00a0· finished", unknown: " munknown\u00a0· unknown", refused: " mrefused\u00a0· refused", stopped: " mstopped\u00a0· stopped" });
    // A lane named after the state says it once; one that holds two states says it per tile.
    expect(tiles("state")).toEqual({ running: " mrunning", finished: " mfinished\u00a0· finished", unknown: " munknown\u00a0· unknown", refused: " mrefused\u00a0· refused", stopped: " mstopped" });
  });
});

test("a map view the browser brings back after a reload shows its panel without a change event", () => {
  withRecordingDom(() => {
    const picker = { value: "links", options: [{}], onchange: () => {} };
    const panel = { hidden: false, style: {}, querySelectorAll: () => [], replaceChildren() {} }, map = { hidden: true };
    Object.assign(document, { activeElement: null, querySelector: () => picker, getElementById: (id: string) => id === "lanes" ? panel : map });
    const shown = () => { lanes({ selected: null, activity: null, machines: [] }, [], () => {}, () => {}, ""); return { panel: !panel.hidden, map: !map.hidden }; };
    expect(shown()).toEqual({ panel: false, map: true });
    picker.value = "repo";
    expect(shown()).toEqual({ panel: true, map: false });
  });
});

test("every keyboard stop the dashboard rebuilds is an HTML element with a focus key", () => {
  // The page restores focus after a poll only to an HTML element, by its key: without both, focus fell to the body every 15 s.
  for (const view of ["", "k0s", "blender", "gauntlet"]) {
    // A failed machine is listed under both "Needs attention" and "Oldest sessions".
    const nodes = dashboard(view, ["running", "failed"].map((machine) => ({ machine, profile: view || "shell" })));
    const stops = nodes.filter((n) => n.tabIndex === 0 || ["button", "select", "summary"].includes(n.tag));
    expect(stops.length).toBeGreaterThan(5);
    expect(stops.filter((n) => !n.dataset["focusKey"] || n.tag === "svg").map((n) => `${n.tag} ${n.attrs["aria-label"] ?? words(n)}`), view).toEqual([]);
    const keys = stops.map((n) => n.dataset["focusKey"]);
    expect(new Set(keys).size, view).toBe(keys.length);
  }
});

test("the session chart's keyboard cursor survives the rebuild a poll makes, and leaving it clears it", () => {
  const draw = () => {
    const nodes = dashboard("", [{ machine: "running", profile: "shell" }]);
    const chart = defined(nodes.find((n) => n.dataset["focusKey"] === "chart:starts"));
    const line = defined(walk(chart).find((n) => n.tag === "line" && "visibility" in n.attrs));
    return { fire: (type: string, key = "") => defined(chart.on[type])({ key, preventDefault() {} }), at: () => line.attrs["visibility"] === "visible" ? line.attrs["x1"] : null };
  };
  const first = draw();
  first.fire("focus");
  expect(first.at()).toBeNull();
  first.fire("keydown", "End");
  first.fire("keydown", "ArrowLeft");
  expect(first.at()).toBe(String(584 * 39 / 40));
  // A browser that blurs a removed element does so after the new chart exists.
  const second = draw();
  first.fire("blur");
  second.fire("focus");
  expect(second.at()).toBe(first.at() ?? String(584 * 39 / 40));
  second.fire("keydown", "ArrowRight");
  expect(second.at()).toBe("584");
  second.fire("blur");
  const third = draw();
  third.fire("focus");
  expect(third.at()).toBeNull();
});

test("Home on the session chart counts the oldest machine", () => {
  // 26.656 s and the 64.608 s to the older one add up to a little more than its 91.264 s.
  const created = [91_264, 26_656].map((ms) => new Date(Date.parse("2026-12-12T01:00:00Z") - ms).toISOString());
  const nodes = dashboard("", created.map((at) => ({ machine: "running", profile: "shell", created: at })));
  const chart = defined(nodes.find((n) => n.dataset["focusKey"] === "chart:starts"));
  defined(chart.on["keydown"])({ key: "Home", preventDefault() {} });
  expect(nodes.map((n) => n.textContent).filter((t) => t?.includes("already created"))).toEqual([expect.stringContaining("1 of 2 already created")]);
});

test("scroll regions keep their position over a poll, and start at the top on another page", () => {
  const show = (view: string, profile = view) => {
    const nodes = dashboard(view, [{ machine: "running", profile }]);
    page = nodes.filter((n) => (n.attrs["role"] ?? n.role) === "region");
    // Replacing or re-attaching an element puts its scroll back to the start.
    for (const n of page) n.scrollTop = n.scrollLeft = 0;
    withRecordingDom(() => { for (const f of frames.splice(0)) f(); });
    return page;
  };
  const at = () => page.map((n) => [n.dataset["focusKey"], n.scrollTop, n.scrollLeft]);
  try {
    for (const n of show("k0s")) { n.scrollTop = 90; n.scrollLeft = 40; }
    show("k0s");
    expect(at()).toEqual([["readings", 90, 40], ["k0s-diagram", 90, 40], ["legend", 90, 40]]);
    show("bench");
    expect(at()).toEqual([["readings", 0, 0], ["legend", 0, 0]]);
  } finally {
    page = [];
    frames = [];
  }
});

test("a readings table keeps its sort and worker filter when the fleet changes, and drops them on another page", () => {
  const show = (machines: string[], profile = "k0s") => {
    const nodes = dashboard(profile, machines.map((machine) => ({ machine, profile })));
    const keyed = (key: string) => defined(nodes.find((n) => n.dataset["focusKey"] === key));
    const cpu = keyed("metric:cpu"), filter = keyed("worker-filter");
    const column = defined(nodes.find((n) => n.tag === "th" && n.children.includes(cpu)));
    return { filter, press: () => withRecordingDom(() => defined(cpu.onclick)()),
      state: () => [column.attrs["aria-sort"], cpu.attrs["aria-label"], (defined(filter.children[0]) as FakeNode).value] };
  };
  const first = show(["running", "running"]);
  first.press();
  first.press();
  first.filter.value = "Direct"; // a real select reads this from its options
  const kept = ["ascending", "Sort by CPU, ascending", "Direct"];
  const second = show(["running", "stopped"]);
  expect(second.state()).toEqual(kept);
  second.filter.value = "Direct";
  expect(show(["running", "stopped", "running"]).state()).toEqual(kept);
  expect(show(["running"], "blender").state()).toEqual([undefined, "Sort by CPU", ""]);
});
