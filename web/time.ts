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

  /** Epoch ms now, or `wallMs` when unanchored. A reply's header is in whole seconds, so `monoMs` carries the sub-second part. */
  now(wallMs: number, monoMs: number): number {
    if (this.anchorEpochMs === null || !Number.isFinite(monoMs)) return wallMs;
    const elapsed = monoMs - this.anchorMonoMs;
    return Number.isFinite(elapsed) && elapsed >= 0 ? this.anchorEpochMs + elapsed : wallMs;
  }
}

/** Epoch milliseconds for a zone-bearing ISO stamp, or `null` when it names no valid instant. */
export function parseInstantMs(s: unknown): number | null {
  if (typeof s !== "string") return null;
  const trimmed = s.trim();
  const m = ISO_INSTANT.exec(trimmed);
  if (!m) return null;
  const [, y, mo, d, h, mi, sec, frac] = m;
  // Compute the instant from the fields, never via Date.parse: the regex also admits forms
  // (space separator, `+0100`, lowercase `t`/`z`, more than 3 fraction digits) that ECMAScript
  // leaves implementation-defined, so Date.parse may reject or misread them in another engine
  // (Bun's JSCore accepts them; a strict engine returns NaN) and the same journal would age
  // differently on the server and in the browser. Field arithmetic is specified everywhere.
  const zone: string | undefined = m[8];
  const offMs = zone === undefined || zone === "Z" || zone === "z" ? 0 : offsetMs(zone);
  if (offMs === null) return null;
  // Sub-second digits beyond milliseconds truncate, as every JS Date does.
  const fracMs = frac ? Number(frac.slice(0, 3).padEnd(3, "0")) : 0;
  // Date.UTC maps years 0-99 onto 1900+y; setUTCFullYear does not, so year 0001 stays year 1.
  const wallDate = new Date(0);
  wallDate.setUTCFullYear(Number(y), Number(mo) - 1, Number(d));
  wallDate.setUTCHours(Number(h), Number(mi), Number(sec), fracMs);
  const wallMs = wallDate.getTime();
  if (!Number.isFinite(wallMs)) return null;
  // Reject rollovers the setters allow (Feb 30, hour 24): the wall fields must name the same date.
  const wall = new Date(wallMs);
  if (
    wall.getUTCFullYear() !== Number(y) ||
    wall.getUTCMonth() + 1 !== Number(mo) ||
    wall.getUTCDate() !== Number(d) ||
    wall.getUTCHours() !== Number(h) ||
    wall.getUTCMinutes() !== Number(mi) ||
    wall.getUTCSeconds() !== Number(sec)
  ) {
    return null;
  }
  return wallMs - offMs;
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
