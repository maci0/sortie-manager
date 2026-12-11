import type { Subprocess } from "bun";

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
    proc.kill("SIGKILL");
  }
}

/** How long to wait for a pipe to close after its child exited, before the collect settles without it. */
const PIPE_GRACE_MS = 1_000;

/**
 * Runs one child to completion, collecting its stdout and stderr.
 * Both streams are read concurrently and capped at `maxBytes` each: output past the
 * cap is dropped, never buffered, so a child cannot grow the server's memory.
 *
 * A child can exit while a grandchild (the ssh under `sortie ssh`) still holds its
 * pipes, and the pipes then stay open until that grandchild exits: the collect waits
 * only a short grace for them, then kills the child's whole process group (the child
 * runs detached, its own group leader) and settles with what was read — the group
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
  const read = async (stream: ReadableStream<Uint8Array> | null, cap: number): Promise<string> => {
    if (!stream) return "";
    const reader = stream.getReader();
    const decoder = new TextDecoder("utf-8"); // explicit: sortie/ssh output is UTF-8; invalid bytes become U+FFFD
    let text = "";
    let kept = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (kept < cap) {
          const take = Math.min(value.byteLength, cap - kept);
          // The cap cuts bytes, not characters: decoding a part keeps a cut sequence whole.
          text += decoder.decode(value.subarray(0, take), { stream: true });
          kept += take;
        }
        // Past the cap the stream is still drained, so the child never blocks on a full pipe.
      }
    } catch {
      // A failed read ends collection; what was kept is the answer.
    }
    text += decoder.decode();
    return text;
  };

  const outP = read(proc.stdout, opts.maxBytes);
  const errP = read(proc.stderr, opts.maxBytes);
  let settle!: (v: { out: string; err: string }) => void;
  const settled = new Promise<{ out: string; err: string }>((res) => (settle = res));
  let pipesDone = false;
  void Promise.all([outP, errP]).then(([out, err]) => {
    pipesDone = true;
    settle({ out, err });
  });

  let timedOut = false;
  const timers: ReturnType<typeof setTimeout>[] = [];
  const later = (ms: number, fn: () => void) => timers.push(setTimeout(fn, ms));
  const settleOnGrace = () =>
    later(PIPE_GRACE_MS, () => {
      if (pipesDone) return;
      killGroup(proc); // closing the pipes is the point; the reads then finish with what they kept
      later(PIPE_GRACE_MS, () => {
        if (!pipesDone) settle({ out: "", err: "" });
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
  }
}
