import { defined } from "../defined.ts";
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { countTicks, overview, sessionAges } from "../web/insights.ts";
import { compareReading, noReading, profileFocus, renderTotals } from "../web/profile-views.ts";
import { meanStep } from "../web/mean.ts";
import { breakdown, head, compareCreated } from "../web/dashboard.ts";
import { natural } from "../web/dom.ts";
import { lanes } from "../web/lanes.ts";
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
  const frame = { kind: "progress", title: "Render", label: "frame 14 of 10..19", done: 5, total: 10 } as const;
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

type FakeNode = { tag: string; attrs: Record<string, string>; children: (FakeNode | string)[]; style: Record<string, unknown>; textContent?: string };
/** Runs `body` with a document whose elements only record what the dashboard puts on them. */
function withRecordingDom<T>(body: () => T): T {
  const make = (tag: string) => ({
    tag, attrs: {} as Record<string, string>, children: [] as unknown[], style: { setProperty() {} }, dataset: {}, classList: { add() {}, toggle() {} },
    setAttribute(k: string, v: string) { this.attrs[k] = v; }, getAttribute(k: string) { return this.attrs[k] ?? null; }, addEventListener() {},
    append(...kids: unknown[]) { this.children.push(...kids); }, prepend(...kids: unknown[]) { this.children.unshift(...kids); }, replaceChildren(...kids: unknown[]) { this.children = kids; }, remove() {},
    get childNodes() { return this.children; }, querySelector: () => null,
  });
  const fakes = { document: { createElement: make, createElementNS: (_: string, tag: string) => make(tag) }, HTMLElement: class {} };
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

function dashboard(view: string, machines: Pick<Item, "machine" | "profile">[]): FakeNode[] {
  const items = machines.map((m, i): Item => ({ id: `s${i}`, backend: "grok", repo: "acme/docs", branch: null, created: "2026-12-12T00:00:00Z", sortie_version: null, gauntlet_version: null, microagent_version: null, ...m }));
  return withRecordingDom(() => overview(items, {
    view, now: Date.parse("2026-12-12T01:00:00Z"), interval: 2, nowMs: () => 0, monoMs: () => 0, runs: {}, api: () => Promise.reject(new Error("no server")),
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
  });
});
