/**
 * Injected-clock seams, as a leaf: `wallClock`/`monoClock` take the injected
 * `now` off a structural `{ now? }` (the `Config` shape), so low-level modules
 * (`sortie.ts`, `collector.ts`, `copies.ts`) never value-import `config.ts`
 * — and its `bun:sqlite`/`nomad.ts` load chain — just to read a clock.
 */

import { uptime } from "node:os";

/** The injected clock's instant source, else the real wall clock. `monoClock` must never stamp a log line: its default counts ms since process start, not an instant `Date` can stamp. */
export function wallClock(cfg: { now?: (() => number) | undefined }): () => number {
  return cfg.now ?? (() => Date.now());
}

/** The injected clock, else monotonic: the elapsed-time read behind durations and `Registry` uptime. */
export function monoClock(cfg: { now?: (() => number) | undefined }): () => number {
  return cfg.now ?? (() => performance.now());
}

/** The injected clock, else ms since the computer started with its sleep counted in: `monoClock` stands still while a laptop sleeps. */
export function bootClock(cfg: { now?: (() => number) | undefined }): () => number {
  return cfg.now ?? (() => uptime() * 1000);
}

/**
 * True when `now` is at or past `since + spanMs` in forward time only. A
 * backwards reading (now < since, from a stepped injected wall clock) names
 * no age, so it is never "past": TTL and retention entries survive a step
 * back until the clock passes their stamp + span again. Hit tests pair this
 * with `ageOf`: both read a negative span as age 0, so "fresh" and "not yet
 * expired" agree on either side of a step.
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

/** Elapsed whole ms from `since` to `now` for a duration log/metric: `ageOf` rounded. A backwards or non-finite reading names no age, so it reads 0 like every other duration here — never a negative or NaN duration. */
export function durationMsOf(now: number, since: number): number {
  return Math.round(ageOf(now, since));
}
