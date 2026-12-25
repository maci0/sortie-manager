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

/** Cancel `reader` and release its lock once the cancel settles, so a failed cancel cannot keep the stream locked for its life. A rejection means the stream had already ended, the usual case in a teardown, and a current reader's real failure surfaces in its read loop: so it stays silent unless the caller passes `onError`. */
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
    // A synchronous throw (a locked, then closed reader) means the same as a rejection.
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

/** Write `data` to a pipe stdin and flush, reporting sync throws or async rejections through `onError`. */
export function writePipe(
  stdin: { write(data: string | Uint8Array): number | Promise<number>; flush(): number | Promise<number> },
  data: string | Uint8Array,
  onError: (e: unknown) => void,
): void {
  try {
    const wrote = stdin.write(data);
    if (typeof wrote !== "number") void wrote.catch(onError);
    const flushed = stdin.flush();
    if (typeof flushed !== "number") void flushed.catch(onError);
  } catch (e) {
    onError(e);
  }
}

/** Pump a ReadableStream to `onChunk` until EOF, `false`, cancel, or error; returns `cancel()` to tear down pending reads. */
export function pumpStream(
  stream: ReadableStream<Uint8Array>,
  onChunk: (chunk: Uint8Array) => boolean | void | Promise<boolean | void>,
  onError: (e: unknown) => void,
): () => void {
  const reader = stream.getReader();
  void (async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const r = onChunk(value);
        if (r === false || (r !== undefined && r !== true && (await r) === false)) break;
      }
    } catch (e) {
      onError(e);
    } finally {
      releaseReader(reader);
    }
  })();
  return () => cancelReader(reader);
}

/** Wait for a child's `exited` promise, falling back to `proc.exitCode ?? -1` if it rejects. */
export function awaitExit(
  proc: { exited: Promise<number>; exitCode: number | null },
  onReject: (e: unknown) => void,
): Promise<number> {
  return proc.exited.then(
    (code) => code,
    (e: unknown) => {
      onReject(e);
      return proc.exitCode ?? -1;
    },
  );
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
    // The group is already gone, usually because the child has exited. Bun may still
    // raise on killing the child, and a timer firing after exit must not crash the server.
    try {
      proc.kill(signal);
    } catch {
      // already dead
    }
  }
}

/** How long to wait for a pipe to close after its child exited, before the collect settles without it. */
const PIPE_GRACE_MS = 1_000;

/**
 * Length of the prefix of `chunk[0..take)` that ends on a complete UTF-8 sequence. A sequence
 * cut by the cap is dropped whole (at most 3 bytes), like the output past it, instead of
 * decoding to a U+FFFD the child never wrote. Invalid bytes stay and decode to U+FFFD.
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
 * After the child exits, a grandchild (ssh under `sortie ssh`) can hold the pipes open.
 * Reading goes on for a short grace period; then the child's process group is killed to
 * close them, and the call settles with all bytes read. `timeoutMs` bounds the whole run:
 * at the deadline the group is killed, and the call settles on the child's exit or the same
 * grace limit. `timedOut` identifies a deadline kill, whose exit code may be `-1` or 137.
 */
export async function collectOutput(
  proc: Pick<Subprocess<"ignore", "pipe", "pipe">, "pid" | "kill" | "stdout" | "stderr" | "exited" | "exitCode">,
  opts: { timeoutMs?: number; maxBytes: number; timers?: CollectTimers },
): Promise<{ out: string; err: string; code: number; timedOut: boolean }> {
  const timersImpl = opts.timers ?? REAL_TIMERS;
  // Each reader owns its kept text, so the call can return what was read when a detached
  // grandchild keeps a pipe open past the kill. Such a reader is still pending then: it is
  // cancelled at the end, or it would hold its stream and text for the grandchild's lifetime.
  const readers: ReadableStreamDefaultReader<Uint8Array>[] = [];
  const makeReader = (stream: ReadableStream<Uint8Array> | null, cap: number) => {
    let kept = 0;
    let ended = false;
    let decoded: string | null = null;
    // Raw bytes, at most `cap`: decoding once at EOF or cap avoids holding both the raw
    // chunks and a growing UTF-16 string in memory during large reads. A sequence spanning
    // chunks decodes whole, and a sequence cut by the cap drops whole instead of emitting U+FFFD.
    const keptChunks: Uint8Array[] = [];
    const decode = (flush: boolean): string => {
      if (decoded !== null) return decoded;
      if (keptChunks.length === 0) return "";
      const joined = keptChunks.length === 1 ? defined(keptChunks[0]) : new Uint8Array(Bun.concatArrayBuffers(keptChunks));
      const decoder = new TextDecoder("utf-8"); // explicit: sortie/ssh output is UTF-8; invalid bytes become U+FFFD
      if (kept >= cap) {
        const n = completePrefixLen(joined, joined.byteLength);
        return decoder.decode(joined.subarray(0, n));
      }
      return decoder.decode(joined, { stream: !flush });
    };
    const finalize = (): void => {
      if (decoded !== null) return;
      decoded = decode(true);
      keptChunks.length = 0;
    };
    const run = async (): Promise<void> => {
      if (!stream) { ended = true; finalize(); return; }
      const reader = stream.getReader();
      readers.push(reader);
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (kept < cap) {
            const take = Math.min(value.byteLength, cap - kept);
            keptChunks.push(take < value.byteLength ? value.slice(0, take) : value.subarray(0, take));
            kept += take;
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
      // the cut sequence is dropped above, so it never flushes.
      ended = true;
      finalize();
    };
    return { run, text: () => (decoded !== null ? decoded : decode(ended)) };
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
  // Arm in `MAX_TIMER_MS` chunks: the runtime clamps a longer timer to 1 ms, which times out
  // a healthy child at once (a 3e9 ms deadline fired before `echo`).
  const later = (ms: number, fn: () => void): void => {
    // A non-finite or negative wait gets the same 1 ms clamp. It names no deadline, so none
    // is armed and the child settles on its exit and pipes.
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
  // `exited` can reject (a wait failure). Treat that as an exit, with `exitCode` null read
  // as -1 below: the callers (`sortieJSON`, `sshProbe`) promise never to throw, and a
  // rejection would lose the output already read.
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
 * teardown read failure stays silent. Call `cancel()` when the stream stops: a grandchild that
 * survives the group kill can hold the stderr pipe, and the pending read would keep this closure.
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
  const decoder = new TextDecoder("utf-8");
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
      // Flush a sequence cut by EOF (the child died mid-character) as U+FFFD, as
      // `collectOutput` does: the decoder still holds those bytes for a next chunk.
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
