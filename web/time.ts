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

/** Epoch milliseconds for a zone-bearing ISO stamp, or `null` when it names no valid instant. */
export function parseInstantMs(s: unknown): number | null {
  if (typeof s !== "string") return null;
  const trimmed = s.trim();
  const m = ISO_INSTANT.exec(trimmed);
  if (!m) return null;
  const [, y, mo, d, h, mi, sec] = m;
  // Engines differ on a space separator; the `T` form is the portable one.
  const ms = Date.parse(trimmed[10] === " " ? `${trimmed.slice(0, 10)}T${trimmed.slice(11)}` : trimmed);
  if (!Number.isFinite(ms)) return null;
  // Reject rollovers Date.parse allows (Feb 30, hour 24): the parsed instant, in its own offset, must name the same wall fields.
  const zone: string | undefined = m[8];
  const offMs = zone === undefined || zone === "Z" || zone === "z" ? 0 : offsetMs(zone);
  if (offMs === null) return null;
  const wall = new Date(ms + offMs);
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
  return ms;
}

function offsetMs(zone: string): number | null {
  const m = /^([+-])(\d{2}):?(\d{2})$/.exec(zone);
  if (!m) return null;
  const [, sign, hh, mm] = m;
  const hours = Number(hh);
  const mins = Number(mm);
  if (hours > 23 || mins > 59) return null;
  return (sign === "-" ? -1 : 1) * (hours * 3_600_000 + mins * 60_000);
}
