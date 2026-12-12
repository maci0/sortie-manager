/**
 * Desktop WebSocket delivery with backpressure: one frame onto its socket, pausing
 * the VNC pipe read while the socket buffer is full and tearing the stream down
 * through `onStall` when a reader never drains. Extracted from `src/server.ts`
 * beside `src/desktop.ts` (the RFB filter and remote script): the entry file
 * owns auth, routing and wiring, not socket delivery mechanics. The socket and
 * its parked-waiter queue are structural here, so this module needs no server
 * types; `DesktopData` in `server.ts` satisfies `DesktopWsData`.
 */
import { errFields, logLine } from "./log.ts";
import { ridField } from "./requestctx.ts";

/** Parked-waiter queue holder on the desktop socket's data (`DesktopData.resumeDesktop` in `server.ts`). */
export interface DesktopWsData {
  id: string;
  resumeDesktop?: Array<() => void> | undefined;
}

/** The slice of a Bun WebSocket `wsDesktopSend` drives: send/pause/resume plus its data. `sendBinary` mirrors `ServerWebSocketSendStatus` (bytes sent, 0 dropped, -1 backpressure). */
export interface DesktopWs {
  readyState: number;
  sendBinary(data: Uint8Array, compress?: boolean): number;
  pause(): void;
  resume(): void;
  data: DesktopWsData;
}

/**
 * How long a desktop socket that stopped draining may pin its VNC pipe before the
 * stream is torn down (`wsDesktopSend` below). A slow thumbnail reader throttles the
 * pipe read (backpressure); a dead one never drains, so past this bound the child is
 * killed instead of holding a streaming slot and its fds for the socket's life.
 */
export const DESKTOP_STALL_MS = 30_000;

/**
 * How long a terminal socket that stopped draining may pin its PTY/pipe output
 * before the stream is torn down (`termStall` below): backpressure pauses the
 * socket's reading, so a dead reader would otherwise hold the streaming slot,
 * the process group and its fds for the socket's whole life — no timeout bounds
 * a terminal's output the way the collector stall watchdog and `DESKTOP_STALL_MS`
 * bound theirs. The timer sits on the socket's data (`TermData.stallTimer` in
 * `server.ts`); `drain`, `close`, the exited handler and `stopAll` clear it.
 */
export const TERM_STALL_MS = 30_000;

/** The stall-timer holder's slice (`TermData` in `server.ts` satisfies it structurally). */
export interface TermStallData {
  stallTimer?: ReturnType<typeof setTimeout> | null;
}

/**
 * One backpressured terminal send (`sendBinary` returned -1): pause the socket
 * and arm the stall bound, once per stall — repeated full sends while paused
 * neither stack timers nor reset the deadline, so a reader that never drains
 * still tears down at `TERM_STALL_MS` from the first refusal. `onStall` (kill
 * the group, close the socket) runs only if no `drain` cleared the timer first.
 * `ms` is a test seam for the bound; production passes `TERM_STALL_MS`.
 */
export function termStall(d: TermStallData, pause: () => void, onStall: () => void, ms: number = TERM_STALL_MS): void {
  pause();
  if (d.stallTimer) return;
  d.stallTimer = setTimeout(() => {
    d.stallTimer = null;
    onStall();
  }, ms);
}

/** Clear a terminal stall timer armed by `termStall` (`drain`/`close`/exited/`stopAll`); a no-op when none is armed. */
export function clearTermStall(d: TermStallData): void {
  if (d.stallTimer) { clearTimeout(d.stallTimer); d.stallTimer = null; }
}

/**
 * Bun’s `sendBinary` returns queued bytes or -1 when full (transport drops the frame).
 * Continuing to read VNC would silently lose unbounded frames on a slow or dead socket that
 * appears healthy. Pause reads to backpressure the child through the kernel pipe. A stall
 * timer tears down non-draining readers to free stream slots and descriptors. Queue waiters
 * FIFO in `ws.data` (`d.resumeDesktop`). Overwriting a waiter would strand it until its
 * timer killed a healthy stream. Both `drain` and `close` release all waiters so no pending
 * resolves or timers survive closure.
 */
export function wsDesktopSend(ws: DesktopWs, data: Uint8Array, onStall: () => void, now?: () => number): Promise<void> {
  const d = ws.data;
  if (ws.readyState !== WebSocket.OPEN) return Promise.resolve();
  let queued: number;
  try {
    queued = ws.sendBinary(data);
  } catch (e) {
    // A throwing send is the same dead-reader fact as a stall (the peer is gone
    // or its buffer is wedged): tear down through the stall path instead of
    // resolving as delivered, which would loop-read frames into a dead socket
    // while the stream reads healthy.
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
      clearTimeout(timer);
      unpark();
      // The pause above stopped socket *reading* (client input); without this the
      // drain that resolved us leaves the socket paused for the session's life,
      // silently dropping every later RFB input frame while display continues.
      try { ws.resume(); } catch { /* already closing */ }
      resolve();
    };
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      unpark();
      onStall();
      resolve();
    }, DESKTOP_STALL_MS);
    d.resumeDesktop ??= [];
    d.resumeDesktop.push(finish);
    ws.pause();
  });
}
