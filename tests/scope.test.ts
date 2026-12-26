import { defined } from "../defined.ts";
import { expect, test } from "bun:test";
import { mix } from "../web/viz/flow.ts";
import { runs, spanOf, trace, type Plot } from "../web/viz/trace.ts";
import { autoscale, COLORS, HISTORY, WIN2K_SCOPE, type Chart, type Series } from "../web/viz/model.ts";

const plot: Plot = { x: 10, y: 20, w: 290, h: 100 };
const chart = (max: number, ...series: (number | null)[][]): Chart => ({ key: "cpu", max, series: series.map((values, i): Series => ({ label: `s${i}`, color: i ? COLORS.trace2 : COLORS.trace, values })) });
const span = (p: number[], from: 0 | 1): [number, number] => { const v = p.filter((_, i) => i % 2 === from); return [Math.min(...v), Math.max(...v)]; };

test("time runs evenly, the newest sample at the right edge and a full span from the left one", () => {
  const xs = defined(runs(Array(30).fill(1), 1, plot)[0]).map((p) => p.x);
  expect([xs[0], xs.at(-1)]).toEqual([10, 300]);
  for (const [i, x] of xs.entries()) expect(x).toBeCloseTo(10 + i * 10, 9);
  // Fewer samples than the span stand at the right, as far apart as they will be when it is full.
  const few = defined(runs([1, 1, 1], 1, plot)[0]).map((p) => p.x);
  expect(few).toEqual([280, 290, 300].map((x) => expect.closeTo(x, 9)));
});

test("the span grows in steps, so the first minute fills a chart and the plot does not shrink with every sample", () => {
  expect([0, 1, 30, 31, 60, 61, HISTORY, HISTORY + 1].map(spanOf)).toEqual([30, 30, 30, 60, 60, HISTORY, HISTORY, HISTORY + 1]);
  expect(runs([], 1, plot)).toEqual([]);
  expect(runs([5], 10, { ...plot, w: 0 })).toEqual([[{ x: 10, y: 70 }]]);
});

test("zero lies on the bottom line and the maximum on the top one, and what is past either is held there", () => {
  const ys = defined(runs([0, 50, 100, 400, -5], 100, plot)[0]).map((p) => p.y);
  expect(ys).toEqual([120, 70, 20, 20, 120]);
  // The share is taken first: `h * v` is Infinity past about 1e307.
  expect(defined(runs([1e308, 5e307], 1e308, plot)[0]).map((p) => p.y)).toEqual([20, 70]);
  for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) expect(runs([1, 2], bad, plot)).toEqual([]);
});

test("a gap stays a gap: no trace, no ground and no zero where a sample is missing", () => {
  const values = [1, 2, null, 3, null, Number.NaN, 4, 5];
  expect(runs(values, 10, plot).map((r) => r.length)).toEqual([2, 1, 2]);
  const { lines, fills, marks } = trace(chart(10, values), plot, 2);
  expect(lines.map((l) => l.points.length)).toEqual([2, 2]);
  const grounds = fills.filter((f) => f.c === mix(COLORS.trace, 0.16));
  expect(grounds.map((g) => span(g.p, 0))).toEqual(lines.map((l) => [defined(l.points[0]).x, defined(l.points.at(-1)).x]));
  for (const g of grounds) expect(span(g.p, 1)[1]).toBe(120); // down to the bottom line
  // The sample alone between two gaps is a square, which a line of one point would not show.
  expect(marks.map((m) => { const [x0, x1] = span(m.p, 0); const [y0, y1] = span(m.p, 1); return [m.c, x1 - x0, y1 - y0]; })).toEqual([
    [COLORS.trace, expect.closeTo(5, 9), expect.closeTo(5, 9)],
    [COLORS.night, expect.closeTo(11, 9), expect.closeTo(11, 9)], [COLORS.trace, expect.closeTo(8, 9), expect.closeTo(8, 9)],
  ]);
});

