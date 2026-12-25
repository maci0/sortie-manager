/**
 * Runs `run` for 0..count-1 with at most `parallel` at a time and returns the results in index
 * order. After the first failure it starts nothing new, waits for what is running, then throws
 * that failure.
 */
export async function bounded<T>(count: number, parallel: number, run: (i: number) => Promise<T>): Promise<T[]> {
  // `parallel: 0` would start no worker and return an empty list, `Infinity` would start `count`
  // of them, and with a count past 2^53 `next++` never gets there.
  if (!Number.isSafeInteger(count) || count < 0) throw new Error(`count must be a non-negative integer, got ${count}`);
  if (!Number.isSafeInteger(parallel) || parallel < 1) throw new Error(`parallel must be a positive integer, got ${parallel}`);
  const out: T[] = [];
  let next = 0;
  let failure: unknown;
  let failed = false;
  await Promise.all(
    Array.from({ length: Math.min(parallel, count) }, async () => {
      for (;;) {
        if (failed) return;
        const i = next++;
        if (i >= count) return;
        try {
          out[i] = await run(i);
        } catch (e) {
          if (!failed) {
            failed = true;
            failure = e;
          }
          return;
        }
      }
    }),
  );
  if (failed) throw failure;
  return out;
}
