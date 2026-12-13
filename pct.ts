/**
 * One percent rule for the server's telemetry and the page's charts/bars: `part` as a percent
 * of `whole`, clamped to 0–100, or `null` when either operand is missing or non-finite or the
 * whole is not positive (missing telemetry is `null`, never a measured zero). Root leaf, like
 * `defined.ts`/`codepoint.ts`, so `src/` and `web/` share it without either importing the other.
 */
export function pctOf(part: number | null | undefined, whole: number | null | undefined): number | null {
  if (part === null || part === undefined || whole === null || whole === undefined || !(whole > 0) || !Number.isFinite(part) || !Number.isFinite(whole)) return null;
  // Ratio first: `100 * part` overflows to Infinity for counters near 1e308, which would read as missing instead of full.
  const v = (part / whole) * 100;
  // The ratio itself can still overflow (`part` near 1e308 over a whole of 1): that is
  // over-full, not missing — saturate to the clamp, like the mem share in `src/stats.ts`.
  return Number.isFinite(v) ? Math.min(100, Math.max(0, v)) : v > 0 ? 100 : 0;
}
