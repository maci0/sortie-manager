import { defined } from "../defined.ts";
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { countTicks, firstSteps, median, overview, sessionAges, type Context } from "../web/insights.ts";
import { calling, figure, fullScale, spanOf, sparkline, stateBar, timeAxis, timeTicks } from "../web/instrument.ts";
import { compareReading, profileFocus, renderTotals } from "../web/profile-views.ts";
import { meanStep } from "../web/mean.ts";
import { breakdown, head, compareCreated, compareInstants } from "../web/dashboard.ts";
import { natural } from "../web/dom.ts";
import { when } from "../web/time.ts";
import { REAL_BROWSER_TIMERS } from "../web/timers.ts";
import { lampOf } from "../web/viz/model.ts";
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
  // Keeping none puts every group in the rest, and a negative number does not count from the end.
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

test("groups whose names differ only in case or accent keep one order, whatever the order of the fleet", () => {
  // `natural` (sensitivity "base") calls "Cafe"/"cafe" and "cafe"/"café" equal, so code points break the tie.
  for (const pair of [["Cafe", "cafe"], ["cafe", "Cafe"], ["caf\u00e9", "cafe"], ["cafe", "caf\u00e9"]] as const) {
    const rows = breakdown(pair.map((backend) => ({ machine: "running", backend })), (i) => i.backend);
    expect(rows.map((r) => r.key)).toEqual([...pair].sort());
  }
});

test("names sort by their numbers, and dates by time with unknown ones last", () => {
  expect(["node-10", "node-2", "Node-1"].sort(natural)).toEqual(["Node-1", "node-2", "node-10"]);
  const earlier = "2026-12-12T08:00:00+08:00";
  const later = "2026-12-12T01:00:00Z";
  const dates = ["unknown", later, earlier];
  expect([...dates].sort(compareCreated)).toEqual([earlier, later, "unknown"]);
  expect([...dates].sort((a, b) => compareCreated(a, b, true))).toEqual([later, earlier, "unknown"]);
  expect([...dates].sort(compareCreated)).toEqual([earlier, later, "unknown"]);
  expect([null, 20, 10, null].toSorted((a, b) => compareInstants(a, b))).toEqual([10, 20, null, null]);
  expect([null, 20, 10, null].toSorted((a, b) => compareInstants(a, b, true))).toEqual([20, 10, null, null]);
  const itemEarlier = { created: earlier };
  const itemLater = { created: later };
  const itemUnknown = { created: "unknown" };
  expect([itemUnknown, itemLater, itemEarlier].toSorted(compareCreated)).toEqual([itemEarlier, itemLater, itemUnknown]);
  expect([itemUnknown, itemLater, itemEarlier].toSorted((a, b) => compareCreated(a, b, true))).toEqual([itemLater, itemEarlier, itemUnknown]);
  itemEarlier.created = "2026-12-12T02:00:00Z";
  expect([itemUnknown, itemLater, itemEarlier].toSorted(compareCreated)).toEqual([itemLater, itemEarlier, itemUnknown]);
  expect(sessionAges(dates.map((created) => ({ created, machine: "running", profile: "shell" })), Date.parse(later))).toEqual([3600, 0]);
  // Without a finite clock there are no ages: a NaN among them would spoil the median and the sort.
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
  // A reading that is not finite counts as missing (`metric()` shows it as "n/a") and sorts last in both directions.
  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    const mixed = [bad, 77, null, 0, 23];
    expect(mixed.toSorted((a, b) => compareReading(a, b, false))).toEqual([77, 23, 0, bad, null]);
    expect(mixed.toSorted((a, b) => compareReading(a, b, true))).toEqual([0, 23, 77, bad, null]);
    expect(compareReading(bad, 5, true)).toBeGreaterThan(0);
    expect(compareReading(5, bad, false)).toBeLessThan(0);
    expect(compareReading(bad, null, true)).toBe(0);
  }
});

test("creation timeline ticks are even whole numbers up to the fleet size", () => {
  const expected: [number, number[]][] = [
    [1, [0, 1]], [3, [0, 1, 2, 3]], [4, [0, 1, 2, 3, 4]], [6, [0, 2, 4, 6]], [7, [0, 2, 4, 6]],
    [9, [0, 2, 4, 6, 8]], [46, [0, 10, 20, 30, 40]], [60, [0, 20, 40, 60]], [250, [0, 100, 200]], [0, [0]], [Infinity, [0]],
  ];
  for (const [count, ticks] of expected) expect(countTicks(count), String(count)).toEqual(ticks);
  expect(readFileSync("web/insights.ts", "utf8")).toContain("for (const value of countTicks(count)) {");
});

