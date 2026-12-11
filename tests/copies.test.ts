import { expect, test } from "bun:test";
import { bounded } from "../src/copies.ts";

test("bounded runs every copy in order and never more than the limit at once", async () => {
  // The driver holds each copy open and releases it by hand, so the interleaving
  // is stepped rather than left to real timers.
  const release: (() => void)[] = [];
  let running = 0;
  let peak = 0;
  const started: number[] = [];
  const done = bounded(10, 3, async (i) => {
    started.push(i);
    peak = Math.max(peak, ++running);
    await new Promise<void>((go) => release.push(go));
    running--;
    return i * 2;
  });
  // Let workers fill the three slots, then release one at a time.
  const tick = () => new Promise<void>((r) => setTimeout(r, 0));
  await tick();
  expect(started).toEqual([0, 1, 2]);
  for (let n = 0; n < 10; n++) {
    release[n]?.();
    await tick();
  }
  expect(await done).toEqual([0, 2, 4, 6, 8, 10, 12, 14, 16, 18]);
  expect(started).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  expect(peak).toBe(3);
});

test("bounded with fewer copies than the limit starts only those", async () => {
  let calls = 0;
  expect(await bounded(1, 4, async () => ++calls)).toEqual([1]);
});
