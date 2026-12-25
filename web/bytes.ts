/**
 * Byte sizes (`B`, `KiB`, …) and compact counts (`1.5k`, `2.5M`, …). A number that rounds to the
 * top of its unit (1024 of bytes, 1000 of counts) reads `1.0` of the next one, except in the last
 * unit (EiB, T).
 */

// EiB has no next unit: from 1024 EiB (2^70 bytes) on the number is printed in full.
const BYTE_UNITS = ["B", "KiB", "MiB", "GiB", "TiB", "PiB", "EiB"] as const;

/**
 * `value` in the unit that fits, with `suffix` after it. `startUnit` is the index in `BYTE_UNITS`
 * of the unit `value` comes in (0 = B): KiB counters pass 1, since a huge one times 1024
 * overflows. Missing or non-finite reads `n/a`. A negative value keeps its sign, for deltas; a
 * caller for whom negative means missing checks before the call.
 */
export function formatBytes(value: number | null, suffix = "", startUnit = 0): string {
  if (value === null || !Number.isFinite(value)) return "n/a";
  // Never "-0 B"; the `replace` below does the same for a small negative that rounds to it.
  let v = value === 0 ? 0 : value;
  // A `startUnit` that is no index would print `undefined` as the unit.
  let index = Number.isInteger(startUnit) ? Math.min(BYTE_UNITS.length - 1, Math.max(0, startUnit)) : 0;
  while (Math.abs(v) >= 1024 && index < BYTE_UNITS.length - 1) {
    v /= 1024;
    index++;
  }
  // Four digits of bytes do not appear: 1000 B reads "1.0 KiB".
  if (index === 0 && Math.abs(v) >= 999.5) return `${(v / 1024).toFixed(1)} KiB${suffix}`;
  const shown = (v === 0 ? 0 : v).toFixed(Math.abs(v) < 10 && index > 0 ? 1 : 0).replace(/^-0(\.0)?$/, "0$1");
  // 1048575 B rounds to "1024 KiB", so it reads "1.0 MiB".
  if (index < BYTE_UNITS.length - 1 && Math.abs(Number(shown)) >= 1024) return `${(v / 1024).toFixed(1)} ${BYTE_UNITS[index + 1]}${suffix}`;
  return `${shown} ${BYTE_UNITS[index]}${suffix}`;
}

/** `v` KiB; from the KiB unit, as `v * 1024` overflows near 1e308. Zero reads "0 B". */
export const formatKiB = (v: number | null): string => (v === 0 ? formatBytes(0) : formatBytes(v, "", 1));
export const formatPct = (v: number | null): string => (v === null || !Number.isFinite(v) ? "n/a" : `${v.toFixed(0)}%`);

/** A decimal count (`999`, `1.5k`, `2.5M`, `1.0B`, `1.0T`), for tokens. Non-finite reads `n/a`. */
export function formatCount(n: number): string {
  if (!Number.isFinite(n)) return "n/a";
  const a = Math.abs(n);
  if (a >= 1e9) {
    const shown = (n / 1e9).toFixed(1);
    return Math.abs(Number(shown)) >= 1000 ? `${(n / 1e12).toFixed(1)}T` : `${shown}B`;
  }
  if (a >= 1e6) {
    const shown = (n / 1e6).toFixed(1);
    // 999950000 rounds to "1000.0M", so it reads "1.0B".
    return Math.abs(Number(shown)) >= 1000 ? `${(n / 1e9).toFixed(1)}B` : `${shown}M`;
  }
  if (a >= 1e3) {
    const shown = (n / 1e3).toFixed(a >= 1e5 ? 0 : 1);
    // 999999 rounds to "1000k", so it reads "1.0M".
    return Math.abs(Number(shown)) >= 1000 ? `${(n / 1e6).toFixed(1)}M` : `${shown}k`;
  }
  // Never "-0".
  const shown = n.toFixed(0).replace(/^-0$/, "0");
  return Math.abs(Number(shown)) >= 1000 ? `${(n / 1e3).toFixed(1)}k` : shown;
}
