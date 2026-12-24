/**
 * Browser timer seam, mirroring `CollectTimers` in `src/timers.ts` and
 * `ToastTimers` in `web/alerts.ts` (`web/` never imports `src/`): production
 * is the real timers; a seeded harness passes its simulated queue so one
 * seed replays deadlines, polls and throttles instead of waiting real time.
 * `setInterval`/`clearInterval` are optional like the server seam: a queue
 * modeling only one-shots re-arms through `setTimeout` (see `everyMs`).
 */
export interface BrowserTimers {
  setTimeout: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeout: (timer: ReturnType<typeof setTimeout>) => void;
  setInterval?: (fn: () => void, ms: number) => ReturnType<typeof setInterval>;
  clearInterval?: (timer: ReturnType<typeof setInterval>) => void;
}

/** The production timer queue, for callers with no injected queue in reach. */
export const REAL_BROWSER_TIMERS: BrowserTimers = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (t) => clearTimeout(t),
  setInterval: (fn, ms) => setInterval(fn, ms),
  clearInterval: (t) => clearInterval(t),
};

/**
 * A repeating tick over either queue shape: native `setInterval` where the
 * seam carries it, else a self-re-arming `setTimeout`. The disarmer clears
 * through the same seam the arm used, so close/stop settles it on either path.
 */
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
 * `AbortSignal.timeout(ms)` over an injected queue: the native form runs on
 * the real clock a simulated replay cannot advance (same rule as
 * `src/nomad.ts`). The returned disarmer clears the armed deadline; call it
 * once the raced work settles, exactly where `clearTimeout` sat before.
 * The signal's `reason` keeps the native timeout shape (`TimeoutError` DOMException when available).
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
