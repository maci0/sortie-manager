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
const ISO_INSTANT = /^(\d{4})-(\d{2})-(\d{2})[Tt ](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?([Zz]|[+-]\d{2}:?\d{2})$/;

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
  const trimmed = s.trim();
  const m = ISO_INSTANT.exec(trimmed);
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const h = Number(m[4]);
  const mi = Number(m[5]);
  const sec = Number(m[6]);
  const frac = m[7];
  // Computed from the fields, never by Date.parse: the regex admits forms (a space separator,
  // `+0100`, lowercase `t` or `z`, more than 3 fraction digits) that ECMAScript leaves to the
  // engine. Bun's accepts them and another may return NaN, so one journal would get different
  // ages on the server and in the browser.
  const zone: string | undefined = m[8];
  const offMs = zone === undefined || zone === "Z" || zone === "z" ? 0 : offsetMs(zone);
  if (offMs === null) return null;
  // No rollover: Feb 30 and hour 24 are no instants.
  if (mo < 1 || mo > 12 || h > 23 || mi > 59 || sec > 59) return null;
  if (d < 1 || d > (mo === 2 && isLeapYear(y) ? 29 : defined(MONTH_DAYS[mo - 1]))) return null;
  // Digits past milliseconds are cut, as Date does.
  const fracMs = frac ? Number(frac.slice(0, 3).padEnd(3, "0")) : 0;
  const wallMs = daysFromCivil(y, mo, d) * 86_400_000 + h * 3_600_000 + mi * 60_000 + sec * 1000 + fracMs;
  return Number.isFinite(wallMs) ? wallMs - offMs : null;
}

function offsetMs(zone: string): number | null {
  // ISO_INSTANT has checked the shape: `[+-]HH:MM` or `[+-]HHMM`.
  const sign = zone[0];
  const hh = zone.slice(1, 3);
  const mm = zone.slice(-2);
  const hours = Number(hh);
  const mins = Number(mm);
  if (hours > 23 || mins > 59) return null;
  return (sign === "-" ? -1 : 1) * (hours * 3_600_000 + mins * 60_000);
}
