import { defined } from "../defined.ts";
import type { Subprocess } from "bun";
import { MAX_TIMER_MS, REAL_TIMERS, type CollectTimers } from "./timers.ts";
import { REDACT_MARGIN, redactedTail } from "./redact.ts";

/** Spawn options for a child whose process group must be killable as one unit. */
export const GROUP_SPAWN = { detached: true } as const;

/** Stderr tail retained in memory for a stream's exit report. */
export const STDERR_KEEP = 2048;

/** Release a stream reader's lock, swallowing an already-released lock. */
export function releaseReader(reader: { releaseLock(): void }): void {
  try { reader.releaseLock(); } catch { /* already released */ }
}

/** Cancel `reader` and release its lock once the cancel settles, success or rejection alike, so a failed cancel cannot pin the stream locked for its life. A rejection is an already-ended stream (the normal teardown case): a still-current reader's genuine failure still surfaces through its read loop's catch, so this stays silent unless the caller passes `onError` to name it. */
export function cancelReader(reader: { cancel(): Promise<unknown>; releaseLock(): void }, onError?: (e: unknown) => void): void {
  try {
    void Promise.resolve(reader.cancel()).then(
      () => releaseReader(reader),
      (e: unknown) => {
        onError?.(e);
        releaseReader(reader);
      },
    );
  } catch (e) {
    // A synchronous throw (a locked-then-closed reader) is the same already-ended
    // fact as a rejection: free the lock here instead of stranding it.
    onError?.(e);
    releaseReader(reader);
  }
}

/** End a child's stdin, swallowing an already-closed pipe (sync throw or async rejection). */
export function endStdin(proc: { stdin: { end(): number | Promise<number> | void } }): void {
  try {
    const r = proc.stdin.end();
    if (r !== undefined && typeof r !== "number") void r.catch(() => {});
  } catch { /* already closed */ }
}

/**
 * Kill a spawned child's whole process group (it runs detached, as its own group
 * leader), so grandchildren it spawned die with it instead of outliving their
 * pipes and holding sockets or workspaces open. Falls back to killing the child
 * alone when the group is already gone. Process-group signalling is POSIX; the
 * server runs on Linux and macOS. `SIGTERM` is for a child with work to undo first:
 * a launch then removes its machine, which it goes on doing after this process has ended.
 */
export function killGroup(proc: { pid: number; kill(signal?: "SIGKILL" | "SIGTERM"): void }, signal: "SIGKILL" | "SIGTERM" = "SIGKILL"): void {
  try {
    process.kill(-proc.pid, signal);
  } catch {
    // The group is already gone (the common case once the child has exited):
    // killing the lone child then is a no-op error Bun may still raise,
    // and a timer firing after exit must not crash the server.
    try {
      proc.kill(signal);
    } catch {
      // already dead
    }
  }
}

/** How long to wait for a pipe to close after its child exited, before the collect settles without it. */
const PIPE_GRACE_MS = 1_000;

