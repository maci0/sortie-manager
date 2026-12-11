import type { Subprocess } from "bun";

/**
 * Runs `run` for 0..count-1, at most `parallel` at once; results keep index order.
 * On the first failure no new item starts and running items settle before that
 * failure throws, so no item is still launching after the caller has been told
 * the batch failed. The concurrency primitive both launch copies and probe
 * fan-out share; lives here (process work) rather than with one caller's policy.
 */
export async function bounded<T>(count: number, parallel: number, run: (i: number) => Promise<T>): Promise<T[]> {
  // A count or parallelism that is not a positive integer could never settle or would run unbounded:
  // `parallel: 0` starts no worker and the batch hangs forever, `parallel: Infinity` starts `count`
  // workers, and a fractional count truncates differently in the worker loop and the result length.
  if (!Number.isInteger(count) || count < 0) throw new Error(`count must be a non-negative integer, got ${count}`);
  if (!Number.isInteger(parallel) || parallel < 1) throw new Error(`parallel must be a positive integer, got ${parallel}`);
  const out: T[] = [];
  let next = 0;
  let failure: unknown;
  let failed = false;
  await Promise.all(
    Array.from({ length: Math.min(parallel, count) }, async () => {
      for (;;) {
        if (failed) return;
        const i = next++;
        if (i >= count) return;
        try {
          out[i] = await run(i);
        } catch (e) {
          if (!failed) {
            failed = true;
            failure = e;
          }
          return;
        }
      }
    }),
  );
  if (failed) throw failure;
  return out;
}

/** Spawn options for a child whose process group must be killable as one unit. */
export const GROUP_SPAWN = { detached: true } as const;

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

/**
 * Length of the prefix of `chunk[0..take)` that ends on a complete UTF-8 sequence, so the
 * cap never manufactures a U+FFFD: a sequence cut by the cap is dropped whole, like the
 * output past it. Only an incomplete tail is held back (at most 3 bytes); invalid bytes
 * decode to U+FFFD through the streaming decoder as before. Scans back over continuation
 * bytes to the lead byte and checks its expected length.
 */
function completePrefixLen(chunk: Uint8Array, take: number): number {
  let end = take;
  while (end > 0) {
    const last = chunk[end - 1]!;
    if (last < 0x80) return end; // ASCII: complete
    if (last >= 0xc2) return end - 1; // Lead byte at the end: its sequence is cut.
    // Continuation byte: walk back to its lead byte (bounded by the 4-byte max sequence).
    let i = end - 1;
    while (i > 0 && (chunk[i]! & 0xc0) === 0x80 && end - i < 4) i--;
    const b = chunk[i]!;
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
 * A child can exit while a grandchild (the ssh under `sortie ssh`) still holds its
 * pipes, and the pipes then stay open until that grandchild exits: the collect waits
 * only a short grace for them, then kills the child's whole process group (the child
 * runs detached, its own group leader) and settles with what was read. The group
 * kill closes the pipes, and anything still arriving in that window is kept.
 * `timeoutMs` bounds the whole run the same way: at the deadline the group is killed
 * and the collect settles once the child has exited, or on the same grace.
 * `timedOut` reports a deadline kill, so callers can name it instead of trusting the
 * exit code (`-1`, or 137 from the kill itself).
 */
export async function collectOutput(
  proc: Subprocess<"ignore", "pipe", "pipe">,
  opts: { timeoutMs?: number; maxBytes: number },
): Promise<{ out: string; err: string; code: number; timedOut: boolean }> {
  // Each reader owns its kept text, so a grace-expiry settle can return what was
  // read instead of discarding it when a grandchild keeps a pipe open past the kill.
  // Readers are tracked so a grace-settle can cancel them: a reader left pending
  // on a pipe a detached grandchild still holds pins its stream (and the kept
  // text) for the grandchild's lifetime.
  const readers: ReadableStreamDefaultReader<Uint8Array>[] = [];
  const makeReader = (stream: ReadableStream<Uint8Array> | null, cap: number) => {
    const state = { text: "", kept: 0 };
    const decoder = new TextDecoder("utf-8"); // explicit: sortie/ssh output is UTF-8; invalid bytes become U+FFFD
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
            // The cap cuts bytes, not characters: when it falls inside this chunk (or
            // exactly at its end), decode only to the last complete UTF-8 sequence, so a
            // cut sequence is dropped whole instead of flushing as a manufactured U+FFFD.
            // Mid-stream chunk boundaries keep the streaming decode, which holds an
            // incomplete sequence for the next chunk.
            const n = state.kept + take >= cap ? completePrefixLen(value, take) : take;
            state.text += decoder.decode(value.subarray(0, n), { stream: true });
            state.kept += take;
          }
          // Past the cap the stream is still drained, so the child never blocks on a full pipe.
        }
      } catch {
        // A failed read ends collection; what was kept is the answer.
      } finally {
        const at = readers.indexOf(reader);
        if (at >= 0) readers.splice(at, 1);
        try {
          reader.releaseLock();
        } catch {
          // Already released or cancelled: nothing to give back.
        }
      }
      // Flush a genuinely truncated tail (child died mid-sequence) as U+FFFD; at the cap
      // the held bytes are the cut sequence dropped above, so they never flush.
      if (state.kept < cap) state.text += decoder.decode();
    };
    const snapshot = (): string => state.text;
    return { run, snapshot };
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
    settle({ out: outR.snapshot(), err: errR.snapshot() });
  });

  let timedOut = false;
  const timers: ReturnType<typeof setTimeout>[] = [];
  const later = (ms: number, fn: () => void) => timers.push(setTimeout(fn, ms));
  const settleOnGrace = () =>
    later(PIPE_GRACE_MS, () => {
      if (pipesDone) return;
      killGroup(proc); // closing the pipes is the point; the reads then finish with what they kept
      later(PIPE_GRACE_MS, () => {
        if (!pipesDone) settle({ out: outR.snapshot(), err: errR.snapshot() });
      });
    });

  if (opts.timeoutMs !== undefined) {
    later(opts.timeoutMs, () => {
      timedOut = true;
      killGroup(proc);
      settleOnGrace();
    });
  }
  void proc.exited.then(() => {
    if (!pipesDone) settleOnGrace();
  });

  try {
    const [{ out, err }] = await Promise.all([settled, proc.exited.then(() => null)]);
    return { out, err, code: proc.exitCode ?? -1, timedOut };
  } finally {
    for (const t of timers) clearTimeout(t);
    for (const reader of [...readers]) void reader.cancel().catch(() => {});
  }
}
