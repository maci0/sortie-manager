/**
 * Binary byte sizes (`B`, `KiB`, …) shared by the entry (`bytes` in `app.ts`,
 * negative-capable: a signed delta may format) and the resources panel
 * (`formatRate` in `resources.ts`, `/s` suffix, negative reads missing).
 * One promotion rule owns both: a value that rounds to 1024 in its unit is
 * promoted to `1.0` of the next unit, never printed as `1024 <unit>`.
 */

const BYTE_UNITS = ["B", "KiB", "MiB", "GiB", "TiB", "PiB"] as const;

/**
 * Format `value` bytes with `suffix` appended after the unit. `startUnit`
 * indexes `BYTE_UNITS` (0 = B); callers passing KiB counters use 1 so a huge
 * count never forms through a multiplication. Missing/non-finite reads `n/a`.
 * A negative value keeps its sign (deltas); callers that treat negative as
 * missing guard before calling.
 */
export function formatBytes(value: number | null, suffix = "", startUnit = 0): string {
  if (value === null || !Number.isFinite(value)) return "n/a";
  const units: readonly string[] = BYTE_UNITS;
  let v = value;
  let index = startUnit;
  while (Math.abs(v) >= 1024 && index < units.length - 1) {
    v /= 1024;
    index++;
  }
  // 1023.9 B would round to "1024 B"; promote so the displayed unit matches the number.
  if (index === 0 && Math.abs(v) >= 999.5) return `${(v / 1024).toFixed(1)} KiB${suffix}`;
  const shown = v.toFixed(Math.abs(v) < 10 && index > 0 ? 1 : 0);
  // Rounding at the top unit (1048575 B = "1024 KiB") or here (last unit) still names the next unit's number.
  if (index < units.length - 1 && Math.abs(Number(shown)) >= 1024) return `${(v / 1024).toFixed(1)} ${units[index + 1]}${suffix}`;
  return `${shown} ${units[index]}${suffix}`;
}
