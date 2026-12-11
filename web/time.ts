/**
 * Strict parsing of instants from sortie and gauntlet journals.
 *
 * Browser twin of `src/time.ts`: `web/` never imports `src/` (see `web/gauntlet.ts`),
 * so the page keeps its own copy in step with the server's. Both emit UTC ISO
 * 8601 (`...Z`); sortie may emit an explicit offset. A stamp without an offset
 * names no instant: `Date.parse` reads it in the host or browser zone, so the
 * same journal would age by hours on a machine in another zone, and a
 * fall-back hour is ambiguous. `Date.parse` also rolls invalid calendar dates
 * over (2026-02-29 becomes 2026-03-01). Accept only stamps with an explicit
 * zone and a date that round-trips; anything else is `null`.
 */

const ISO_INSTANT = /^(\d{4})-(\d{2})-(\d{2})[Tt ](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?([Zz]|[+-]\d{2}:?\d{2})$/;

/**
 * "Now" for elapsed ages, anchored to the server's HTTP `Date` header plus
 * monotonic elapsed time since that reply, never the browser wall clock: a
 * laptop clock stepped or skewed by hours would otherwise age every remote
 * `created` stamp by the skew, including clamping a new machine to `0m ago`
 * when the browser runs ahead. `performance.now()` only advances, so an NTP
 * step in the tab cannot move an age backwards. Until a reply anchors it
 * (and when no header parses) this is the wall clock, as before.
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
    return Number.isFinite(anchored) && Math.abs(anchored) <= 8640000000000000 ? anchored : wallMs;
  }
}

const MONTH_DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
const isLeapYear = (y: number): boolean => y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0);

/** Days from 1970-01-01 for a civil date (Howard Hinnant's days_from_civil); exact across years 0000-9999, no Date mapping quirks. */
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
  // Compute the instant from the fields, never via Date.parse: the regex also admits forms
  // (space separator, `+0100`, lowercase `t`/`z`, more than 3 fraction digits) that ECMAScript
  // leaves implementation-defined, so Date.parse may reject or misread them in another engine
  // (Bun's JSCore accepts them; a strict engine returns NaN) and the same journal would age
  // differently on the server and in the browser. Field arithmetic is specified everywhere.
  const zone: string | undefined = m[8];
  const offMs = zone === undefined || zone === "Z" || zone === "z" ? 0 : offsetMs(zone);
  if (offMs === null) return null;
  // Reject rollovers explicitly (Feb 30, hour 24), as the old round-trip through two Dates did.
  if (mo < 1 || mo > 12 || h > 23 || mi > 59 || sec > 59) return null;
  if (d < 1 || d > (mo === 2 && isLeapYear(y) ? 29 : MONTH_DAYS[mo - 1]!)) return null;
  // Sub-second digits beyond milliseconds truncate, as every JS Date does.
  const fracMs = frac ? Number(frac.slice(0, 3).padEnd(3, "0")) : 0;
  const wallMs = daysFromCivil(y, mo, d) * 86_400_000 + h * 3_600_000 + mi * 60_000 + sec * 1000 + fracMs;
  return Number.isFinite(wallMs) ? wallMs - offMs : null;
}

function offsetMs(zone: string): number | null {
  // ISO_INSTANT already pinned the shape (`[+-]HH:MM` or `[+-]HHMM`); slice it instead of re-matching.
  const sign = zone[0];
  const hh = zone.slice(1, 3);
  const mm = zone.slice(-2);
  const hours = Number(hh);
  const mins = Number(mm);
  if (hours > 23 || mins > 59) return null;
  return (sign === "-" ? -1 : 1) * (hours * 3_600_000 + mins * 60_000);
}
