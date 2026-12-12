/** Browser twin: the strict parser lives once in root `instant.ts`, shared with the server (`web/` never imports `src/`). */
import { DATE_MAX_MS } from "../instant.ts";
export { DATE_MAX_MS, parseInstantMs } from "../instant.ts";

/** Production browser clocks: the wall and monotonic sources, read at call time. A seeded harness constructs `ServerClock` with its own pair instead, so one seed replays every age and stamp. */
export const browserClocks = { wall: (): number => Date.now(), mono: (): number => performance.now() } as const;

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
    return Number.isFinite(anchored) && Math.abs(anchored) <= DATE_MAX_MS ? anchored : wallMs;
  }
}
