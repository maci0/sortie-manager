import { expect, test } from "bun:test";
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
  expect(recent).toBeGreaterThan(old);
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

test("autoscale and link survive non-finite samples and steps", async () => {
  const { autoscale, link } = await import("../web/viz/model.ts");
  expect(autoscale([{ label: "x", color: "#fff", values: [Infinity, 10] }], 5)).toBe(10);
  expect(autoscale([{ label: "x", color: "#fff", values: [NaN] }], 0)).toBeGreaterThan(0);
  const pts = link({ x: 0, y: 0 }, { x: 10, y: 10 }, 0);
  expect(pts).toHaveLength(2);
  expect(pts.every((p) => Number.isFinite(p.x) && Number.isFinite(p.y))).toBe(true);
});
