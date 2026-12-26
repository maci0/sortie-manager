/** Times on the page. The strict parser is in `instant.ts`, shared with the server, as `web/` never imports `src/`. */
import { DATE_MAX_MS } from "../instant.ts";
export { parseInstantMs } from "../instant.ts";

/** The browser's wall clock and its monotonic one. A test gives `ServerClock` its own pair. */
export const browserClocks = { wall: (): number => Date.now(), mono: (): number => performance.now() } as const;

/** Safe `Date` for epoch `ms`, or `null` if non-finite or outside ±`DATE_MAX_MS`. */
export function dateOf(ms: number): Date | null {
  return Number.isFinite(ms) && Math.abs(ms) <= DATE_MAX_MS ? new Date(ms) : null;
}

/** Formats instant `ms` relative to `now` (time today, date+time other day, year other year; appends zone only across DST offset change). */
export function when(ms: number, now: number, seconds = false): string {
  const [at, today] = [dateOf(ms), dateOf(now)];
  if (!at || !today) return "n/a";
  const year = at.getFullYear() !== today.getFullYear();
  const day = at.toDateString() !== today.toDateString();
  return at.toLocaleString([], {
    ...(day ? { month: "short", day: "numeric" } : {}), ...(year ? { year: "numeric" } : {}),
    hour: "numeric", minute: "2-digit", ...(seconds ? { second: "2-digit" } : {}),
    ...(at.getTimezoneOffset() === today.getTimezoneOffset() ? {} : { timeZoneName: "short" }),
  });
}

/** `when` in few words: the time of day if it is today's, else the day. */
export function whenShort(ms: number, now: number): string {
  const [at, today] = [dateOf(ms), dateOf(now)];
  if (!at || !today || at.toDateString() === today.toDateString()) return when(ms, now);
  return at.toLocaleDateString([], { month: "short", day: "numeric", ...(at.getFullYear() === today.getFullYear() ? {} : { year: "numeric" }) });
}

const HTTP_MONTHS = { Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5, Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11 } as const;
// RFC 9110 UTC HTTP-date formats (IMF-fixdate, RFC 850, asctime); avoids `Date.parse` local-zone ambiguity.
const IMF_FIXDATE = /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), (\d{2}) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (\d{4}) (\d{2}):(\d{2}):(\d{2}) GMT$/;
const RFC850_DATE = /^(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), (\d{2})-(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)-(\d{2}) (\d{2}):(\d{2}):(\d{2}) GMT$/;
const ASCTIME_DATE = /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) ([ \d]\d) (\d{2}):(\d{2}):(\d{2}) (\d{4})$/;

/** Strict UTC HTTP-date parser (no date rollover; RFC 850 2-digit years <70 -> 2000s, >=70 -> 1900s). */
export function parseHttpDateMs(header: string | null): number | null {
  if (header === null) return null;
  const s = header.trim();
  let day: number, mon: number, year: number, hh: number, mm: number, ss: number;
  const fix = IMF_FIXDATE.exec(s);
  if (fix) {
    day = Number(fix[1]); mon = HTTP_MONTHS[fix[2] as keyof typeof HTTP_MONTHS]; year = Number(fix[3]);
    hh = Number(fix[4]); mm = Number(fix[5]); ss = Number(fix[6]);
  } else {
    const rfc = RFC850_DATE.exec(s);
    if (rfc) {
      day = Number(rfc[1]); mon = HTTP_MONTHS[rfc[2] as keyof typeof HTTP_MONTHS];
      const yy = Number(rfc[3]); year = yy < 70 ? 2000 + yy : 1900 + yy;
      hh = Number(rfc[4]); mm = Number(rfc[5]); ss = Number(rfc[6]);
    } else {
      const asc = ASCTIME_DATE.exec(s);
      if (!asc) return null;
      mon = HTTP_MONTHS[asc[1] as keyof typeof HTTP_MONTHS]; day = Number(asc[2]);
      hh = Number(asc[3]); mm = Number(asc[4]); ss = Number(asc[5]); year = Number(asc[6]);
    }
  }
  if (hh > 23 || mm > 59 || ss > 59) return null;
  const ms = Date.UTC(year, mon, day, hh, mm, ss);
  // `Date.UTC` turns Feb 30 into Mar 2: the fields read back must be those of the header. It also reads
  // the years 0 to 99 as 1900 to 1999, which this refuses.
  const back = new Date(ms);
  return back.getUTCFullYear() === year && back.getUTCMonth() === mon && back.getUTCDate() === day ? ms : null;
}

/** Monotonic server-aligned clock (last valid `Date` header + monotonic delta; falls back to wall clock before first header or on invalid result). */
export class ServerClock {
  private anchorEpochMs: number | null = null;
  private anchorMonoMs = 0;

  /** Re-anchor on one reply's `Date` header (`httpDateMs` epoch ms, or null) read at monotonic `monoMs`. */
  observe(httpDateMs: number | null, monoMs: number): void {
    if (httpDateMs === null || !Number.isFinite(httpDateMs) || !Number.isFinite(monoMs)) return;
    this.anchorEpochMs = httpDateMs;
    this.anchorMonoMs = monoMs;
  }

  /** Current server-aligned epoch ms (falls back to `wallMs` before first valid header or out-of-range result). */
  now(wallMs: number, monoMs: number): number {
    if (this.anchorEpochMs === null || !Number.isFinite(monoMs)) return wallMs;
    const elapsed = monoMs - this.anchorMonoMs;
    if (!Number.isFinite(elapsed) || elapsed < 0) return wallMs;
    const anchored = this.anchorEpochMs + elapsed;
    return Number.isFinite(anchored) && Math.abs(anchored) <= DATE_MAX_MS ? anchored : wallMs;
  }
}
