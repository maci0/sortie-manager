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

/** The slice of a Bun WebSocket `wsDesktopSend` drives: send/pause/resume plus its data. */
export interface DesktopWs {
  readyState: number;
  sendBinary(data: Uint8Array): number;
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
 * One desktop frame onto its socket, with backpressure: Bun's `sendBinary` returns
 * the queued byte count, or -1 once its send buffer is full (the frame is dropped by
 * the transport, never queued). Dropping here would silently discard every frame past
 * the buffer while the read loop keeps pulling from the VNC pipe, so a slow or dead
 * thumbnail reader pins unbounded loss behind a socket that reads as healthy.
 * Pausing stops the producer at the pipe (kernel backpressure on the child), `drain`
 * resumes it, and the stall timer bounds a reader that never drains at all — torn
 * down instead of holding a streaming slot and its fds forever. Waiters park in a
 * FIFO queue on the socket's `ws.data` (`d.resumeDesktop`): a second stalled send
 * must never overwrite the first waiter's slot, or the drain would release only the
 * newest send and the earlier one would hang until its stall timer tore down a
 * healthy stream. `drain` releases every parked waiter; `close` does the same, so
 * no dangling resolve (or live stall timer) survives a socket close.
 */
export function wsDesktopSend(ws: DesktopWs, data: Uint8Array, onStall: () => void): Promise<void> {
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
    logLine("warn", "desktop socket send failed, ending stream", { ...ridField(), id: d.id, ...errFields(e) });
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
    (d.resumeDesktop ??= []).push(finish);
    ws.pause();
  });
}
