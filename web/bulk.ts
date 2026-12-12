import { defined } from "../defined.ts";
export async function runBulk<T>(targets: readonly T[], parallel: number, signal: AbortSignal, run: (target: T) => Promise<void>): Promise<{ failed: T[]; failedDetail: string[]; skipped: number }> {
  let next = 0;
  const failed = new Set<number>();
  const failedDetail: string[] = [];
  const worker = async () => {
    while (!signal.aborted && next < targets.length) {
      const index = next++;
      try { await run(defined(targets[index])); }
      catch (e) {
        failed.add(index);
        // Keep the cause with the failure: a bare list of failed targets left
        // every caller unable to say whether the run died on the network, a
        // refusal, or a bug — the retry line named machines, never causes.
        failedDetail[index] = e instanceof Error ? e.message : String(e);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(parallel, targets.length) }, worker));
  return { failed: targets.filter((_, index) => failed.has(index)), failedDetail: targets.map((_, index) => failed.has(index) ? (failedDetail[index] ?? "failed") : ""), skipped: targets.length - next };
}