test("the newest reading has a square of its own, over every trace; a missing one has none", () => {
  const squares = (...series: (number | null)[][]) => trace(chart(10, ...series), plot, 2).marks.filter((m) => m.c !== COLORS.night).map((m) => [m.c, (span(m.p, 0)[0] + span(m.p, 0)[1]) / 2, (span(m.p, 1)[0] + span(m.p, 1)[1]) / 2]);
  expect(squares([1, 5], [1, 10])).toEqual([[COLORS.trace2, 300, 20], [COLORS.trace, 300, 70]]); // the large readout's trace last, so on top
  expect(squares([1, 5, null])).toEqual([]);
  expect(squares([null, null])).toEqual([]);
});

test("the grid divides the scale in quarters and time in round steps", () => {
  const lines = (n: number, stepS: number) => {
    const { fills } = trace(chart(100, Array(n).fill(null)), plot, stepS);
    const flat = fills.filter((f) => span(f.p, 0)[1] - span(f.p, 0)[0] === plot.w);
    const upright = fills.filter((f) => span(f.p, 0)[1] - span(f.p, 0)[0] === 1);
    return { flat: flat.map((f) => [f.c, span(f.p, 1)[0]]), at: upright.map((f) => (plot.w - (span(f.p, 0)[0] - plot.x)) / plot.w * (spanOf(n) - 1) * stepS) };
  };
  expect(lines(30, 2).flat).toEqual([[COLORS.gridline, 20], [COLORS.gridline, 45], [COLORS.gridline, 70], [COLORS.gridline, 95], [COLORS.ruleFaint, 120]]);
  // Minutes at the default interval, and never more than five lines whatever it is.
  for (const [n, stepS, every, count] of [[30, 2, 15, 3], [60, 2, 30, 3], [150, 2, 60, 4], [150, 5, 300, 2], [150, 60, 1800, 4], [150, 3600, 107280, 4]] as const) {
    const { at } = lines(n, stepS);
    expect(at, `${n} every ${stepS}s`).toHaveLength(count);
    for (const [i, s] of at.entries()) expect(Math.abs(s - every * (i + 1)), `${n} every ${stepS}s`).toBeLessThanOrEqual((spanOf(n) - 1) * stepS / plot.w); // whole pixels
  }
});

test("autoscale rounds up to a power of two, so half of a scale is a round figure as well", () => {
  const one = (...values: (number | null)[]): Series[] => [{ label: "a", color: "", values }];
  for (const [peak, max] of [[1, 1], [3, 4], [40, 64], [64, 64], [65, 128], [1024 ** 2 + 1, 2 * 1024 ** 2]] as const) expect(autoscale(one(peak), 1)).toBe(max);
  expect(autoscale([], 100)).toBe(128);
  expect(autoscale(one(null, null), 64)).toBe(64); // at least the floor, and nulls are not readings
  expect(autoscale([...one(10, null, 40), ...one(5)], 20)).toBe(64);
  expect(autoscale(one(Infinity, 10), 5)).toBe(16);
  // No finite peak and no floor: exactly 1, since NaN or 0 would turn the chart over.
  expect(autoscale(one(NaN), 0)).toBe(1);
  expect(autoscale(one(NaN, null), Number.NaN)).toBe(1);
  expect(autoscale(one(Number.MAX_VALUE), 1)).toBe(Number.MAX_VALUE); // no power of two above it
  expect(autoscale(one(Number.MIN_VALUE), 0)).toBe(Number.MIN_VALUE);
});

test("Win2K Task Manager scope draws a sunken black CRT well, square green grid, and phosphor traces", () => {
  const { fills, lines, marks } = trace(chart(100, [10, 40, 75], [5, 20, 30]), plot, 2, true);
  expect(fills.some((f) => f.c === WIN2K_SCOPE.screen)).toBe(true);
  expect(fills.some((f) => f.c === WIN2K_SCOPE.shadow)).toBe(true);
  expect(fills.some((f) => f.c === WIN2K_SCOPE.hilight)).toBe(true);
  expect(fills.some((f) => f.c === WIN2K_SCOPE.wash)).toBe(true);
  expect(fills.filter((f) => f.c === WIN2K_SCOPE.grid).length).toBeGreaterThan(10);
  expect(lines.map((l) => l.c)).toEqual([WIN2K_SCOPE.trace2, WIN2K_SCOPE.trace]);
  expect(marks.map((m) => m.c)).toEqual([WIN2K_SCOPE.screen, WIN2K_SCOPE.trace2, WIN2K_SCOPE.screen, WIN2K_SCOPE.trace]);
});
