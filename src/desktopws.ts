/**
 * WebSocket delivery with backpressure for desktops and terminals: a stream whose
 * reader never drains is torn down through `onStall`. The socket types are
 * structural, so this module imports nothing from `server.ts`; `DesktopData` there
 * satisfies `DesktopWsData`.
 */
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

/**
 * How long a desktop socket may go without draining before `wsDesktopSend` tears its
 * stream down. A slow reader only slows the pipe read; a dead one never drains and
 * would hold a streaming slot and its fds for the socket's life.
 */
const DESKTOP_STALL_MS = 30_000;

/**
 * The same bound for a terminal socket (`termStall` below), whose dead reader would hold
 * the process group as well. The timer sits on the socket's data (`TermData.stallTimer`
 * in `server.ts`); `drain`, `close`, the exited handler and `stopAll` clear it.
 */
export const TERM_STALL_MS = 30_000;

/** Holder of a stall timer; `TermData` in `server.ts` satisfies it. The handle is opaque: clear it only through the `CollectTimers` that armed it, never with a global timer function. */
interface TermStallData {
  stallTimer?: unknown;
}

/**
 * Arm the stall bound after a backpressured terminal send (`sendBinary` returned -1).
 * Further full sends neither stack timers nor move the deadline, so a reader that
 * never drains is torn down `TERM_STALL_MS` after the first one. `onStall` (kill the
 * group, close the socket) runs only if no `drain` cleared the timer first. `ms` is
 * for tests; `timers` is `Config.timers`, so a seeded replay fires the teardown on
 * simulated time.
 */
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
 * Send one VNC frame. The promise settles when the caller may read the next one.
 *
 * Bun's `sendBinary` returns -1 when the socket is backed up: that frame is queued and still
 * delivered, but reading on would grow the queue without bound on a slow or dead socket. So hold
 * the pipe read, which slows the child through the kernel pipe. Never pause the socket: that
 * stops the page's keys and pointer, not the display. A reader that does not drain within
 * `DESKTOP_STALL_MS` is torn down through `onStall`. Waiters queue in `d.resumeDesktop`:
 * overwriting one would strand it until its timer killed a healthy stream. `drain` and `close`
 * release all of them.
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