/* Timer seam (`CollectTimers`/`REAL_TIMERS`/`MAX_TIMER_MS`/`everyMs`) lives in `src/timers.ts`, so non-spawn modules never import this Bun-subprocess module for a deadline type. */
/**
 * Length of the prefix of `chunk[0..take)` that ends on a complete UTF-8 sequence, so the
 * cap never manufactures a U+FFFD: a sequence cut by the cap is dropped whole, like the
 * output past it. Only an incomplete tail is held back (at most 3 bytes); invalid bytes
 * decode to U+FFFD through the streaming decoder. Scans back over continuation
 * bytes to the lead byte and checks its expected length.
 */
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
  const timersImpl = opts.timers ?? REAL_TIMERS;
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
              const joined = new Uint8Array(Bun.concatArrayBuffers(keptChunks));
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
  const later = (ms: number, fn: () => void): void => {
    // A non-finite, negative or fractional wait names no deadline: NaN/negative arm
    // a 1 ms timer that times out a healthy child at once (the runtime clamp this
    // chunking exists to avoid). Floor a finite wait to whole ms, refuse the rest
    // by never arming (the child then settles on exit/pipes, as a deadline-less call).
    if (!Number.isFinite(ms) || ms < 0) return;
    const arm = (left: number) => timers.push(timersImpl.setTimeout(left > MAX_TIMER_MS ? () => arm(left - MAX_TIMER_MS) : fn, Math.min(Math.floor(left), MAX_TIMER_MS)));
    arm(ms);
  };
  // Resolves when the post-kill grace runs out: past a deadline the child itself may never exit
  // (uninterruptible sleep, or another uid's process behind a setuid wrapper), and waiting on
  // `exited` alone would hold the call, and its caller's probe slot, for good.
  let giveUp!: () => void;
  const abandoned = new Promise<void>((res) => (giveUp = res));
  let exited = false;
  const settleOnGrace = () =>
    later(PIPE_GRACE_MS, () => {
      if (pipesDone && exited) return;
      killGroup(proc); // closing the pipes is the point; the reads then finish with what they kept
      later(PIPE_GRACE_MS, () => {
        if (!pipesDone) settle({ out: outR.text(), err: errR.text() });
        giveUp();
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
    exited = true;
    if (!pipesDone) settleOnGrace();
  });

  try {
    const [{ out, err }] = await Promise.all([settled, Promise.race([exitedSettled, abandoned])]);
    return { out, err, code: proc.exitCode ?? -1, timedOut };
  } finally {
    for (const t of timers) timersImpl.clearTimeout(t);
    for (const reader of [...readers]) cancelReader(reader);
  }
}

/**
 * Raw stderr held for `drainStderr`. One more than `redactedTail` reads, so text that lost its start
 * is always longer than what it takes for whole text.
 */
const STDERR_RAW = STDERR_KEEP + REDACT_MARGIN + 1;

/**
 * Drain a stream's stderr into a bounded tail, returning a getter for its last `STDERR_KEEP`
 * characters and a `cancel()` that releases the reader. The text is redacted here, before the cut:
 * a caller given the cut text could not tell a value whose name the cut dropped. Until the stream
 * has ended, the word still being read is left out, as it may be the start of a value not yet
 * recognizable. `onError` fires only while the stream is still current (`isCurrent`), so a
 * teardown read failure stays silent. Cancelling matters: a plain `for await` would stay
 * pending on a grandchild holding the stderr pipe after the stream was stopped and its group
 * killed, pinning the closure.
 */
export function drainStderr(
  stream: ReadableStream<Uint8Array>,
  isCurrent: () => boolean,
  onError: (e: unknown) => void,
): { text(): string; cancel(): void } {
  let raw = "";
  let ended = false;
  let cancelled = false;
  const reader = stream.getReader();
  const decoder = new TextDecoder("utf-8"); // explicit like collectOutput above: child stderr is UTF-8, invalid bytes become U+FFFD
  void (async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        raw = (raw + decoder.decode(value, { stream: true })).slice(-STDERR_RAW);
      }
      ended = !cancelled;
    } catch (e) {
      if (isCurrent()) onError(e);
    } finally {
      // Flush a sequence truncated by EOF (the child died mid-character) as U+FFFD, as
      // `collectOutput` does: the streaming decode holds those bytes for a next chunk
      // that never comes, so without this the tail silently misses its last character
      // instead of naming the torn write.
      raw = (raw + decoder.decode()).slice(-STDERR_RAW);
      releaseReader(reader);
    }
  })();
  return {
    text: () => {
      const tail = redactedTail(raw, STDERR_KEEP);
      return ended ? tail : tail.slice(0, tail.length - (tail.split(/\s/).at(-1) ?? "").length);
    },
    cancel: () => {
      cancelled = true;
      cancelReader(reader, (e) => { if (isCurrent()) onError(e); });
    },
  };
}
