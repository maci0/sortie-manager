import { defined } from "./defined.ts";

/**
 * Strict parsing of instants from sortie and gauntlet journals. A root leaf
 * like `defined.ts`, so that the server and the browser (`web/time.ts`) share
 * one parser and `web/` never imports `src/`.
 *
 * It requires a zone and a date that exists, else returns `null`. `Date.parse`
 * takes a stamp without a zone as local time, which shifts journal ages between
 * zones and makes the hour a clock change repeats ambiguous, and it rolls
 * invalid dates forward (2026-02-29 to 2026-03-01).
 */
const MONTH_DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
const isLeapYear = (y: number): boolean => y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0);

/** Largest epoch ms a `Date` can hold, in either direction: past it `toISOString()` throws RangeError. */
export const DATE_MAX_MS = 8640000000000000;

/** Days from 1970-01-01 for a civil date (Howard Hinnant's days_from_civil), exact for years 0000 to 9999. */
function daysFromCivil(y0: number, mo: number, d: number): number {
  const y = mo <= 2 ? y0 - 1 : y0;
  const era = Math.floor(y / 400);
  const yoe = y - era * 400;
  const mp = (mo + 9) % 12;
  const doy = Math.floor((153 * mp + 2) / 5) + d - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return era * 146097 + doe - 719468;
}

/** Epoch milliseconds for a zone-bearing ISO stamp, or `null` when it names no valid instant. */
export function parseInstantMs(s: unknown): number | null {
  if (typeof s !== "string") return null;
  let str = s;
  const len0 = str.length;
  if (len0 === 0) return null;
  // A trimmed ISO instant starts with a digit and ends with Z, z, or a digit; trim only when a boundary differs.
  const c0 = str.charCodeAt(0);
  const cEnd = str.charCodeAt(len0 - 1);
  if (c0 < 48 || c0 > 57 || (cEnd !== 90 && cEnd !== 122 && (cEnd < 48 || cEnd > 57))) {
    str = str.trim();
  }
  const len = str.length;
  // Minimum valid form: YYYY-MM-DDTHH:MM:SSZ (20 chars).
  if (len < 20) return null;
  // Validate separators first: `-` (45), `-` (45), `T`/`t`/` ` (84/116/32), `:` (58), `:` (58).
  const sep = str.charCodeAt(10);
  if (
    str.charCodeAt(4) !== 45 ||
    str.charCodeAt(7) !== 45 ||
    (sep !== 84 && sep !== 116 && sep !== 32) ||
    str.charCodeAt(13) !== 58 ||
    str.charCodeAt(16) !== 58
  ) {
    return null;
  }
  const y0 = str.charCodeAt(0) - 48;
  const y1 = str.charCodeAt(1) - 48;
  const y2 = str.charCodeAt(2) - 48;
  const y3 = str.charCodeAt(3) - 48;
  const mo0 = str.charCodeAt(5) - 48;
  const mo1 = str.charCodeAt(6) - 48;
  const d0 = str.charCodeAt(8) - 48;
  const d1 = str.charCodeAt(9) - 48;
  const h0 = str.charCodeAt(11) - 48;
  const h1 = str.charCodeAt(12) - 48;
  const mi0 = str.charCodeAt(14) - 48;
  const mi1 = str.charCodeAt(15) - 48;
  const s0 = str.charCodeAt(17) - 48;
  const s1 = str.charCodeAt(18) - 48;
  if (
    y0 < 0 || y0 > 9 || y1 < 0 || y1 > 9 || y2 < 0 || y2 > 9 || y3 < 0 || y3 > 9 ||
    mo0 < 0 || mo0 > 9 || mo1 < 0 || mo1 > 9 ||
    d0 < 0 || d0 > 9 || d1 < 0 || d1 > 9 ||
    h0 < 0 || h0 > 9 || h1 < 0 || h1 > 9 ||
    mi0 < 0 || mi0 > 9 || mi1 < 0 || mi1 > 9 ||
    s0 < 0 || s0 > 9 || s1 < 0 || s1 > 9
  ) {
    return null;
  }
  const y = y0 * 1000 + y1 * 100 + y2 * 10 + y3;
  const mo = mo0 * 10 + mo1;
  const d = d0 * 10 + d1;
  const h = h0 * 10 + h1;
  const mi = mi0 * 10 + mi1;
  const sec = s0 * 10 + s1;
  // Computed from the fields, never by Date.parse: forms like a space separator,
  // `+0100`, lowercase `t` or `z`, and >3 fraction digits are left to the engine.
  let pos = 19;
  let fracMs = 0;
  if (str.charCodeAt(pos) === 46) {
    pos++;
    const fracStart = pos;
    let places = 0;
    while (pos < len) {
      const digit = str.charCodeAt(pos) - 48;
      if (digit < 0 || digit > 9) break;
      // Digits past milliseconds are cut, as Date does.
      if (places === 0) fracMs = digit * 100;
      else if (places === 1) fracMs += digit * 10;
      else if (places === 2) fracMs += digit;
      places++;
      pos++;
    }
    if (pos === fracStart) return null;
  }
  if (pos >= len) return null;
  let offMs = 0;
  const z = str.charCodeAt(pos);
  if (z === 90 || z === 122) {
    if (pos + 1 !== len) return null;
  } else if (z === 43 || z === 45) {
    const rem = len - pos;
    if (rem !== 5 && rem !== 6) return null;
    const oh0 = str.charCodeAt(pos + 1) - 48;
    const oh1 = str.charCodeAt(pos + 2) - 48;
    if (oh0 < 0 || oh0 > 9 || oh1 < 0 || oh1 > 9) return null;
    let mIdx = pos + 3;
    if (rem === 6) {
      if (str.charCodeAt(mIdx) !== 58) return null;
      mIdx++;
    }
    const om0 = str.charCodeAt(mIdx) - 48;
    const om1 = str.charCodeAt(mIdx + 1) - 48;
    if (om0 < 0 || om0 > 9 || om1 < 0 || om1 > 9) return null;
    const hours = oh0 * 10 + oh1;
    const mins = om0 * 10 + om1;
    if (hours > 23 || mins > 59) return null;
    offMs = (z === 45 ? -1 : 1) * (hours * 3_600_000 + mins * 60_000);
  } else {
    return null;
  }
  // No rollover: Feb 30 and hour 24 are no instants.
  if (mo < 1 || mo > 12 || h > 23 || mi > 59 || sec > 59) return null;
  if (d < 1 || d > (mo === 2 && isLeapYear(y) ? 29 : defined(MONTH_DAYS[mo - 1]))) return null;
  const wallMs = daysFromCivil(y, mo, d) * 86_400_000 + h * 3_600_000 + mi * 60_000 + sec * 1000 + fracMs;
  return Number.isFinite(wallMs) ? wallMs - offMs : null;
}
