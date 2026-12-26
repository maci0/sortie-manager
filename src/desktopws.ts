/** Backpressured WebSocket delivery and stall teardown (`onStall`) for desktops and terminals (structural types, no `server.ts` import). */
import { errFields, logLine } from "./log.ts";
import { ridField } from "./requestctx.ts";
import { MAX_TIMER_MS, REAL_TIMERS, type CollectTimers } from "./timers.ts";

/** Parked-waiter queue holder on the desktop socket's data (`DesktopData.resumeDesktop` in `server.ts`). */
interface DesktopWsData {
  id: string;
  resumeDesktop?: Array<() => void> | undefined;
}

/** The slice of a Bun WebSocket `wsDesktopSend` drives: send plus its data. `sendBinary` mirrors `ServerWebSocketSendStatus` (bytes sent, 0 dropped, -1 backpressure). */
interface DesktopWs {
  readyState: number;
  sendBinary(data: Uint8Array, compress?: boolean): number;
  data: DesktopWsData;
}

/** Max time without WS drain before `wsDesktopSend` / `termStall` tears down a stalled stream. */
const DESKTOP_STALL_MS = 30_000;
export const TERM_STALL_MS = 30_000;

/** Holder of a stall timer; `TermData` in `server.ts` satisfies it. The handle is opaque: clear it only through the `CollectTimers` that armed it, never with a global timer function. */
interface TermStallData {
  stallTimer?: unknown;
}

/** Arms single stall timer on backpressured terminal send (`sendBinary` < 0); cleared on `drain`/`close`/exit. */
export function termStall(d: TermStallData, onStall: () => void, ms: number = TERM_STALL_MS, timers: CollectTimers = REAL_TIMERS): void {
  if (d.stallTimer) return;
  // Past MAX_TIMER_MS, or for a non-finite or negative wait, the runtime fires after
  // 1 ms, which would tear down a healthy stream.
  if (!Number.isSafeInteger(ms) || ms < 0 || ms > MAX_TIMER_MS) throw new Error("stall must be a non-negative integer");
  d.stallTimer = timers.setTimeout(() => {
    d.stallTimer = null;
    onStall();
  }, ms);
  stallTimers.set(d, timers);
}

const stallTimers = new WeakMap<TermStallData, CollectTimers>();

/** Clear a terminal stall timer armed by `termStall` (`drain`/`close`/exited/`stopAll`); a no-op when none is armed. */
export function clearTermStall(d: TermStallData, timers?: CollectTimers): void {
  if (!d.stallTimer) return;
  (timers ?? stallTimers.get(d) ?? REAL_TIMERS).clearTimeout(d.stallTimer as ReturnType<typeof setTimeout>);
  d.stallTimer = null;
  stallTimers.delete(d);
}

/**
 * Sends one VNC frame, pausing pipe reads on WS backpressure (`sendBinary` < 0) until `drain`/`close`
 * (never pauses socket input). Fires `onStall` if undrained past `DESKTOP_STALL_MS`; queues waiters in `d.resumeDesktop`.
 */
export function wsDesktopSend(ws: DesktopWs, data: Uint8Array, onStall: () => void, now?: () => number, timers: CollectTimers = REAL_TIMERS): Promise<void> {
  const d = ws.data;
  if (ws.readyState !== WebSocket.OPEN) return Promise.resolve();
  let queued: number;
  try {
    queued = ws.sendBinary(data);
  } catch (e) {
    // The peer is gone or its buffer is wedged: tear down as for a stall. Resolving as
    // delivered would keep reading frames into a dead socket.
    logLine("warn", "desktop socket send failed, ending stream", { ...ridField(), id: d.id, ...errFields(e) }, undefined, now);
    onStall();
    return Promise.resolve();
  }
  if (queued >= 0) return Promise.resolve();
  return new Promise<void>((resolve) => {
    let done = false;
    const unpark = () => {
      const q = d.resumeDesktop;
      if (!q) return;
      const at = q.indexOf(finish);
      if (at >= 0) q.splice(at, 1);
      if (q.length === 0) d.resumeDesktop = undefined;
    };
    const finish = () => {
      if (done) return;
      done = true;
      timers.clearTimeout(timer);
      unpark();
      resolve();
    };
    const timer = timers.setTimeout(() => {
      if (done) return;
      done = true;
      unpark();
      onStall();
      resolve();
    }, DESKTOP_STALL_MS);
    d.resumeDesktop ??= [];
    d.resumeDesktop.push(finish);
  });
}
