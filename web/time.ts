/** Times on the page. The strict parser is in `instant.ts`, shared with the server, as `web/` never imports `src/`. */
import { DATE_MAX_MS } from "../instant.ts";
export { parseInstantMs } from "../instant.ts";

/** The browser's wall clock and its monotonic one. A test gives `ServerClock` its own pair. */
export const browserClocks = { wall: (): number => Date.now(), mono: (): number => performance.now() } as const;

/** The `Date` at `ms`, or `null` where there is none (not finite, or past ±`DATE_MAX_MS`, where `toISOString()` throws). Every stamp on the page is made here, so a broken clock reading shows no time and the page is still drawn. */
export function dateOf(ms: number): Date | null {
  return Number.isFinite(ms) && Math.abs(ms) <= DATE_MAX_MS ? new Date(ms) : null;
}

/**
 * An instant as the page writes it: the time of day if it is today's, else with the day, and with the year if that is another one.
 * `seconds` is for records that can fall in one minute. The zone is named only where the clocks have changed between then and now:
 * the hour that a night in autumn repeats would read the same twice.
 */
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
// The three forms a `Date` header may have (RFC 9110: IMF-fixdate, RFC 850, asctime), all in UTC.
// `Date.parse` also takes ISO text and text without a zone, which it reads in the browser's zone,
// and every age would then be off by that zone.
const IMF_FIXDATE = /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), (\d{2}) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (\d{4}) (\d{2}):(\d{2}):(\d{2}) GMT$/;
const RFC850_DATE = /^(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), (\d{2})-(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)-(\d{2}) (\d{2}):(\d{2}):(\d{2}) GMT$/;
const ASCTIME_DATE = /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) ([ \d]\d) (\d{2}):(\d{2}):(\d{2}) (\d{4})$/;

/** Epoch ms of an HTTP-date header value, or `null` when it names no valid instant: Feb 30 or hour 24 does not roll over. A two-digit RFC 850 year is 2000s below 70 and 1900s from 70 (RFC 9110 §5.1.1). */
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

/**
 * "Now" for ages: the `Date` header of the last reply plus the monotonic time since. By the
 * browser's own clock, one that is hours off would shift the age of every `created` stamp, and one that
 * runs ahead of the machines' would show each new machine at `0m ago`. A step of that clock does
 * not move an age either. Before the first valid header this is the wall clock.
 */
export class ServerClock {
  private anchorEpochMs: number | null = null;
  private anchorMonoMs = 0;

  /** Re-anchor on one reply's `Date` header (`httpDateMs` epoch ms, or null) read at monotonic `monoMs`. */
  observe(httpDateMs: number | null, monoMs: number): void {
    if (httpDateMs === null || !Number.isFinite(httpDateMs) || !Number.isFinite(monoMs)) return;
    this.anchorEpochMs = httpDateMs;
    this.anchorMonoMs = monoMs;
  }

  /** Epoch ms now. `wallMs` while there is no header yet, and where the readings give no instant that a `Date` can hold: a broken header must not make `toISOString()` throw in the activity log. */
  now(wallMs: number, monoMs: number): number {
    if (this.anchorEpochMs === null || !Number.isFinite(monoMs)) return wallMs;
    const elapsed = monoMs - this.anchorMonoMs;
    if (!Number.isFinite(elapsed) || elapsed < 0) return wallMs;
    const anchored = this.anchorEpochMs + elapsed;
    return Number.isFinite(anchored) && Math.abs(anchored) <= DATE_MAX_MS ? anchored : wallMs;
  }
}
