/**
 * Timers of the page, as `CollectTimers` (`src/timers.ts`) are for the server; `web/` never imports
 * `src/`. The page passes the real ones. A test passes a simulated queue and replays deadlines and
 * polls without waiting. A queue without `setInterval` and `clearInterval` repeats through
 * `setTimeout` (see `everyMs`).
 */
export interface BrowserTimers {
  setTimeout: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeout: (timer: ReturnType<typeof setTimeout>) => void;
  setInterval?: (fn: () => void, ms: number) => ReturnType<typeof setInterval>;
  clearInterval?: (timer: ReturnType<typeof setInterval>) => void;
}

/** The browser's own timers. */
export const REAL_BROWSER_TIMERS: BrowserTimers = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (t) => clearTimeout(t),
  setInterval: (fn, ms) => setInterval(fn, ms),
  clearInterval: (t) => clearInterval(t),
};

/** Runs `fn` every `ms`, by `setInterval` where the queue has it, else by a `setTimeout` that sets itself again. Returns the function that stops it. */
export function everyMs(timers: BrowserTimers, fn: () => void, ms: number): () => void {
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

/**
 * Resolves once nothing on the page is pressed. A list rebuilt between press and release has another element
 * under the pointer, and the browser then sends no click. It waits two seconds at most: a browser can leave
 * `:active` set after a context menu.
 */
export async function released(timers: BrowserTimers): Promise<void> {
  for (let tries = 20; tries-- && document.querySelector(":active");) await new Promise<void>((done) => { timers.setTimeout(done, 100); });
}

/**
 * `AbortSignal.timeout(ms)` on the given timers; the native one runs on the real clock, which a
 * test cannot advance. It aborts with any of `signals` too. Call `disarm` once the work has
 * settled. The `reason` of a timeout is a `TimeoutError` DOMException where that exists.
 */
export function withDeadline(timers: BrowserTimers, ms: number, ...signals: AbortSignal[]): { signal: AbortSignal; disarm: () => void } {
  const ctl = new AbortController();
  const timer = timers.setTimeout(() => {
    const reason = typeof DOMException === "function"
      ? new DOMException("The operation timed out.", "TimeoutError")
      : undefined;
    ctl.abort(reason);
  }, ms);
  const onAbort = () => ctl.abort();
  for (const s of signals) s.addEventListener("abort", onAbort, { once: true });
  const disarm = () => {
    timers.clearTimeout(timer);
    for (const s of signals) s.removeEventListener("abort", onAbort);
  };
  return { signal: signals.length ? AbortSignal.any([...signals, ctl.signal]) : ctl.signal, disarm };
}
