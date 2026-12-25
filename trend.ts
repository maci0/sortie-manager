/**
 * A run's token rate over time, as `GET /api/gauntlet` answers it: tokens of the reviews that ended in each
 * of the last `TREND_SPANS` spans of `TREND_SPAN_S`, per second of wall clock, oldest first. Null is a span
 * nobody can speak for: before the run started, or older than a cut journal still covers. Root leaf, like
 * `pct.ts`: the server sums the fleet, the page sums the machines its filters leave.
 */
export const TREND_SPANS = 36;
/** Length of one span, and the window of `tokPerS`: the newest value is that rate. */
export const TREND_SPAN_S = 600;

/** The rate of `runs` together. `trendSpans` counts the newest spans a run has been running in: without a value there, its
 *  journal is cut and may hide reviews, so the sum is unknown too. Before them it had not started and adds nothing. */
export function sumTrends(runs: readonly { trend?: readonly (number | null)[]; trendSpans?: number }[]): (number | null)[] {
  return Array.from({ length: TREND_SPANS }, (_, i) => {
    let sum: number | null = null;
    for (const run of runs) {
      const v = run.trend?.[i];
      if (typeof v === "number" && Number.isFinite(v)) sum = Math.min((sum ?? 0) + Math.max(0, v), Number.MAX_SAFE_INTEGER);
      else if (i >= TREND_SPANS - (run.trendSpans ?? 0)) return null;
    }
    return sum;
  });
}
