/** Alert and red-bar threshold for filesystem usage. */
export const DISK_FULL_PCT = 90;
/** Alert and amber-bar threshold for 10 s memory pressure (regardless of used RAM). */
export const MEMORY_PRESSURE_PCT = 10;

/** Clamped 0–100 percentage (`null` on missing, non-finite, or non-positive `whole`). Root leaf. */
export function pctOf(part: number | null | undefined, whole: number | null | undefined): number | null {
  if (part === null || part === undefined || whole === null || whole === undefined || !(whole > 0) || !Number.isFinite(part) || !Number.isFinite(whole)) return null;
  // Divide first to avoid `100 * part` overflow near 1e308; ratio overflow saturates to 100/0.
  const v = (part / whole) * 100;
  return Number.isFinite(v) ? Math.min(100, Math.max(0, v)) : v > 0 ? 100 : 0;
}
