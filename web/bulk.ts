import { defined } from "../defined.ts";
export async function runBulk<T>(targets: readonly T[], parallel: number, signal: AbortSignal, run: (target: T) => Promise<void>): Promise<{ failed: T[]; skipped: number }> {
  let next = 0;
  const failed = new Set<number>();
  const worker = async () => {
    while (!signal.aborted && next < targets.length) {
      const index = next++;
      try { await run(defined(targets[index])); }
      catch { failed.add(index); }
    }
  };
  await Promise.all(Array.from({ length: Math.min(parallel, targets.length) }, worker));
  return { failed: targets.filter((_, index) => failed.has(index)), skipped: targets.length - next };
}
