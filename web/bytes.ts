/**
 * Binary byte sizes (`B`, `KiB`, …) shared by the entry (`formatBytes` in `app.ts`,
 * negative-capable: a signed delta may format) and the resources panel
 * (`formatRate` in `resources.ts`, `/s` suffix, negative reads missing).
 * One promotion rule owns both: a value that rounds to 1024 in its unit is
 * promoted to `1.0` of the next unit, never printed as `1024 <unit>`
 * (the last unit EiB excepted: no next unit exists there).
 */

// Ceiling: the last unit (EiB) has no promotion target, so a value rounding to
// 1024 EiB (~2^70 bytes, past any real counter) prints in full; add ZiB/YiB to extend.
const BYTE_UNITS = ["B", "KiB", "MiB", "GiB", "TiB", "PiB", "EiB"] as const;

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
  let index = startUnit;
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
