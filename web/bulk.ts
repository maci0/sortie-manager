import { defined } from "../defined.ts";
export async function runBulk<T>(targets: readonly T[], parallel: number, signal: AbortSignal, run: (target: T) => Promise<void>): Promise<{ failed: T[]; skipped: number }> {
  // A parallelism that is not a positive integer could never settle as asked:
  // `Array.from({length: 0.5})` starts no worker (every target silently
  // skipped), a fraction truncates, and Infinity starts every target at once.
  // Refuse it like the server-side sibling `bounded()` (`src/concurrency.ts`).
  if (!Number.isSafeInteger(parallel) || parallel < 1) throw new Error(`parallel must be a positive integer, got ${parallel}`);
  let next = 0;
  const failed = new Set<number>();
  const worker = async () => {
    while (!signal.aborted && next < targets.length) {
      const index = next++;
      try { await run(defined(targets[index])); }
      catch { failed.add(index); } // `run` reports its own cause
    }
  };
  await Promise.all(Array.from({ length: Math.min(parallel, targets.length) }, worker));
  return { failed: targets.filter((_, index) => failed.has(index)), skipped: targets.length - next };
}
