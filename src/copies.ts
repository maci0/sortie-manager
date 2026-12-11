/**
 * Launch copies: one validated launch argv run N times without a terminal, a few at a time.
 * Each copy is its own `sortie -o json ... --detach`, so one failure never stops the others.
 */
import type { Config } from "./config.ts";
import { LaunchError } from "./launch.ts";
import { errFields, logLine } from "./log.ts";
import { sortieJSON, type SortieResult } from "./sortie.ts";
import { lastLines, tailChars } from "./text.ts";

export const MAX_COPIES = 20;
/** Concurrent starts. Each copy occupies a local sortie process awaiting its backend. */
export const COPIES_PARALLEL = 4;

export function copyCount(v: unknown): number {
  if (typeof v !== "number" || !Number.isInteger(v) || v < 1 || v > MAX_COPIES) throw new LaunchError(`count must be an integer from 1 to ${MAX_COPIES}`);
  return v;
}

/** `argv` with `--detach` inserted after the command (argv[0]); options precede the profile in both forms. */
export function detachedArgv(argv: string[]): string[] {
  return [...argv.slice(0, 1), "--detach", ...argv.slice(1)];
}

/** Runs `run` for 0..count-1, at most `parallel` at once; results keep copy order. On the first failure no new copy starts and running copies settle before that failure throws, so no copy is still launching after the caller has been told the batch failed. */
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

/** `argv` is launchArgv's (command first); every copy gets `--detach` after the command, as `/ws/launch` does. A copy that throws is reported as its own failed result, never as the whole batch failing. */
export function launchCopies(cfg: Config, argv: string[], cwd: string, count: number): Promise<SortieResult[]> {
  const detached = detachedArgv(argv);
  const now = cfg.now ?? (() => performance.now());
  // Log `ts` is an instant: an injected cfg.now reads as one, the production default stays wall.
  const ts = cfg.now ?? (() => Date.now());
  return bounded(count, COPIES_PARALLEL, async (i) => {
    const started = now();
    try {
      const r = await sortieJSON(cfg, detached, cwd);
      if (!r.ok && r.kind !== "usage") {
        const msg = lastLines(r.message, 1);
        logLine("warn", "launch copy failed", {
          copy: i,
          cmd: detached[0] ?? null,
          kind: r.kind,
          exitCode: r.exitCode,
          durationMs: Math.round(now() - started),
          error: tailChars(msg, 1000) || null,
        }, undefined, ts);
      }
      return r;
    } catch (e) {
      const message = `cannot run ${cfg.sortie}: ${e instanceof Error ? e.message : String(e)}`;
      logLine("warn", "launch copy failed", {
        copy: i,
        cmd: detached[0] ?? null,
        kind: "spawn",
        exitCode: -1,
        durationMs: Math.round(now() - started),
        ...errFields(e),
      }, undefined, ts);
      return { ok: false, kind: "spawn", message, exitCode: -1 } satisfies SortieResult;
    }
  });
}
