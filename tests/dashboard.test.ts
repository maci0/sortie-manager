import { defined } from "../defined.ts";
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { countTicks, sessionAges } from "../web/insights.ts";
import { compareReading, noReading, profileFocus, renderTotals } from "../web/profile-views.ts";
import { meanStep } from "../web/mean.ts";
import { breakdown, head, compareCreated } from "../web/dashboard.ts";
import { natural } from "../web/dom.ts";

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
