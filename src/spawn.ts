import { defined } from "../defined.ts";
import type { Subprocess } from "bun";
import { tailChars } from "./text.ts";

/** Spawn options for a child whose process group must be killable as one unit. */
export const GROUP_SPAWN = { detached: true } as const;

/** Stderr tail retained in memory for a stream's exit report. */
export const STDERR_KEEP = 2048;

/** Release a stream reader's lock, swallowing an already-released lock. */
export function releaseReader(reader: { releaseLock(): void }): void {
  try { reader.releaseLock(); } catch { /* already released */ }
}

/** End a child's stdin, swallowing an already-closed pipe. */
export function endStdin(proc: { stdin: { end(): void } }): void {
  try { proc.stdin.end(); } catch { /* already closed */ }
}

/**
 * Kill a spawned child's whole process group (it runs detached, as its own group
 * leader), so grandchildren it spawned die with it instead of outliving their
 * pipes and holding sockets or workspaces open. Falls back to killing the child
 * alone when the group is already gone. Process-group signalling is POSIX; the
 * server runs on Linux and macOS.
 */
export function killGroup(proc: { pid: number; kill(signal?: "SIGKILL"): void }): void {
  try {
    process.kill(-proc.pid, "SIGKILL");
  } catch {
    // The group is already gone (the common case once the child has exited):
    // killing the lone child then is a no-op error Bun may still raise,
    // and a timer firing after exit must not crash the server.
    try {
      proc.kill("SIGKILL");
    } catch {
      // already dead
    }
  }
}

/** How long to wait for a pipe to close after its child exited, before the collect settles without it. */
const PIPE_GRACE_MS = 1_000;

/** Largest delay one JS timer can arm: past signed 32-bit ms the runtime clamps to 1 ms, so a longer wait is armed in chunks (see `later` in `collectOutput`). */
export const MAX_TIMER_MS = 2_147_483_647;

/**
 * Length of the prefix of `chunk[0..take)` that ends on a complete UTF-8 sequence, so the
 * cap never manufactures a U+FFFD: a sequence cut by the cap is dropped whole, like the
 * output past it. Only an incomplete tail is held back (at most 3 bytes); invalid bytes
 * decode to U+FFFD through the streaming decoder as before. Scans back over continuation
 * bytes to the lead byte and checks its expected length.
 */
/** Timer seam for `collectOutput`: production is the real timers; a seeded test substitutes its own, so timeout and grace fire off simulated time. Carried on `Config.timers` (`src/config.ts`) so `sortieJSON`/ssh probes fire their deadlines off the same simulated queue a replay drives. */
export interface CollectTimers {
  setTimeout: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeout: (timer: ReturnType<typeof setTimeout>) => void;
  /** Optional repeating timer: production real intervals; a seeded queue may omit it (heartbeats then re-arm through `setTimeout`, same cadence, so one queue drives both). */
  setInterval?: (fn: () => void, ms: number) => ReturnType<typeof setInterval>;
  clearInterval?: (timer: ReturnType<typeof setInterval>) => void;
}
/** Production timers for `CollectTimers`. */
const realTimers: CollectTimers = { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (t) => clearTimeout(t), setInterval: (fn, ms) => setInterval(fn, ms), clearInterval: (t) => clearInterval(t) };
/** The production timer queue, for modules with no `Config` in reach (defaults mirror `cfg.timers ?? realTimers` at every site). */
export const REAL_TIMERS: CollectTimers = realTimers;

/**
 * A repeating heartbeat over one timer seam, for fakes that model only
 * `setTimeout`/`clearTimeout` (the committed simulated queues): native
 * `setInterval` where the seam carries it, else a self-re-arming timeout
 * at the same cadence. The returned disarmer clears through the same seam
 * the arm used, so a drain/close/stop settles it on either path.
 */
