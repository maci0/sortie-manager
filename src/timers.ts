/** Largest delay one JS timer can arm: past signed 32-bit ms the runtime clamps to 1 ms. */
export const MAX_TIMER_MS = 2_147_483_647;

/** Timer seam for `collectOutput` and every server-scope deadline: production is the real timers; a seeded test substitutes its own, so timeout and grace fire off simulated time. Carried on `Config.timers` (`src/config.ts`) so `sortieJSON`/ssh probes fire their deadlines off the same simulated queue a replay drives. */
export interface CollectTimers {
  setTimeout: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeout: (timer: ReturnType<typeof setTimeout>) => void;
  /** Optional repeating timer: production real intervals; a seeded queue may omit it (heartbeats then re-arm through `setTimeout`, same cadence, so one queue drives both). */
  setInterval?: (fn: () => void, ms: number) => ReturnType<typeof setInterval>;
  clearInterval?: (timer: ReturnType<typeof setInterval>) => void;
}
/** The production timer queue, for modules with no `Config` in reach (defaults mirror `cfg.timers ?? REAL_TIMERS` at every site). */
export const REAL_TIMERS: CollectTimers = { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (t) => clearTimeout(t), setInterval: (fn, ms) => setInterval(fn, ms), clearInterval: (t) => clearInterval(t) };

/**
 * A repeating heartbeat over one timer seam, for fakes that model only
 * `setTimeout`/`clearTimeout` (the committed simulated queues): native
 * `setInterval` where the seam carries it, else a self-re-arming timeout
 * at the same cadence. The returned disarmer clears through the same seam
 * the arm used, so a drain/close/stop settles it on either path.
 */
export function everyMs(timers: CollectTimers, fn: () => void, ms: number): () => void {
  // A delay past the signed-32-bit timer ceiling (or non-finite/negative) is clamped
  // by the runtime to 1 ms, turning a slow heartbeat into a busy loop that re-fires
  // `fn` every millisecond. Refuse it here like the one-shot deadline constructors
  // (`stallMsFor`, `Provisioning`, `PaseoTunnels`) refuse theirs.
  if (!Number.isSafeInteger(ms) || ms < 1 || ms > MAX_TIMER_MS) throw new Error("interval must be a positive integer");
  if (timers.setInterval && timers.clearInterval) {
    const handle = timers.setInterval(fn, ms);
    return () => timers.clearInterval?.(handle);
  }
  let live: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  const tick = () => {
    if (stopped) return;
    fn();
    if (!stopped) live = timers.setTimeout(tick, ms);
  };
  live = timers.setTimeout(tick, ms);
  return () => {
    stopped = true;
    if (live !== undefined) timers.clearTimeout(live);
  };
}