type FakeNode = { tag: string; className?: string; attrs: Record<string, string>; children: (FakeNode | string)[]; style: Record<string, unknown>; dataset: Record<string, string>; on: Record<string, (e: unknown) => void>; tabIndex?: number; role?: string; scrollTop?: number; scrollLeft?: number; textContent?: string; value?: string; onclick?: () => void };
/** What `document.querySelectorAll` finds: the dashboard now on the page, reduced to its scroll regions. */
let page: FakeNode[] = [];
let frames: (() => void)[] = [];
/** The listeners on the document that still wait. */
const waiting: { fn: (e: unknown) => void; signal: AbortSignal }[] = [];
const elsewhere = () => withRecordingDom(() => { for (const w of waiting.splice(0)) if (!w.signal.aborted) w.fn({ target: null }); });
/** Runs `body` with a document whose elements only record what the dashboard puts on them. */
function withRecordingDom<T>(body: () => T): T {
  type Made = ReturnType<typeof make>;
  function make(tag: string) {
    const node = {
      tag, attrs: {} as Record<string, string>, children: [] as unknown[], up: undefined as { children: unknown[] } | undefined,
      style: { setProperty() {} }, dataset: {}, on: {} as Record<string, unknown>, classList: { add() {}, toggle() {} },
      setAttribute(k: string, v: string) { node.attrs[k] = v; }, getAttribute: (k: string) => node.attrs[k] ?? null, removeAttribute(k: string) { delete node.attrs[k]; },
      addEventListener(k: string, f: unknown) { node.on[k] = f; }, querySelector: () => null, contains: () => false,
      append(...kids: unknown[]) { node.replaceChildren(...node.children, ...kids); }, prepend(...kids: unknown[]) { node.replaceChildren(...kids, ...node.children); },
      replaceChildren(...kids: unknown[]) { node.children = kids; for (const k of kids) if (typeof k === "object") (k as Made).up = node; },
      after(...kids: unknown[]) { place(1, ...kids); }, before(...kids: unknown[]) { place(0, ...kids); }, remove() {},
      get childNodes() { return node.children; }, get firstElementChild() { return node.children[0] ?? null; }, get lastElementChild() { return node.children.at(-1) ?? null; }, get cells() { return node.children; }, get rows() { return node.children; },
    };
    const place = (offset: number, ...kids: unknown[]) => { node.up?.children.splice(node.up.children.indexOf(node) + offset, 0, ...kids); for (const kid of kids) (kid as Made).up = node.up; };
    return node;
  }
  const fakes = { requestAnimationFrame: (f: () => void) => frames.push(f), document: { addEventListener: (_: string, fn: (e: unknown) => void, { signal }: { signal: AbortSignal }) => { waiting.push({ fn, signal }); }, querySelectorAll: () => page, createElement: make, createElementNS: (_: string, tag: string) => make(tag) }, HTMLElement: class {}, Option: function Option(_: string, value: string) { return Object.assign(make("option"), { value }); } };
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

function dashboard(view: string, machines: (Pick<Item, "machine" | "profile"> & Partial<Item>)[], over: Partial<Context> = {}): FakeNode[] {
  const items = machines.map((m, i): Item => ({ id: `s${i}`, backend: "grok", repo: "acme/docs", branch: null, created: "2026-12-12T00:00:00Z", sortie_version: null, gauntlet_version: null, microagent_version: null, ...m }));
  return withRecordingDom(() => overview(items, {
    view, now: Date.parse("2026-12-12T01:00:00Z"), readAt: 0, interval: 2, nowMs: () => 0, monoMs: () => 0, timers: { ...REAL_BROWSER_TIMERS, setTimeout: () => 0 as unknown as ReturnType<typeof setTimeout> }, runs: {}, api: () => Promise.reject(new Error("no server")),
    duration: (s) => `${s}s`, since: (at) => at, setFilter() {}, changeView() {}, select() {}, shortName: (i) => i.id, hubOf: (i) => i.backend, tokRate: () => null, tok: String,
    fleet: null, linesChanged: () => "n/a",
    sorters: { state: () => 0, rate: () => 0, oldest: () => 0 }, ...over,
  }) as unknown as FakeNode[]).flatMap(walk);
}

const classed = (nodes: FakeNode[], name: string) => nodes.filter((n) => (n.className ?? "").split(" ").includes(name));

test("a card keeps the place of its title as it folds, and every folded card is equally high", () => {
  const css = readFileSync("web/insights.css", "utf8");
  expect(css).toContain(".dashboard .card { padding: 0.875rem clamp(1rem, 100% - 29rem, 1.25rem) 1.125rem;");
  expect(css).toContain(".dashboard .card:not([open], .wall-card) { align-self: start; padding-bottom: 0.875rem; }");
  expect(css).toContain(".dashboard .card[open]:has(> .dash-list:last-child) { padding-bottom: 0.75rem; }"); // folded, it would outweigh the line above
  // A summary 44px high for a finger takes the padding, not more height. The two lines of **Needs attention** on a phone fill it.
  const shell = readFileSync("web/shell.css", "utf8");
  expect(shell).toContain(".deck .card > summary { margin-top: var(--pull, -0.625rem); }");
  expect(shell).toContain(".deck .card:not([open]) > summary { margin-bottom: var(--pull, -0.625rem); }");
  expect(css).toContain(".dashboard .attention > summary { --pull: 0;");
  // The folded cards outside the start page are as high.
  expect(readFileSync("web/style.css", "utf8")).toContain("#job-timeline, #log-search { margin-top: var(--gap); padding: 0.875rem clamp(1rem, 100% - 29rem, 1.25rem);");
  expect(readFileSync("web/machine.css", "utf8")).toContain("#grok-usage { padding: 0.875rem clamp(1rem, 100% - 29rem, 1.25rem);");
});

test("a time label stays inside the charts that end at the edge of their card", () => {
  const left = withRecordingDom(() => (timeAxis([{ at: 0, label: "8:00 PM", day: false }, { at: 1, label: "12:00 PM", day: false }], (at) => at) as unknown as FakeNode).children.map((c) => (c as FakeNode).style["left"]));
  expect(left).toEqual(["clamp(var(--keep, 0) * 2.1em, 0%, 100% - var(--keep, 0) * 2.1em)", "clamp(var(--keep, 0) * 2.4em, 100%, 100% - var(--keep, 0) * 2.4em)"]);
  expect(readFileSync("web/insights.css", "utf8")).toContain(".plot + .time-axis { --keep: 1;");
  expect(readFileSync("web/history.css", "utf8")).toContain(".axis { --keep: 1;");
});

test("the shares of a fleet mix have one count of decimals over the card, whose columns stand side by side", () => {
  const shares = (profiles: string[], backends: string[]) => classed(dashboard("", profiles.map((profile, i) => ({ machine: "running", profile, backend: defined(backends[i]) }))), "share").map((n) => words(n));
  const eight = (n: number, one: string, other: string) => Array.from({ length: 8 }, (_, i) => (i < n ? one : other));
  expect(shares(eight(7, "gauntlet", "shell"), eight(6, "grok", "agy"))).toEqual(["87.5%", "12.5%", "75.0%", "25.0%"]);
  expect(shares(eight(6, "gauntlet", "shell"), eight(6, "grok", "agy"))).toEqual(["75%", "25%", "75%", "25%"]);
});

test("a profile page paints every machine state in its own lamp color, all six at once", () => {
  // The groups stand largest first. A color by position gave the sixth one, "stopped", the red of a failed machine.
  const states = ["running", "finished", "unknown", "failed", "refused", "stopped"];
  // The gauntlet board has no metrics, so this page needs no sampling.
  const nodes = dashboard("gauntlet", states.flatMap((machine, i) => Array.from({ length: 6 - i }, () => ({ machine, profile: "gauntlet" }))));
  const wanted = states.map(lampOf);
  const rows = walk(defined(classed(nodes, "dimensions")[0])).filter((n) => n.tag === "button");
  expect(rows.map((r) => r.attrs["aria-label"]?.split(",")[0])).toEqual(states);
  expect(rows.map((r) => defined(classed(walk(r), "lamp")[0]).className)).toEqual(wanted.map((lamp) => `lamp ${lamp}`));
  expect(rows.map((r) => walk(defined(classed(walk(r), "stack")[0])).slice(1).map((n) => n.className))).toEqual(wanted.map((lamp) => [lamp]));
  // Each state's share of a bar takes the token of its lamp, and no other.
  const css = readFileSync("web/insights.css", "utf8") + readFileSync("web/style.css", "utf8");
  for (const [lamp, token] of [["caution", "amber"], ["failed", "red"], ["idle", "idle"]]) expect(css).toMatch(new RegExp(`\\.${lamp} \\{ background: var\\(--${token}\\)`));
});

test("a mix of ten profiles shows no color but the states, and the row that folds the rest names what it holds", () => {
  // Red is a failed machine, so no profile may have it.
  const items = Array.from({ length: 10 }, (_, i) => ({ id: `s${i}`, backend: "grok", repo: "acme/docs", branch: null, created: "2026-12-12T00:00:00Z", sortie_version: null, gauntlet_version: null, microagent_version: null, machine: "running", profile: `p${i}` }))
    .concat({ id: "s10", backend: "grok", repo: "acme/docs", branch: null, created: "2026-12-12T00:00:00Z", sortie_version: null, gauntlet_version: null, microagent_version: null, machine: "running", profile: "p0" });
  const roots = withRecordingDom(() => overview(items, {
    view: "", now: Date.parse("2026-12-12T01:00:00Z"), readAt: 0, interval: 2, nowMs: () => 0, monoMs: () => 0, timers: { ...REAL_BROWSER_TIMERS, setTimeout: () => 0 as unknown as ReturnType<typeof setTimeout> }, runs: {}, api: () => Promise.reject(new Error("no server")),
    duration: (s) => `${s}s`, since: (at) => at, setFilter() {}, changeView() {}, select() {}, shortName: (i) => i.id, hubOf: (i) => i.backend, tokRate: () => null, tok: String,
    fleet: null, linesChanged: () => "n/a",
    sorters: { state: () => 0, rate: () => 0, oldest: () => 0 },
  }) as unknown as FakeNode[]);
  const before = roots.flatMap(walk);
  expect(classed(before, "stack")).toHaveLength(6); // folded rows stay unbuilt until expanded
  const more = defined(before.find((n) => n.dataset["focusKey"] === "dash-more:Profiles"));
  expect(more.textContent).toBe("and 4 more with 4 machines");
  expect(more.attrs["aria-expanded"]).toBe("false");
  const listId = defined(more.attrs["aria-controls"]);
  expect(before.some((n) => n.attrs["id"] === listId || (n as { id?: string }).id === listId)).toBe(true);
  withRecordingDom(() => more.onclick?.());
  expect(more.textContent).toBe("Fold to 6 rows");
  expect(more.attrs["aria-expanded"]).toBe("true");
  expect(more.attrs["aria-controls"]).not.toBe(listId);
  const after = roots.flatMap(walk);
  const parts = classed(after, "stack").flatMap((n) => walk(n).slice(1)).map((n) => n.className);
  expect(parts.length).toBeGreaterThanOrEqual(10);
  expect(parts.filter((c) => c !== "running")).toEqual([]);
  withRecordingDom(() => more.onclick?.());
});

test("groups of one size take one line, and only uneven ones are drawn as bars", () => {
  const nodes = dashboard("", [["shell", "acme/a"], ["shell", "acme/b"], ["k0s", "acme/c"]].map(([profile, repo]) => ({ machine: "running", profile: defined(profile), repo: defined(repo) })));
  const titles = (name: string) => classed(nodes, name).flatMap((n) => walk(n).filter((k) => k.tag === "h4").map(words));
  expect(titles("dimensions")).toEqual(["Profiles"]);
  expect(titles("line")).toEqual(["Backends", "Repositories"]);
  expect(classed(nodes, "line").map((n) => words(defined(n.children.at(-1) as FakeNode)))).toEqual(["all 3 machines", "1 machine each"]);
});

test("a trait that part of the fleet has is not said of all of it", () => {
  const nodes = dashboard("", [["nightly"], ["nightly"], []].map((labels) => ({ machine: "running", profile: "shell", labels })));
  const labels = defined(classed(nodes, "line").find((n) => walk(n).some((k) => k.tag === "h4" && words(k) === "Labels")));
  expect(words(defined(labels.children.at(-1) as FakeNode))).toBe("2 machines");
});

test("a fleet of one reads in the singular", () => {
  const nodes = dashboard("", [{ machine: "running", profile: "shell" }]);
  expect(nodes.some((n) => words(n) === "Median age 3600s\u00a0· 1 start")).toBe(true);
  expect(nodes.map((n) => n.attrs["aria-label"] ?? "")).toContain("grok, 1 of 1, 100 percent, filter the fleet to grok");
  expect(classed(nodes, "line").map((n) => words(defined(n.children.at(-1) as FakeNode)))).toEqual(["1 machine", "1 machine", "1 machine"]);
});

test("what needs attention comes first, and a calm fleet says so in one line", () => {
  const first = (machines: string[]) => defined(dashboard("", machines.map((machine) => ({ machine, profile: "shell" })))[0]);
  expect(words(first(["running", "running", "stopped"]))).toBe("Nothing needs attention2 running, 1 stopped");
  const trouble = first(["running", "failed", "unknown"]);
  expect(trouble.tag).toBe("details");
  // The state is a word in the row, not only a color.
  expect(walk(trouble).filter((n) => n.tag === "button").map(words)).toEqual([expect.stringMatching(/^failed: .*failed/), expect.stringMatching(/^unknown: .*unknown/)]);
});

const rates = (n: number, over: Partial<Context> = {}) => dashboard("", Array.from({ length: n }, () => ({ machine: "running", profile: "gauntlet" })), { tokRate: (id) => 100 - Number(id.slice(1)), sorters: { state: () => 0, rate: (a, b) => Number(a.id.slice(1)) - Number(b.id.slice(1)), oldest: () => 0 }, ...over });
const totals: NonNullable<Context["fleet"]> = { machines: 2, tokPerS: 199, live: null, tokens: 0, thinking: 0, reviews: 3, inFlight: 1, ok: 3, failed: 0, timeouts: 0, skipped: 0, other: 0, truncated: false, byAgent: {}, trend: Array<number>(36).fill(199) } as unknown as NonNullable<Context["fleet"]>;

const slider = (nodes: FakeNode[]) => defined(nodes.find((n) => n.dataset["focusKey"] === "chart:rate"));
const facts = (nodes: FakeNode[]) => classed(nodes, "facts").flatMap((n) => n.children.map((row) => (row as FakeNode).children.map((c) => words(c as FakeNode)).join(": ")));
/** Ten minutes from `at` as the page writes them, read at 01:00 on 12 December: the day stands before a time of the day before. */
const span = (at: string) => {
  const from = Date.parse(at), to = from + 600_000;
  return `${when(from, Date.parse("2026-12-12T01:00:00Z"))} to ${when(to, from)}`;
};

test("the fleet's rate over six hours is one chart: a figure, a peak in words, and a playhead for the keyboard", () => {
  const trend = Array.from({ length: 36 }, (_, i) => i < 10 ? null : i === 20 ? 900 : 100 + i);
  const draw = () => {
    const chart = defined(classed(rates(3, { fleet: { ...totals, trend } }), "rate-chart")[0]), nodes = walk(chart), plot = slider(nodes);
    return { chart, nodes, plot, says: () => words(defined((defined(classed(nodes, "rate-head")[0]).children[1]) as FakeNode)), press: (key: string) => withRecordingDom(() => defined(plot.on["keydown"])({ key, preventDefault() {} })), fire: (type: string, e: unknown = {}) => withRecordingDom(() => defined(plot.on[type])(e)) };
  };
  const first = draw();
  // The fleet was read at 01:00, so the span with the peak is the sixteenth from the end.
  const peak = `Peak 900 tok/s, ${span("2026-12-11T22:20:00Z")}`;
  expect(words(first.chart)).toContain("Finished reviews, last 6 hours");
  expect(first.says()).toBe(peak);
  expect([first.plot.attrs["role"], first.plot.tabIndex, first.plot.attrs["aria-label"], first.plot.attrs["aria-valuemax"]]).toEqual(["slider", 0, "Rate in ten-minute steps, last 6 hours, peak 900 tok/s", "35"]);
  const newest = `135 tok/s, ${span("2026-12-12T00:50:00Z")}`;
  expect(first.plot.attrs["aria-valuetext"]).toBe(newest);
  first.fire("focus");
  expect(first.says()).toBe(newest);
  first.press("ArrowLeft");
  first.press("PageDown");
  expect(first.plot.attrs["aria-valuetext"]).toBe(`128 tok/s, ${span("2026-12-11T23:40:00Z")}`);
  // A span without a value says so and why. It never reads 0.
  first.press("Home");
  expect(first.says()).toBe(`n/a, none of these runs had started, ${span("2026-12-11T19:00:00Z")}`);
  first.press("ArrowRight");
  // The rebuild a poll makes keeps the playhead, also when the blur of the removed chart comes late.
  const second = draw();
  first.fire("blur");
  second.fire("focus");
  expect(second.plot.attrs["aria-valuenow"]).toBe("1");
  second.fire("blur");
  expect(second.says()).toBe(peak);
  // The pointer reads the span under it and leaves nothing behind.
  Object.assign(second.plot, { getBoundingClientRect: () => ({ left: 100, width: 360 }) });
  second.fire("pointermove", { clientX: 100 + 205 });
  expect(second.says()).toStartWith("900 tok/s, ");
  second.fire("pointerleave");
  expect(second.says()).toBe(peak);
  // A poll does not take the reading from under a pointer that rests. It goes with the next move elsewhere, also without a word from the browser that the pointer left.
  second.fire("pointermove", { clientX: 100 + 205 });
  const third = draw();
  expect(third.says()).toStartWith("900 tok/s, ");
  elsewhere();
  expect(third.says()).toBe(peak);
  expect(draw().says()).toBe(peak);
});

test("a young fleet fills its chart, and spans nobody can speak for are gaps with their reason", () => {
  const chart = (fleet: Partial<typeof totals>, hours: string) => {
    const nodes = rates(3, { fleet: { ...totals, ...fleet } });
    expect(words(defined(classed(nodes, "rate-chart")[0])), hours).toContain(`Finished reviews, last ${hours}`);
    const plot = slider(nodes);
    withRecordingDom(() => defined(plot.on["keydown"])({ key: "Home", preventDefault() {} }));
    const text = defined(plot.attrs["aria-valuetext"]);
    withRecordingDom(() => defined(plot.on["blur"])({}));
    return { max: plot.attrs["aria-valuemax"], text };
  };
  const known = (n: number) => Array.from({ length: 36 }, (_, i) => i < 36 - n ? null : 50);
  expect(chart({ trend: known(1) }, "hour")).toEqual({ max: "5", text: expect.stringContaining("n/a, none of these runs had started") });
  expect(chart({ trend: known(6) }, "hour")).toEqual({ max: "5", text: expect.stringContaining("50 tok/s") });
  expect(chart({ trend: known(7) }, "2 hours").max).toBe("11");
  expect(chart({ trend: known(17) }, "3 hours").max).toBe("17");
  expect(chart({ trend: known(19), trendSpans: 36 }, "6 hours")).toEqual({ max: "35", text: expect.stringContaining("n/a, a long journal is not read that far back") });
  const all = (trend: (number | null)[]) => words(defined(classed(rates(3, { fleet: { ...totals, trend } }), "rate-chart")[0]));
  expect(all(known(0))).toBe("Finished reviewsNo run has started");
  expect(all(known(3).map((v) => v && 0))).toContain("No tokens from a finished review yet");
});

test("the sum of the listed machines stands in where a filter leaves the fleet's own totals out", () => {
  const run = (v: number) => ({ tokPerS: v, inFlight: 2, truncated: false, trend: Array.from({ length: 36 }, (_, i) => i < 34 ? null : v) });
  const nodes = rates(3, { fleet: null, runs: { s0: run(10), s1: run(20), s2: { error: "no ssh" } } as unknown as Context["runs"] });
  expect(slider(nodes).attrs["aria-valuetext"]).toStartWith("30 tok/s");
  expect(facts(nodes)).toContain("In flight: 4");
});

test("what a chart of the fleet cannot say stands beside it: the range, the ends of many, or the one machine", () => {
  expect(facts(rates(3, { fleet: totals }))).toEqual(["Each machine: 98 to 100", "In flight: 1"]);
  const many = rates(12, { fleet: totals });
  expect(facts(many)).toEqual(["Fastest: s0100", "Median: 94.5", "Slowest: s1189", "In flight: 1"]);
  // Both ends lead to their machine.
  expect(many.filter((n) => n.tag === "button" && /^(fastest|slowest):/.test(n.dataset["focusKey"] ?? "")).map(words)).toEqual(["s0", "s11"]);
  expect(facts(rates(1, { fleet: totals }))).toEqual(["Machine: s0", "In flight: 1"]);
});

test("a missing rate is n/a, never zero, and idle machines keep a way to them", () => {
  const nodes = rates(2, { tokRate: (id) => id === "s0" ? 0 : null, fleet: { ...totals, machines: 1 }, runs: { s0: { tokPerS: 0, inFlight: 0 } } as unknown as Context["runs"] });
  expect(nodes.map(words)).toContain("1 of 2 machines, counting reviews that finished in the last 10 minutes");
  expect(classed(nodes, "idle-line").flatMap(walk).filter((n) => n.tag === "button").map(words)).toEqual(["s0"]);
  // Without any rate there is one line, not an empty chart.
  const none = rates(2, { tokRate: () => null });
  expect(classed(none, "rate-chart")).toEqual([]);
  expect(none.map(words)).toContain("Throughput n/aNo gauntlet rates yet from 2 machines");
  // Only running machines are asked, so one that has finished is not waited for.
  const mixed = dashboard("", ["running", "finished"].map((machine) => ({ machine, profile: "gauntlet" })), { tokRate: () => null });
  expect(mixed.map(words)).toContain("Throughput n/aNo gauntlet rates yet from 1 machine");
});

test("the totals keep their place while the first answer is on its way", () => {
  // The answer takes seconds with forty machines, and what stands under the totals must not move when it comes.
  for (const n of [1, 3, 12]) {
    const outline = (nodes: FakeNode[]) => [...["hero", "rate-chart", "rate-plot", "tally", "agents"].map((name) => classed(nodes, name).length), facts(nodes).length];
    const waiting = rates(n, { tokRate: () => null, fleet: undefined });
    expect(outline(waiting)).toEqual(outline(rates(n, { fleet: { ...totals, byAgent: { codex: { tokens: 1 } } } as unknown as typeof totals })));
    expect(waiting.map(words)).toContain(`Reading the reviews of ${n} ${n === 1 ? "machine" : "machines"}`);
  }
});

test("a machine's host reads as the map writes it, and whole where two begin alike", () => {
  const where = (...hosts: string[]) => {
    const nodes = dashboard("", hosts.map((host) => ({ machine: "running", profile: "shell", backend: "ssh", host })), { hubOf: (i) => `ssh ${i.host}` });
    return [classed(nodes, "where").map(words), classed(nodes, "where").map((n) => (n as { title?: string }).title ?? "")];
  };
  expect(where("build-01.example.net", "me@gpu-2.lab.example.net")).toEqual([["build-01", "me@gpu-2"], ["ssh build-01.example.net", "ssh me@gpu-2.lab.example.net"]]);
  expect(where("build-01.eu.example.net", "build-01.us.example.net")[0]).toEqual(["build-01.eu.example.net", "build-01.us.example.net"]);
  expect(calling("ssh 10.0.0.7", ["ssh 10.0.0.7"])).toEqual(["ssh", "10.0.0.7"]);
  expect(calling("grok", ["grok"])).toEqual(["", "grok"]);
});

test("a sparkline steps from span to span, leaves a gap for a missing one, and stays inside its box", () => {
  const paths = (values: (number | null)[], top?: number) => withRecordingDom(() => walk(sparkline(values, top) as unknown as FakeNode).filter((n) => n.tag === "path").map((n) => n.attrs["d"]));
  expect(paths([null, 5, 10, null, 0])).toEqual(["M1 100V50.00H2V100ZM2 100V0.00H3V100ZM4 100V100.00H5V100Z", "M1 50.00H2V0.00H3M4 100.00H5"]);
  expect(paths([20], 10)).toEqual(["M0 100V0.00H1V100Z", "M0 0.00H1"]);
  expect(paths([])).toEqual(["", ""]);
  const chart = withRecordingDom(() => sparkline([0, 0]) as unknown as FakeNode);
  expect([chart.attrs["viewBox"], chart.attrs["aria-hidden"]]).toEqual(["0 0 2 100", "true"]);
});

test("the full height of a chart is a round figure at or above its peak", () => {
  for (const [peak, top] of [[0, 10], [9, 10], [10.5, 12], [99, 100], [100, 100], [101, 120], [3310, 4000], [4100, 5000], [81_000, 100_000]] as const) expect(fullScale(peak), String(peak)).toBe(top);
  expect(fullScale(Number.MAX_VALUE)).toBeGreaterThanOrEqual(Number.MAX_VALUE);
  expect(fullScale(Number.NaN)).toBe(10);
});

test("an empty fleet shows the first steps, each with its control", () => {
  const steps = withRecordingDom(() => walk(firstSteps() as unknown as FakeNode));
  expect(steps.filter((n) => n.tag === "h3").map(words)).toEqual(["Check a checkout", "Launch a machine", "Watch it here"]);
  expect(steps.filter((n) => n.tag === "button").map((n) => n.dataset["focusKey"])).toEqual(["first:open-doctor", "first:open-launch"]);
  const html = readFileSync("web/index.html", "utf8");
  for (const id of ["open-doctor", "open-launch"]) expect(html).toContain(`id="${id}"`);
});

test("a figure splits into number and unit, and text without a number stays whole", () => {
  const parts = (text: string) => withRecordingDom(() => figure(text).map((p) => typeof p === "string" ? p : words(p as unknown as FakeNode)));
  expect(parts("49%")).toEqual(["49", "%"]);
  expect(parts("1.5 MiB/s")).toEqual(["1.5", " MiB/s"]);
  expect(parts("3.9k tok/s")).toEqual(["3.9k", " tok/s"]);
  expect(parts("-4.5 °C")).toEqual(["-4.5", " °C"]);
  for (const whole of ["n/a", "42", ""]) expect(parts(whole)).toEqual([whole]);
});

test("a range names both ends, and one reading when they read the same", () => {
  expect(spanOf("33%", "61%")).toBe("33% to 61%");
  expect(spanOf("2.2 MiB/s", "2.2 MiB/s")).toBe("all 2.2 MiB/s");
});

test("a state bar holds one part for each state present, worst first, and names them all", () => {
  const row = defined(breakdown(fleet, () => "all")[0]);
  const bar = withRecordingDom(() => walk(stateBar(row, 12) as unknown as FakeNode));
  const stack = defined(classed(bar, "stack")[0]);
  expect(walk(stack).slice(1).map((n) => [n.className, n.style["flexGrow"]])).toEqual([["failed", "2"], ["caution", "1"], ["running", "2"], ["idle", "1"]]);
  expect(stack.style["width"]).toBe("50%");
  expect(stack.attrs["aria-label"]).toBe("failed 2, finished or unknown 1, running 2, stopped 1");
});

test("time axis marks stand on even local times inside the range, never more than asked for", () => {
  const at = (iso: string) => Date.parse(iso);
  const start = at("2026-12-12T08:52:00Z");
  // Without a zone these are local times.
  expect(timeTicks(at("2026-12-12T08:52:00"), at("2026-12-12T12:10:00"), 5).map((t) => new Date(t.at).getHours() + new Date(t.at).getMinutes() / 60)).toEqual([9, 10, 11, 12]);
  for (const minutes of [1, 7, 59, 61, 600, 1441, 10_080, 400_000]) for (const most of [2, 4, 8]) {
    const end = start + minutes * 60_000, ticks = timeTicks(start, end, most);
    expect(ticks.length, `${minutes} ${most}`).toBeLessThanOrEqual(most);
    expect(ticks.every((t) => t.at >= start && t.at <= end), `${minutes} ${most}`).toBe(true);
    expect(new Set(ticks.map((t) => t.at)).size).toBe(ticks.length);
  }
  // A new day is named by its date.
  expect(timeTicks(at("2026-12-12T18:00:00Z"), at("2026-12-13T06:00:00Z"), 4).filter((t) => t.day).map((t) => t.label)).toEqual(["Dec 13"]);
  for (const [a, b] of [[start, start], [Number.NaN, start], [start, Infinity], [start, start - 1]] as const) expect(timeTicks(a, b, 4)).toEqual([]);
});

test("median takes the middle of sorted readings and has none without them", () => {
  expect([median([]), median([3]), median([1, 2]), median([1, 2, 9])]).toEqual([null, 3, 1.5, 2]);
});

test("every keyboard stop the dashboard rebuilds is an HTML element with a focus key", () => {
  // The page gives the focus back after a poll only to an HTML element, by its key. Without both it goes to the body every 15 s.
  for (const view of ["", "k0s", "blender", "gauntlet"]) {
    // A failed machine is listed under both "Needs attention" and "Sessions".
    const nodes = dashboard(view, ["running", "failed"].map((machine) => ({ machine, profile: view || "shell" })), view === "gauntlet" ? { tokRate: (id) => id === "s0" ? 7 : null } : {});
    const stops = nodes.filter((n) => n.tabIndex === 0 || ["button", "select", "summary"].includes(n.tag));
    expect(stops.length).toBeGreaterThan(5);
    expect(stops.filter((n) => !n.dataset["focusKey"] || n.tag === "svg").map((n) => `${n.tag} ${n.attrs["aria-label"] ?? words(n)}`), view).toEqual([]);
    const keys = stops.map((n) => n.dataset["focusKey"]);
    expect(new Set(keys).size, view).toBe(keys.length);
  }
});

test("the session chart's keyboard cursor survives the rebuild a poll makes, and leaving it clears it", () => {
  const draw = () => {
    // Up to nine machines have a named line each; the cursor reads the chart of a larger fleet.
    const nodes = dashboard("", Array.from({ length: 10 }, () => ({ machine: "running", profile: "shell" })));
    const chart = defined(nodes.find((n) => n.dataset["focusKey"] === "chart:starts"));
    const line = defined(walk(chart).find((n) => n.tag === "line" && "visibility" in n.attrs));
    const plot = Object.assign(defined(walk(chart).find((n) => n.tag === "svg")), { getBoundingClientRect: () => ({ left: 0, width: 600 }) });
    return { point: (clientX: number) => defined(plot.on["pointermove"])({ clientX }), fire: (type: string, key = "") => defined(chart.on[type])({ key, preventDefault() {} }), at: () => line.attrs["visibility"] === "visible" ? line.attrs["x1"] : null };
  };
  const first = draw();
  first.fire("focus");
  expect(first.at()).toBeNull();
  first.fire("keydown", "End");
  first.fire("keydown", "ArrowLeft");
  expect(first.at()).toBe(String(600 * 39 / 40));
  // A browser that blurs a removed element does so after the new chart exists.
  const second = draw();
  first.fire("blur");
  second.fire("focus");
  expect(second.at()).toBe(String(600 * 39 / 40));
  second.fire("keydown", "ArrowRight");
  expect(second.at()).toBe("600");
  second.fire("blur");
  const third = draw();
  third.fire("focus");
  expect(third.at()).toBeNull();
  // The pointer's place survives too, and gives way to the keyboard's when it leaves.
  third.point(150);
  const fourth = draw();
  expect(fourth.at()).toBe("150");
  fourth.fire("focus");
  fourth.fire("keydown", "End");
  elsewhere();
  expect(fourth.at()).toBe("600");
  fourth.fire("blur");
});

test("Home on the session chart counts the oldest machine", () => {
  // 26.656 s and the 64.608 s to the older one add up to a little more than its 91.264 s.
  const created = [91_264, ...Array<number>(9).fill(26_656)].map((ms) => new Date(Date.parse("2026-12-12T01:00:00Z") - ms).toISOString());
  const nodes = dashboard("", created.map((at) => ({ machine: "running", profile: "shell", created: at })));
  const chart = defined(nodes.find((n) => n.dataset["focusKey"] === "chart:starts"));
  defined(chart.on["keydown"])({ key: "Home", preventDefault() {} });
  expect(nodes.map((n) => n.textContent).filter((t) => t?.includes("already started"))).toEqual([expect.stringContaining("1 of 10 already started")]);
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
    expect(at()).toEqual([["readings", 90, 40]]);
    show("bench");
    expect(at()).toEqual([["readings", 0, 0]]);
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

test("released() wakes immediately after pointerup without waiting 100 ms", async () => {
  const { installDom, settle } = await import("./fixtures/fake-dom.ts");
  const { fakeTimers } = await import("./fixtures/fake-timers.ts");
  const { released } = await import("../web/timers.ts");
  const dom = installDom();
  try {
    const timers = fakeTimers();
    const button = dom.document.createElement("button");
    dom.document.body.append(button);
    dom.document.pressed = button;
    let done = false;
    void released(timers).then(() => { done = true; });
    await settle();
    expect(done).toBe(false);
    dom.document.pressed = null;
    dom.document.fire("pointerup");
    timers.advance(0);
    await settle();
    expect(done).toBe(true);
  } finally {
    dom.restore();
  }
});

test("backoffMs caps exponential delays and pollTimer respects isLive and disarm", async () => {
  const { fakeTimers } = await import("./fixtures/fake-timers.ts");
  const { backoffMs, pollTimer } = await import("../web/timers.ts");
  expect([
    backoffMs(5000, 0, 60_000),
    backoffMs(5000, 1, 60_000),
    backoffMs(5000, 2, 60_000),
    backoffMs(5000, 4, 60_000),
    backoffMs(5000, 5, 60_000),
    backoffMs(5000, 2000, 60_000),
  ]).toEqual([5000, 5000, 10_000, 40_000, 60_000, 60_000]);
  const timers = fakeTimers();
  let live = true;
  let ran = 0;
  const pt = pollTimer(timers, () => live, () => { ran++; });
  pt.arm(100);
  pt.arm(200);
  timers.advance(100);
  expect(ran).toBe(0);
  timers.advance(100);
  expect(ran).toBe(1);
  pt.arm(100);
  live = false;
  timers.advance(100);
  expect(ran).toBe(1);
  pt.arm(100);
  live = true;
  pt.disarm();
  timers.advance(100);
  expect(ran).toBe(1);
});
