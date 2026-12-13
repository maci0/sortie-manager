/**
 * Byte sizes (`B`, `KiB`, …) and compact counts (`1.5k`, `2.5M`, …) shared by
 * the entry (`formatBytes`/`tok` in `app.ts`) and the resources panel
 * (`formatRate` in `resources.ts`, `/s` suffix, negative reads missing).
 * One promotion rule owns both: a value that rounds to the top of its unit
 * (1024 bytes, 1000 count) is promoted to `1.0` of the next unit, never
 * printed at the top number (the last unit excepted: EiB/T).
 */

// Ceiling: the last byte unit (EiB) has no promotion target, so a value rounding to
// 1024 EiB (~2^70 bytes, past any real counter) prints in full; add ZiB/YiB to extend.
const BYTE_UNITS = ["B", "KiB", "MiB", "GiB", "TiB", "PiB", "EiB"] as const;

/**
 * One running-mean step (`count` already includes this reading) for every web
 * average: divide before subtracting, so two finite 1e308 readings average to
 * 1e308 instead of summing to Infinity, and opposite-signed extremes average
 * to 0 instead of poisoning through an infinite difference. The plain form
 * still overflows when `mean` itself sits near the double limit (`MAX +
 * MAX/2`, or a rounding tip past it against an opposite extreme), so an
 * infinite step falls back to subtracting first (`mean` shrinks toward zero
 * before the reading's share is added), which stays finite for every pair of
 * finite extremes.
 */
export function meanStep(mean: number, count: number, value: number): number {
  const next = mean + value / count - mean / count;
  return Number.isFinite(next) ? next : mean - mean / count + value / count;
}

/**
 * Format `value` bytes with `suffix` appended after the unit. `startUnit`
 * indexes `BYTE_UNITS` (0 = B); callers passing KiB counters use 1 so a huge
 * count never forms through a multiplication. Missing/non-finite reads `n/a`.
 * A negative value keeps its sign (deltas); callers that treat negative as
 * missing guard before calling.
 */
export function formatBytes(value: number | null, suffix = "", startUnit = 0): string {
  if (value === null || !Number.isFinite(value)) return "n/a";
  // Fold -0 (and a tiny negative that rounds to it below): "-0 B" names a negative zero bytes that never existed.
  let v = value === 0 ? 0 : value;
  // An out-of-range startUnit (past EiB, negative, fractional) names no unit:
  // clamp to the valid unit range so the label never reads `undefined`.
  let index = Number.isInteger(startUnit) ? Math.min(BYTE_UNITS.length - 1, Math.max(0, startUnit)) : 0;
  while (Math.abs(v) >= 1024 && index < BYTE_UNITS.length - 1) {
    v /= 1024;
    index++;
  }
  // 1023.9 B would round to "1024 B"; promote so the displayed unit matches the number.
  if (index === 0 && Math.abs(v) >= 999.5) return `${(v / 1024).toFixed(1)} KiB${suffix}`;
  const shown = (v === 0 ? 0 : v).toFixed(Math.abs(v) < 10 && index > 0 ? 1 : 0).replace(/^-0(\.0)?$/, "0$1");
  // Rounding at the top unit (1048575 B = "1024 KiB") still names the next unit's number.
  if (index < BYTE_UNITS.length - 1 && Math.abs(Number(shown)) >= 1024) return `${(v / 1024).toFixed(1)} ${BYTE_UNITS[index + 1]}${suffix}`;
  // At the last unit there is no next unit to promote to: a value that rounds to
  // 1024 there is printed in full EiB (1023.9 EiB reads "1024 EiB", never a
  // one-decimal "1024.0 EiB" that overshoots the same boundary from above).
  return `${shown} ${BYTE_UNITS[index]}${suffix}`;
}

/**
 * Decimal compact count (`999`, `1.5k`, `2.5M`, `1.0B`, `1.0T`) for token
 * totals/rates: the same promotion rule in base 1000. Fleet totals pass 1e9
 * (each agent line is capped at the safe-integer ceiling), so without the
 * B/T rungs `999999999` read "1000.0M". T is the ceiling unit: past it the
 * full figure prints. Non-finite reads `n/a`.
 */
export function formatCount(n: number): string {
  if (!Number.isFinite(n)) return "n/a";
  const a = Math.abs(n);
  if (a >= 1e9) {
    const shown = (n / 1e9).toFixed(1);
    return Math.abs(Number(shown)) >= 1000 ? `${(n / 1e12).toFixed(1)}T` : `${shown}B`;
  }
  if (a >= 1e6) {
    const shown = (n / 1e6).toFixed(1);
    // 999950000 rounds to "1000.0M"; show it in the next unit instead.
    return Math.abs(Number(shown)) >= 1000 ? `${(n / 1e9).toFixed(1)}B` : `${shown}M`;
  }
  if (a >= 1e3) {
    const shown = (n / 1e3).toFixed(a >= 1e5 ? 0 : 1);
    // 999999 rounds to "1000k"; show it in the next unit instead.
    return Math.abs(Number(shown)) >= 1000 ? `${(n / 1e6).toFixed(1)}M` : `${shown}k`;
  }
  // Same -0 fold as formatBytes: "-0" names a negative zero no counter holds.
  const shown = n.toFixed(0).replace(/^-0$/, "0");
  return Math.abs(Number(shown)) >= 1000 ? `${(n / 1e3).toFixed(1)}k` : shown;
}
