import { expect, test } from "bun:test";
import { link } from "../web/viz/flow.ts";
import { autoscale, HISTORY, warpX } from "../web/viz/model.ts";

test("warpX pins the newest sample to the right and the oldest to the left", () => {
  expect(warpX(HISTORY - 1, HISTORY)).toBe(1);
  expect(warpX(0, HISTORY)).toBe(0);
});

test("warpX is monotonic from old to new", () => {
  let prev = -1;
  for (let j = 0; j < HISTORY; j++) {
    const x = warpX(j, HISTORY);
    expect(x).toBeGreaterThan(prev);
    expect(x).toBeLessThanOrEqual(1);
    prev = x;
  }
});

test("warpX spreads recent samples and packs old ones", () => {
  const recent = warpX(HISTORY - 1, HISTORY) - warpX(HISTORY - 2, HISTORY);
  const old = warpX(1, HISTORY) - warpX(0, HISTORY);
  // A bare `recent > old` passes for a near-linear warp (e.g. log1p(1.01*age)):
  // pin the exact spacing the log warp produces at both ends.
  expect(recent).toBeGreaterThan(old);
  expect(recent).toBeCloseTo(0.020288095518158134, 12);
  expect(old).toBe(0.002964806352464766);
});

test("warpX handles a single or empty history", () => {
  expect(warpX(0, 1)).toBe(1);
  expect(warpX(0, 0)).toBe(1);
});

test("autoscale floors at min, ignores nulls, and takes the peak across series", () => {
  expect(autoscale([], 100)).toBe(100);
  expect(autoscale([{ label: "a", color: "", values: [null, null] }], 50)).toBe(50);
  expect(autoscale([{ label: "a", color: "", values: [10, null, 40] }, { label: "b", color: "", values: [5] }], 20)).toBe(40);
  expect(autoscale([{ label: "a", color: "", values: [5] }], 100)).toBe(100);
});

// The hoisted viz hot loops (207b1f0: locals in `link`, frame-constant denominator in `warpX`)
// claim bit-exact output - regrouping the sampled expressions changes the last bit. Pin exact
// values against independent recomputation of the pre-hoist expressions, not endpoints/monotonicity.
test("link stays bit-exact against the unhoisted expression", () => {
  const ref = (a: { x: number; y: number }, b: { x: number; y: number }, steps: number) => {
    const n = Number.isFinite(steps) ? Math.max(1, Math.floor(steps)) : 1;
    const mx = a.x / 2 + b.x / 2;
    const pts: { x: number; y: number }[] = [];
    for (let i = 0; i <= n; i++) {
      const t = i / n;
      const u = 1 - t;
      pts.push({
        x: u * u * u * a.x + 3 * u * u * t * mx + 3 * u * t * t * mx + t * t * t * b.x,
        y: u * u * u * a.y + 3 * u * u * t * a.y + 3 * u * t * t * b.y + t * t * t * b.y,
      });
    }
    return pts;
  };
  const cases: [{ x: number; y: number }, { x: number; y: number }, number][] = [
    [{ x: 0, y: 0 }, { x: 10, y: 10 }, 4],
    [{ x: -3.7, y: 123.45 }, { x: 987.6, y: -42.1 }, 7],
    [{ x: 1e9, y: 1e-9 }, { x: -1e9, y: 2 }, 32],
    [{ x: 0.1, y: 0.2 }, { x: 0.3, y: 0.4 }, 3],
  ];
  for (const [a, b, steps] of cases) expect(link(a, b, steps)).toEqual(ref(a, b, steps));
  expect(link({ x: 0, y: 0 }, { x: 10, y: 10 }, 4)).toEqual([
    { x: 0, y: 0 },
    { x: 2.96875, y: 1.5625 },
    { x: 5, y: 5 },
    { x: 7.03125, y: 8.4375 },
    { x: 10, y: 10 },
  ]);
});

