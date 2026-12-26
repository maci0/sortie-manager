/**
 * Per-run token rate across the last `TREND_SPANS` spans of `TREND_SPAN_S` s (oldest first;
 * `null` before run start or past journal truncation). Root leaf shared by server and UI.
 */
export const TREND_SPANS = 36;
/** Span duration in seconds (matches `tokPerS` window; newest span equals that rate). */
export const TREND_SPAN_S = 600;

/** Sums `runs` per span. Returns `null` if a run lacks data within its active `trendSpans` (truncated journal). */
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
