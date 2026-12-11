import { expect, test } from "bun:test";
import { bounded } from "../src/copies.ts";

test("bounded runs every copy in order and never more than the limit at once", async () => {
  let running = 0;
  let peak = 0;
  const out = await bounded(10, 3, async (i) => {
    peak = Math.max(peak, ++running);
    await Bun.sleep(1);
    running--;
    return i * 2;
  });
  expect(out).toEqual([0, 2, 4, 6, 8, 10, 12, 14, 16, 18]);
  expect(peak).toBe(3);
});

test("bounded with fewer copies than the limit starts only those", async () => {
  let calls = 0;
  expect(await bounded(1, 4, async () => ++calls)).toEqual([1]);
});
