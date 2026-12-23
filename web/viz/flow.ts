/** Link curves and pulse phase, which only `gpu.ts` draws: in `model.ts` they would be part of the first load. */
import type { Point } from "./model.ts";

/** Cubic link with horizontal tangents at both ends, sampled into `steps + 1` points. */
export function link(a: Point, b: Point, steps: number): Point[] {
  // A finite `steps` past the array-length limit would make the allocation throw
  // RangeError instead of sampling: clamp to a safe count (renderers pass a fixed
  // small constant; this guards the exported helper's contract, as the NaN case does).
  const n = Number.isFinite(steps) ? Math.min(1_000_000, Math.max(1, Math.floor(steps))) : 1;
  // Locals keep the sampled expressions verbatim: regrouping them (u*u*u, 3*u*u*t)
  // changes the last bit, so only the repeated property loads are hoisted.
  const ax = a.x;
  const ay = a.y;
  const bx = b.x;
  const by = b.y;
  // Overflow-safe midpoint: `(ax + bx) / 2` overflows to Infinity for same-sign
  // huge endpoints (1e308, 1e308), and `0 * Infinity` then poisoned every sample
  // incl. the endpoints. `ax / 2 + bx / 2` stays finite for finite endpoints.
  const mx = ax / 2 + bx / 2;
  const pts: Point[] = new Array(n + 1);
  for (let i = 0; i <= n; i++) {
    const t = i / n;
    const u = 1 - t;
    pts[i] = {
      x: u * u * u * ax + 3 * u * u * t * mx + 3 * u * t * t * mx + t * t * t * bx,
      y: u * u * u * ay + 3 * u * u * t * ay + 3 * u * t * t * by + t * t * t * by,
    };
  }
  // The verbatim form above still overflows for endpoints near the double limit:
  // `3 * u * u * t * mx` multiplies the coordinate before the sub-unit coefficient
  // can shrink it (MAX at t=1/3 is `3 * (4/9) * (1/3) * MAX` evaluated left-to-right
  // past the limit). Resample coefficient-first — every Bernstein weight is in
  // [0, 1] and they sum to 1, so each term stays within its endpoint's magnitude —
  // but only when a sample actually overflowed, keeping the bit-exact form above
  // for every pixel-scale link the renderers draw.
  const finiteEnds = Number.isFinite(ax) && Number.isFinite(ay) && Number.isFinite(bx) && Number.isFinite(by);
  if (finiteEnds && pts.some((p) => !Number.isFinite(p.x) || !Number.isFinite(p.y))) {
    // Saturate at the double limit: at MAX-to-MAX endpoints the computed weights
    // can sum a hair past 1 and tip a same-sign partial sum to Infinity, where the
    // true sample sits within ulps of the limit itself.
    const sat = (v: number): number => (Number.isFinite(v) ? v : v < 0 ? -Number.MAX_VALUE : Number.MAX_VALUE);
    for (let i = 0; i <= n; i++) {
      const t = i / n;
      const u = 1 - t;
      const w0 = u * u * u;
      const w1 = 3 * u * u * t;
      const w2 = 3 * u * t * t;
      const w3 = t * t * t;
      pts[i] = {
        x: sat(w0 * ax + w1 * mx + w2 * mx + w3 * bx),
        y: sat(w0 * ay + w1 * ay + w2 * by + w3 * by),
      };
    }
  }
  return pts;
}

/**
 * Pulse phase in cycles, accumulated in JS double precision and kept in [0, 1) so the
 * float32 uniform's step never grows with session length (a shader `time` in seconds
 * loses a millisecond of phase after about 2.3 hours, a frame after about 36).
 * `cyclesPerSecond` is the pulse speed before the per-link pulse count is folded in.
 */
export function advancePhase(phase: number, dtMs: number, cyclesPerSecond: number, pulsesPerLink: number): number {
  const wrapped = Number.isFinite(phase) ? ((phase % 1) + 1) % 1 : 0;
  if (!Number.isFinite(dtMs) || !Number.isFinite(cyclesPerSecond) || !Number.isFinite(pulsesPerLink) || dtMs <= 0) return wrapped;
  const next = (wrapped + (dtMs / 1000) * cyclesPerSecond * pulsesPerLink) % 1;
  // Huge finite factors can overflow the product to Infinity (`% 1` is then NaN): hold the phase instead of poisoning it.
  if (!Number.isFinite(next)) return wrapped;
  return next < 0 ? next + 1 : next;
}
