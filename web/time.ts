/** Browser twin: the strict parser lives once in root `instant.ts`, shared with the server (`web/` never imports `src/`). */
import { DATE_MAX_MS } from "../instant.ts";
export { parseInstantMs } from "../instant.ts";

/** Production browser clocks: the wall and monotonic sources, read at call time. A seeded harness constructs `ServerClock` with its own pair instead, so one seed replays every age and stamp. */
export const browserClocks = { wall: (): number => Date.now(), mono: (): number => performance.now() } as const;

/** The `Date` naming `ms`, or `null` when `ms` names no instant a `Date` can hold (non-finite, or past ±`DATE_MAX_MS`, where `toISOString()` throws RangeError). The one guard every browser stamp formats through, like `logLine`'s on the server (`src/log.ts`): a skewed/stepped clock reading must degrade to "no time", never throw mid-render. */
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
// RFC 9110 HTTP-date, the only three forms a `Date` header may carry (IMF-fixdate, RFC 850,
// asctime). `Date.parse` is not used for it: engines accept zone-less and ISO spellings there,
// reading a zone-less stamp in the browser's zone (off by the zone offset, and ambiguous in a
// fall-back hour) and anchoring every age by the wrong offset. Each form is read as UTC here.
const IMF_FIXDATE = /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), (\d{2}) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (\d{4}) (\d{2}):(\d{2}):(\d{2}) GMT$/;
const RFC850_DATE = /^(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), (\d{2})-(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)-(\d{2}) (\d{2}):(\d{2}):(\d{2}) GMT$/;
const ASCTIME_DATE = /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) ([ \d]\d) (\d{2}):(\d{2}):(\d{2}) (\d{4})$/;

/** Epoch ms for one HTTP-date header value, or `null` when it names no valid GMT instant. Day/time fields are range-checked like `parseInstantMs` (no rollover: Feb 30, hour 24). A two-digit RFC 850 year reads as 2000s below 70 and 1900s from 70 (RFC 9110 §5.1.1). */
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
  // Reject rollover (Feb 30 -> Mar 2): the read-back fields must name the parsed date. (Years
  // 0-99 map to 1900s in Date.UTC; HTTP years are modern, and the check still catches overflow.)
  const back = new Date(ms);
  return back.getUTCFullYear() === year && back.getUTCMonth() === mon && back.getUTCDate() === day ? ms : null;
}

/**
 * "Now" for elapsed ages, anchored to the server's HTTP `Date` header plus
 * monotonic elapsed time since that reply, never the browser wall clock: a
 * laptop clock stepped or skewed by hours would otherwise age every remote
 * `created` stamp by the skew, including clamping a new machine to `0m ago`
 * when the browser runs ahead. `performance.now()` only advances, so an NTP
 * step in the tab cannot move an age backwards. Until a reply anchors it
 * (and when no header parses) this is the wall clock.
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

  /** Epoch ms now, or `wallMs` when unanchored. A reply's header is in whole seconds, so `monoMs` carries the sub-second part. A header near the double limit plus a positive elapsed overflows the sum to `Infinity`, so non-finite sums name no instant either and fall back to `wallMs`, as every other unusable reading does. A sum past the last instant a `Date` can hold names no such instant either (`new Date(it).toISOString()` throws RangeError there, which would break the activity log's rendering on one hostile or broken `Date` header), so it falls back the same way. */
  now(wallMs: number, monoMs: number): number {
    if (this.anchorEpochMs === null || !Number.isFinite(monoMs)) return wallMs;
    const elapsed = monoMs - this.anchorMonoMs;
    if (!Number.isFinite(elapsed) || elapsed < 0) return wallMs;
    const anchored = this.anchorEpochMs + elapsed;
    return Number.isFinite(anchored) && Math.abs(anchored) <= DATE_MAX_MS ? anchored : wallMs;
  }
}
