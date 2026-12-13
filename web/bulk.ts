import { defined } from "../defined.ts";
export async function runBulk<T>(targets: readonly T[], parallel: number, signal: AbortSignal, run: (target: T) => Promise<void>): Promise<{ failed: T[]; failedDetail: string[]; skipped: number }> {
  // A parallelism that is not a positive integer could never settle as asked:
  // `Array.from({length: 0.5})` starts no worker (every target silently
  // skipped), a fraction truncates, and Infinity starts every target at once.
  // Refuse it like the server-side sibling `bounded()` (`src/concurrency.ts`).
  if (!Number.isSafeInteger(parallel) || parallel < 1) throw new Error(`parallel must be a positive integer, got ${parallel}`);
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
        // An empty message would read as the success "" in the mapped detail;
        // name it "failed" instead (the return-site `?? "failed"` never fires on "").
        failedDetail[index] = (e instanceof Error ? e.message : String(e)) || "failed";
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(parallel, targets.length) }, worker));
  return { failed: targets.filter((_, index) => failed.has(index)), failedDetail: targets.map((_, index) => failed.has(index) ? (failedDetail[index] ?? "failed") : ""), skipped: targets.length - next };
}