export function everyMs(timers: CollectTimers, fn: () => void, ms: number): () => void {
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
function completePrefixLen(chunk: Uint8Array, take: number): number {
  const end = take;
  while (end > 0) {
    const last = defined(chunk[end - 1]);
    if (last < 0x80) return end; // ASCII: complete
    if (last >= 0xc2) return end - 1; // Lead byte at the end: its sequence is cut.
    // Continuation byte: walk back to its lead byte (bounded by the 4-byte max sequence).
    let i = end - 1;
    while (i > 0 && (defined(chunk[i]) & 0xc0) === 0x80 && end - i < 4) i--;
    const b = defined(chunk[i]);
    if ((b & 0xc0) !== 0x80 && b >= 0xc2) {
      const need = b >= 0xf0 ? 4 : b >= 0xe0 ? 3 : 2;
      return end - i >= need ? end : i;
    }
    return end; // Invalid bytes: let the decoder replace them, do not drop content.
  }
  return end;
}

/**
 * Runs one child to completion, collecting its stdout and stderr.
 * Both streams are read concurrently and capped at `maxBytes` each: output past the
 * cap is dropped, never buffered, so a child cannot grow the server's memory.
 *
 * After child exit, a grandchild (ssh under `sortie ssh`) can hold pipes open until it
 * exits. Collect through a short grace period, then kill the detached child’s process group
 * to close pipes and settle with all bytes read. `timeoutMs` bounds the whole run. At
 * deadline kill the group and settle on child exit or the same grace limit. Check `timedOut`
 * to identify deadline kills regardless of exit code (`-1` or 137 from the kill).
 */
export async function collectOutput(
  proc: Pick<Subprocess<"ignore", "pipe", "pipe">, "pid" | "kill" | "stdout" | "stderr" | "exited" | "exitCode">,
  opts: { timeoutMs?: number; maxBytes: number; timers?: CollectTimers },
): Promise<{ out: string; err: string; code: number; timedOut: boolean }> {
  const timersImpl = opts.timers ?? realTimers;
  // Each reader owns its kept text, so a grace-expiry settle can return what was
  // read instead of discarding it when a grandchild keeps a pipe open past the kill.
  // Readers are tracked so a grace-settle can cancel them: a reader left pending
  // on a pipe a detached grandchild still holds pins its stream (and the kept
  // text) for the grandchild's lifetime.
  const readers: ReadableStreamDefaultReader<Uint8Array>[] = [];
  const makeReader = (stream: ReadableStream<Uint8Array> | null, cap: number) => {
    const state = { text: "", kept: 0 };
    const decoder = new TextDecoder("utf-8"); // explicit: sortie/ssh output is UTF-8; invalid bytes become U+FFFD
    // Kept bytes (at most `cap`) so the cap cut can later be judged on the whole
    // kept prefix: the streaming decoder's held-back bytes span chunk boundaries,
    // so judging only the chunk that reaches the cap manufactures U+FFFDs for a
    // sequence split across chunks. The buffer is bounded by the same cap as the text.
    const keptChunks: Uint8Array[] = [];
    const run = async (): Promise<void> => {
      if (!stream) return;
      const reader = stream.getReader();
      readers.push(reader);
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (state.kept < cap) {
            const take = Math.min(value.byteLength, cap - state.kept);
            const hitsCap = state.kept + take >= cap;
            keptChunks.push(value.subarray(0, take));
            if (hitsCap) {
              // Decode only to the last complete UTF-8 sequence in the kept prefix so a
              // cut sequence is dropped whole instead of flushing as a manufactured U+FFFD.
              // Re-decode the buffered kept bytes from scratch: the live streaming decoder
              // holds a split sequence's prefix and would flush it as one U+FFFD at the cap.
              const joined = new Uint8Array(state.kept + take);
              let off = 0;
              for (const chunk of keptChunks) { joined.set(chunk, off); off += chunk.byteLength; }
              const n = completePrefixLen(joined, joined.byteLength);
              state.text = new TextDecoder("utf-8").decode(joined.subarray(0, n));
            } else {
              state.text += decoder.decode(value.subarray(0, take), { stream: true });
            }
            state.kept += take;
          }
          // Past the cap the stream is still drained, so the child never blocks on a full pipe.
        }
      } catch {
        // A failed read ends collection; what was kept is the answer.
      } finally {
        const at = readers.indexOf(reader);
        if (at >= 0) readers.splice(at, 1);
        releaseReader(reader);
      }
      // Flush a genuinely truncated tail (child died mid-sequence) as U+FFFD; at the cap
      // the held bytes are the cut sequence dropped above, so they never flush.
      if (state.kept < cap) state.text += decoder.decode();
    };
    return { run, text: () => state.text };
  };

  const outR = makeReader(proc.stdout, opts.maxBytes);
  const errR = makeReader(proc.stderr, opts.maxBytes);
  const outP = outR.run();
  const errP = errR.run();
  let settle!: (v: { out: string; err: string }) => void;
  const settled = new Promise<{ out: string; err: string }>((res) => (settle = res));
  let pipesDone = false;
  void Promise.all([outP, errP]).then(() => {
    pipesDone = true;
    settle({ out: outR.text(), err: errR.text() });
  });

  let timedOut = false;
  const timers: ReturnType<typeof setTimeout>[] = [];
  // Arm in `MAX_TIMER_MS` chunks: one timer past signed 32-bit ms is clamped by the runtime
  // to 1 ms, timing out a healthy child at once (a 3e9 ms deadline fired before `echo`).
  // A wait at or under the ceiling arms exactly as before, fake queues included.
  const later = (ms: number, fn: () => void): void => {
    const arm = (left: number) => timers.push(timersImpl.setTimeout(left > MAX_TIMER_MS ? () => arm(left - MAX_TIMER_MS) : fn, Math.min(left, MAX_TIMER_MS)));
    arm(ms);
  };
  const settleOnGrace = () =>
    later(PIPE_GRACE_MS, () => {
      if (pipesDone) return;
      killGroup(proc); // closing the pipes is the point; the reads then finish with what they kept
      later(PIPE_GRACE_MS, () => {
        if (!pipesDone) settle({ out: outR.text(), err: errR.text() });
      });
    });

  if (opts.timeoutMs !== undefined) {
    later(opts.timeoutMs, () => {
      timedOut = true;
      killGroup(proc);
      settleOnGrace();
    });
  }
  // `exited` is a promise a child runtime can reject (a wait failure); treat its
  // rejection like its resolution — the settle below reads `exitCode` (null → -1)
  // — instead of letting it reject `collectOutput`, whose callers (`sortieJSON`,
  // `sshProbe`) document a never-throw result contract and would lose the kept
  // pipe output to an unhandled rejection.
  const exitedSettled: Promise<null> = proc.exited.then(() => null, () => null);
  void exitedSettled.then(() => {
    if (!pipesDone) settleOnGrace();
  });

  try {
    const [{ out, err }] = await Promise.all([settled, exitedSettled]);
    return { out, err, code: proc.exitCode ?? -1, timedOut };
  } finally {
    for (const t of timers) timersImpl.clearTimeout(t);
    for (const reader of [...readers]) void reader.cancel().catch(() => {});
  }
}

