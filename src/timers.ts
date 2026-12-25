/** Longest delay of a JS timer: past signed 32-bit ms the runtime fires after 1 ms. */
export const MAX_TIMER_MS = 2_147_483_647;

/** The timers behind `collectOutput` and every deadline of the server: the real ones, or a simulated queue that a seeded test passes as `Config.timers`, so deadlines fire on simulated time. */
export interface CollectTimers {
  setTimeout: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeout: (timer: ReturnType<typeof setTimeout>) => void;
  /** Optional: without it `everyMs` repeats through `setTimeout`, so a simulated queue needs only that. */
  setInterval?: (fn: () => void, ms: number) => ReturnType<typeof setInterval>;
  clearInterval?: (timer: ReturnType<typeof setInterval>) => void;
}
/** The real timers, the default wherever no `Config.timers` is given. */
export const REAL_TIMERS: CollectTimers = { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (t) => clearTimeout(t), setInterval: (fn, ms) => setInterval(fn, ms), clearInterval: (t) => clearInterval(t) };

/**
 * Calls `fn` every `ms` through `setInterval` when `timers` has one, else through a
 * timeout that arms itself again, for simulated queues that model only `setTimeout`.
 * Returns a function that stops it.
 */
export function everyMs(timers: CollectTimers, fn: () => void, ms: number): () => void {
  // Past the ceiling the runtime would call `fn` every millisecond.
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
