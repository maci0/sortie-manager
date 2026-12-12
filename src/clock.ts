/**
 * Injected-clock seams, as a leaf: `wallClock`/`monoClock` take the injected
 * `now` off a structural `{ now? }` (the `Config` shape), so low-level modules
 * (`sortie.ts`, `collector.ts`, `copies.ts`) never value-import `config.ts`
 * — and its `bun:sqlite`/`nomad.ts` load chain — just to read a clock.
 */

/** The injected clock's instant source, else the real wall clock. `monoClock` must never stamp a log line: its default counts ms since process start, not an instant `Date` can stamp. */
export function wallClock(cfg: { now?: (() => number) | undefined }): () => number {
  return cfg.now ?? (() => Date.now());
}

/** The injected clock, else monotonic: the elapsed-time read behind durations and `Registry` uptime. */
export function monoClock(cfg: { now?: (() => number) | undefined }): () => number {
  return cfg.now ?? (() => performance.now());
}
