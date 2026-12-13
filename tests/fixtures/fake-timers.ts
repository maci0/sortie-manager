import type { CollectTimers } from "../../src/timers.ts";

/**
 * Simulated timer queue for the `CollectTimers` seam: `advance(ms)` moves
 * the simulated clock and fires due callbacks in deadline order, like the
 * real timers would. One definition instead of a copy per test file that
 * can drift. `now()` reads the simulated clock for `Config.now` callers.
 */
export function fakeTimers(): CollectTimers & {
  advance(ms: number): void;
  now(): number;
  timers: { at: number; fn: () => void; cleared: boolean }[];
} {
  type Timer = { at: number; fn: () => void; cleared: boolean };
  const timers: Timer[] = [];
  let simNow = 0;
  const fake = {
    timers,
    setTimeout: (fn: () => void, ms: number) => {
      const t: Timer = { at: simNow + ms, fn, cleared: false };
      timers.push(t);
      return t as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimeout: (timer: ReturnType<typeof setTimeout>) => { (timer as unknown as Timer).cleared = true; },
    advance: (ms: number) => {
      simNow += ms;
      for (const t of [...timers].sort((a, b) => a.at - b.at)) {
        if (!t.cleared && t.at <= simNow) { t.cleared = true; t.fn(); }
      }
    },
    now: () => simNow,
  };
  return fake;
}