/**
 * Drain a stream's stderr into a bounded tail, returning a getter for the accumulated
 * text and a `cancel()` that releases the reader. `onError` fires only while the stream
 * is still current (`isCurrent`), so a teardown read failure stays silent. Cancelling
 * matters: a plain `for await` would stay pending on a grandchild holding the stderr
 * pipe after the stream was stopped and its group killed, pinning the closure.
 */
export function drainStderr(
  stream: ReadableStream<Uint8Array>,
  isCurrent: () => boolean,
  onError: (e: unknown) => void,
): { text(): string; cancel(): void } {
  let stderr = "";
  const reader = stream.getReader();
  const decoder = new TextDecoder("utf-8"); // explicit like collectOutput above: child stderr is UTF-8, invalid bytes become U+FFFD
  void (async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        stderr = tailChars(stderr + decoder.decode(value, { stream: true }), STDERR_KEEP);
      }
    } catch (e) {
      if (isCurrent()) onError(e);
    } finally {
      // Flush a sequence truncated by EOF (the child died mid-character) as U+FFFD, as
      // `collectOutput` does: the streaming decode holds those bytes for a next chunk
      // that never comes, so without this the tail silently misses its last character
      // instead of naming the torn write.
      stderr = tailChars(stderr + decoder.decode(), STDERR_KEEP);
      releaseReader(reader);
    }
  })();
  return {
    text: () => stderr,
    cancel: () => { void reader.cancel().catch(() => {}); },
  };
}
