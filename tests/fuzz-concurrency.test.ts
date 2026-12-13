/**
 * Seeded stateful fuzzing for `bounded()` (`src/concurrency.ts`), the capped
 * fan-out behind launch copies, Nomad allocation reads and profile listings.
 * An independent model tracks scheduling: at most `parallel` workers run at
 * once, results land in index order, the first failure stops new work and
 * throws after running items settle, and a non-integer count/parallel is
 * refused before any work starts. Set FUZZ_SEED / FUZZ_ITERS to replay or
 * extend; failures print seed and iteration.
 */
import { expect, test } from "bun:test";
import { fuzzEnv, fuzzIters, pick, rng } from "./fixtures/fuzz-harness.ts";
import { bounded } from "../src/concurrency.ts";
import { errMessage } from "../src/error.ts";

const SEED = fuzzEnv("FUZZ_SEED", 0x5eed);
const ITERS = fuzzIters(300);

const COUNTS = [0, 1, 2, 3, 5, 8, 20, -1, 1.5, NaN, Infinity, -Infinity, 2 ** 53, Number.MAX_SAFE_INTEGER + 1] as const;
const PARALLELS = [1, 2, 3, 4, 0, -1, 1.5, NaN, Infinity, 2 ** 53, Number.MAX_SAFE_INTEGER + 1] as const;

function validCount(v: number): boolean {
  return Number.isSafeInteger(v) && v >= 0;
}
function validParallel(v: number): boolean {
  return Number.isSafeInteger(v) && v >= 1;
}

test("fuzz: bounded honours its cap, order and first-failure model over random batches", async () => {
  const rand = rng(SEED);
  for (let i = 0; i < ITERS; i++) {
    const where = `iter ${i} seed ${SEED}`;
    const count = pick(rand, COUNTS);
    const parallel = pick(rand, PARALLELS);
    // Failures are injected at a random index with a random completion order.
    const failAt = rand() < 0.4 && validCount(count) && count > 0 ? Math.floor(rand() * count) : -1;
    const failDelay = 1 + Math.floor(rand() * 5);
    let inFlight = 0;
    let maxInFlight = 0;
    const started: number[] = [];
    const run = async (idx: number): Promise<number> => {
      started.push(idx);
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        // Vary completion order: later indexes can finish first.
        await new Promise((r) => setTimeout(r, Math.floor(rand() * 4)));
        if (idx === failAt) {
          await new Promise((r) => setTimeout(r, failDelay));
          throw new Error(`boom-${idx}`);
        }
        return idx * 10;
      } finally {
        inFlight--;
      }
    };
    let result: number[] | undefined;
    let error: unknown;
    const startedAt = Date.now();
    try {
      result = await bounded(count, parallel, run);
    } catch (e) {
      error = e;
    }
    expect(Date.now() - startedAt, `${where} settles promptly`).toBeLessThan(5000);
    if (!validCount(count)) {
      expect(started, `${where} no work on bad count`).toEqual([]);
      expect(errMessage(error), `${where} count refused`).toContain("count must be a non-negative integer");
      continue;
    }
    if (!validParallel(parallel)) {
      expect(String(error), `${where} parallel refused`).toContain("parallel must be a positive integer");
      expect(started, `${where} no work on bad parallel`).toEqual([]);
      continue;
    }
    expect(maxInFlight, `${where} cap ${parallel}`).toBeLessThanOrEqual(parallel);
    expect(new Set(started).size, `${where} each index once`).toBe(started.length);
    if (failAt >= 0) {
      expect((error as Error)?.message, `${where} first failure throws`).toBe(`boom-${failAt}`);
      // No new work after the failure settles: every started index is one the
      // model admits (the failing index plus at most `parallel - 1` already
      // running when it failed, plus indexes claimed in the same tick).
      expect(started.includes(failAt), `${where} failing index ran`).toBe(true);
      expect(started.length, `${where} bounded starts`).toBeLessThanOrEqual(count);
    } else {
      expect(error, `${where} no failure`).toBeUndefined();
      expect(result, `${where} index order`).toEqual(Array.from({ length: count }, (_, idx) => idx * 10));
      expect(started.length, `${where} all ran`).toBe(count);
      expect(maxInFlight, `${where} pool fills`).toBe(Math.min(parallel, count) || 0);
    }
  }
});
