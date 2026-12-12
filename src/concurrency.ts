/**
 * Run `run` for 0..count-1 with at most `parallel` active. Return results in index order. On
 * first failure stop scheduling, await all running items, then throw that failure. Launch
 * copies and probe fan-out share this leaf so pure batches need no process spawning or
 * `spawn.ts` import.
 */
export async function bounded<T>(count: number, parallel: number, run: (i: number) => Promise<T>): Promise<T[]> {
  // A count or parallelism that is not a positive integer could never settle or would run unbounded:
  // `parallel: 0` starts no worker and the batch hangs forever, `parallel: Infinity` starts `count`
  // workers, and a fractional count truncates differently in the worker loop and the result length.
  // An unsafe integer (`2**53`) passes `isInteger` but its `next++`/`i >= count` loop never
  // settles within any bound and `Array.from({ length: Math.min(parallel, count) })` can throw
  // a raw `RangeError`: refuse it like the sibling aggregates (`Provisioning`, `DedupLedger`)
  // that already require a safe integer.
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
