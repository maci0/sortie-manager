/** Injectable browser timers (mirrors server `src/timers.ts`); queues lacking `setInterval` fall back to chained `setTimeout` via `everyMs`. */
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

/** Capped exponential backoff delay after `failures` consecutive errors (1×, 2×, 4×, ... up to `capMs`). */
export const backoffMs = (baseMs: number, failures: number, capMs: number): number =>
  failures > 0 ? Math.min(capMs, baseMs * 2 ** (failures - 1)) : baseMs;

/** One-shot retryable poll timer gated by `isLive()`. */
export interface PollTimer {
  arm: (delayMs: number) => void;
  disarm: () => void;
}

export function pollTimer(timers: BrowserTimers, isLive: () => boolean, run: () => void): PollTimer {
  let handle: ReturnType<BrowserTimers["setTimeout"]> | undefined;
  const disarm = () => {
    if (handle !== undefined) { timers.clearTimeout(handle); handle = undefined; }
  };
  const arm = (delayMs: number) => {
    disarm();
    if (!isLive()) return;
    handle = timers.setTimeout(() => {
      handle = undefined;
      if (isLive()) run();
    }, delayMs);
  };
  return { arm, disarm };
}

/** Resolves once no element is `:active` (prevents poll rebuilds swallowing clicks; 2 s safety timeout). */
export async function released(timers: BrowserTimers): Promise<void> {
  if (!document.querySelector(":active")) return;
  await new Promise<void>((done) => {
    let settled = false;
    let checkTimer: ReturnType<typeof setTimeout> | undefined;
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
    const docEvents = ["pointerup", "pointercancel", "keyup"] as const;
    const hasDoc = typeof document.addEventListener === "function";
    const hasWin = typeof window !== "undefined" && typeof window.addEventListener === "function";
    const finish = () => {
      if (settled) return;
      settled = true;
      if (checkTimer !== undefined) { timers.clearTimeout(checkTimer); checkTimer = undefined; }
      if (deadlineTimer !== undefined) { timers.clearTimeout(deadlineTimer); deadlineTimer = undefined; }
      if (hasDoc) for (const ev of docEvents) document.removeEventListener(ev, wake);
      if (hasWin) window.removeEventListener("blur", wake);
      done();
    };
    const check = () => {
      checkTimer = undefined;
      if (!settled && !document.querySelector(":active")) finish();
    };
    const wake = () => {
      if (settled) return;
      if (checkTimer !== undefined) timers.clearTimeout(checkTimer);
      checkTimer = timers.setTimeout(check, 0);
    };
    if (hasDoc) for (const ev of docEvents) document.addEventListener(ev, wake);
    if (hasWin) window.addEventListener("blur", wake);
    deadlineTimer = timers.setTimeout(finish, 2000);
  });
}

/** Timer-injectable `AbortSignal.timeout(ms)` merged with optional `signals`; call `disarm` on settlement. */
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
