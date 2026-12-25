/**
 * Seeded fuzzing for `bounded()` (`src/concurrency.ts`), which runs launch
 * copies, Nomad allocation reads and profile listings a few at a time. At most
 * `parallel` workers run at once, results come in index order, the first
 * failure is thrown after the running ones have ended, and a count or a limit
 * that is no such number is refused before any work. Set FUZZ_SEED / FUZZ_ITERS
 * to replay or extend. A failure prints seed and iteration.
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

test("fuzz: bounded keeps its cap and the order, and throws the first failure", async () => {
  const rand = rng(SEED);
  for (let i = 0; i < ITERS; i++) {
    const where = `iter ${i} seed ${SEED}`;
    const count = pick(rand, COUNTS);
    const parallel = pick(rand, PARALLELS);
    // One random index fails, and the items end in random order.
    const failAt = rand() < 0.4 && validCount(count) && count > 0 ? Math.floor(rand() * count) : -1;
    const failDelay = 1 + Math.floor(rand() * 5);
    let inFlight = 0;
    let maxInFlight = 0;
    const started: number[] = [];
    let startedAtFailure = -1;
    const run = async (idx: number): Promise<number> => {
      started.push(idx);
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        // Later items can end first.
        await new Promise((r) => setTimeout(r, Math.floor(rand() * 4)));
        if (idx === failAt) {
          await new Promise((r) => setTimeout(r, failDelay));
          startedAtFailure = started.length;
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
      expect(started.length, `${where} nothing starts after the failure`).toBe(startedAtFailure);
      expect(inFlight, `${where} waits for what was running`).toBe(0);
    } else {
      expect(error, `${where} no failure`).toBeUndefined();
      expect(result, `${where} index order`).toEqual(Array.from({ length: count }, (_, idx) => idx * 10));
      expect(started.length, `${where} all ran`).toBe(count);
      expect(maxInFlight, `${where} pool fills`).toBe(Math.min(parallel, count) || 0);
    }
  }
});
