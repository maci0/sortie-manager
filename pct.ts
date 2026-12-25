/** A filesystem this full is trouble: the alerts name it, and every bar that shows it turns red. */
export const DISK_FULL_PCT = 90;
/** So is a machine whose tasks wait for memory in this share of the last 10 seconds, however much memory is in use. */
export const MEMORY_PRESSURE_PCT = 10;

/**
 * `part` as a percent of `whole`, clamped to 0 to 100, for the server's telemetry and the
 * page's charts and bars. `null` when either is missing or non-finite or the whole is not
 * positive: missing telemetry is `null`, never a measured zero. A root leaf like `defined.ts`.
 */
export function pctOf(part: number | null | undefined, whole: number | null | undefined): number | null {
  if (part === null || part === undefined || whole === null || whole === undefined || !(whole > 0) || !Number.isFinite(part) || !Number.isFinite(whole)) return null;
  // Ratio first: `100 * part` overflows for counters near 1e308 and would read as missing
  // instead of full.
  const v = (part / whole) * 100;
  // The ratio can overflow too (`part` near 1e308 over a whole of 1): that is over-full, so
  // 100.
  return Number.isFinite(v) ? Math.min(100, Math.max(0, v)) : v > 0 ? 100 : 0;
}
