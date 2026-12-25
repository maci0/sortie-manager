/**
 * Clocks that a test can replace: each takes the injected `now` from any `{
 * now? }` (the `Config` field), so low-level modules (`sortie.ts`,
 * `collector.ts`, `copies.ts`) do not load `config.ts` with its `bun:sqlite`
 * and `nomad.ts` imports to read a clock.
 */

import { uptime } from "node:os";

/** The injected clock, else the wall clock. Log lines take this one: `monoClock` counts ms since the process started, which `Date` cannot stamp. */
export function wallClock(cfg: { now?: (() => number) | undefined }): () => number {
  return cfg.now ?? (() => Date.now());
}

/** The injected clock, else monotonic: for durations and `Registry` uptime. */
export function monoClock(cfg: { now?: (() => number) | undefined }): () => number {
  return cfg.now ?? (() => performance.now());
}

/** The injected clock, else ms since the computer started with its sleep counted in: `monoClock` stands still while a laptop sleeps. */
export function bootClock(cfg: { now?: (() => number) | undefined }): () => number {
  return cfg.now ?? (() => uptime() * 1000);
}

/**
 * True when `now` is at or past `since + spanMs`. A reading before `since` (a
 * wall clock stepped back) is never past, so TTL and retention entries
 * survive the step until the clock passes their stamp plus span again. Hit
 * tests pair this with `ageOf`, which reads the same step as age 0, so
 * "fresh" and "not yet expired" agree.
 */
export function pastMs(now: number, since: number, spanMs: number): boolean {
  const span = now - since;
  return Number.isFinite(span) && span >= 0 && span >= spanMs;
}

/** Age in ms from `since` to `now`, floored at 0: a backwards or non-finite reading names no age. */
export function ageOf(now: number, since: number): number {
  const span = now - since;
  return Number.isFinite(span) && span > 0 ? span : 0;
}

/** `ageOf` rounded to whole ms, for duration logs and metrics: never negative, never NaN. */
export function durationMsOf(now: number, since: number): number {
  return Math.round(ageOf(now, since));
}
