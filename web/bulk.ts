import { defined } from "../defined.ts";
export async function runBulk<T>(targets: readonly T[], parallel: number, signal: AbortSignal, run: (target: T) => Promise<void>): Promise<{ failed: T[]; skipped: number }> {
  // `Array.from({length: 0.5})` starts no worker and skips every target, a fraction is cut off, and
  // Infinity starts them all at once. `bounded()` in `src/concurrency.ts` refuses the same.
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