test("warpX stays bit-exact against recomputing its denominator per call", () => {
  const ref = (j: number, n: number): number => {
    if (!Number.isFinite(n) || n <= 1) return 1;
    const age = Math.min(1, Math.max(0, (n - 1 - j) / (n - 1)));
    if (!Number.isFinite(age)) return 1;
    return 1 - Math.log1p(6 * age) / Math.log1p(6);
  };
  for (let j = 0; j < HISTORY; j++) expect(warpX(j, HISTORY)).toBe(ref(j, HISTORY));
  expect(warpX(1, HISTORY)).toBe(0.002964806352464766);
  expect(warpX(74, HISTORY)).toBe(0.28500537764015654);
});

test("autoscale and link survive non-finite samples and steps", async () => {
  const { autoscale } = await import("../web/viz/model.ts");
  expect(autoscale([{ label: "x", color: "#fff", values: [Infinity, 10] }], 5)).toBe(10);
  // No finite peak and min 0: autoscale's documented floor is exactly 1 (peak > 0 ? peak : 1),
  // not merely "some positive number" — returning NaN or 0 would invert the chart via chartScale.
  expect(autoscale([{ label: "x", color: "#fff", values: [NaN] }], 0)).toBe(1);
  expect(autoscale([{ label: "x", color: "#fff", values: [NaN, null] }], Number.NaN)).toBe(1);
  const pts = link({ x: 0, y: 0 }, { x: 10, y: 10 }, 0);
  expect(pts).toHaveLength(2);
  expect(pts.every((p) => Number.isFinite(p.x) && Number.isFinite(p.y))).toBe(true);
  // The `(ax + bx) / 2` midpoint overflowed to Infinity for same-sign huge
  // endpoints, and `0 * Infinity` poisoned even the endpoints with NaN.
  const huge = link({ x: 1e308, y: 0 }, { x: 1e308, y: 0 }, 2);
  expect(huge[0]).toEqual({ x: 1e308, y: 0 });
  expect(huge[2]).toEqual({ x: 1e308, y: 0 });
  expect(huge.every((p) => Number.isFinite(p.x) && Number.isFinite(p.y))).toBe(true);
});

test("warpRow is bit-exact against warpX per sample", async () => {
  const { warpRow } = await import("../web/viz/model.ts");
  for (const n of [0, 1, 2, 3, 30, HISTORY]) {
    const row = warpRow(n);
    expect(row).toHaveLength(n);
    for (let j = 0; j < n; j++) expect(row[j]).toBe(warpX(j, n));
  }
});

test("warpRow returns an empty row for a length naming no samples instead of throwing", async () => {
  const { warpRow } = await import("../web/viz/model.ts");
  // warpX already answers 1 for these n (no history); the row form must not throw
  // RangeError from `new Array(n)` before its own guard can run.
  for (const n of [-1, -100, 2.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    expect(warpRow(n)).toEqual([]);
  }
});

test("warpRow memoises by length: same row per repeated length, frozen against caller mutation", async () => {
  const { warpRow } = await import("../web/viz/model.ts");
  // The scope draws every series through warpRow on each telemetry tick; series lengths
  // repeat (30-sample pad, then up to HISTORY), so a repeat length must return the same
  // frozen row rather than recomputing its log1p per sample. A caller's write must not
  // poison later draws sharing the row.
  const a = warpRow(30);
  expect(warpRow(30)).toBe(a);
  expect(warpRow(2)).not.toBe(a);
  expect(Object.isFrozen(a)).toBe(true);
  expect(() => {
    (a as number[])[0] = 99;
  }).toThrow(TypeError);
  expect(warpRow(30)[0]).toBe(warpX(0, 30));
  // A length past HISTORY is not memoised (series never exceed it): fresh rows each call.
  expect(warpRow(HISTORY + 5)).not.toBe(warpRow(HISTORY + 5));
  expect(warpRow(HISTORY + 5)[HISTORY + 4]).toBe(warpX(HISTORY + 4, HISTORY + 5));
});
