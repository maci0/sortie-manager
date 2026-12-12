/**
 * Runs `run` for 0..count-1, at most `parallel` at once; results keep index order.
 * On the first failure no new item starts and running items settle before that
 * failure throws, so no item is still launching after the caller has been told
 * the batch failed. The concurrency primitive both launch copies and probe
 * fan-out share; a leaf module (no process spawning) so pure-batch callers
 * need not import `spawn.ts`.
 */
export async function bounded<T>(count: number, parallel: number, run: (i: number) => Promise<T>): Promise<T[]> {
  // A count or parallelism that is not a positive integer could never settle or would run unbounded:
  // `parallel: 0` starts no worker and the batch hangs forever, `parallel: Infinity` starts `count`
  // workers, and a fractional count truncates differently in the worker loop and the result length.
  if (!Number.isInteger(count) || count < 0) throw new Error(`count must be a non-negative integer, got ${count}`);
  if (!Number.isInteger(parallel) || parallel < 1) throw new Error(`parallel must be a positive integer, got ${parallel}`);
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
