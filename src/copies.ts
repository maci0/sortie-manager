/**
 * Launch copies: one validated launch argv run N times without a terminal, a few at a time.
 * Each copy is its own `sortie -o json ... --detach`, so one failure never stops the others.
 */
import type { Config } from "./config.ts";
import { LaunchError } from "./launch.ts";
import { currentRequestId, errFields, logLine, type LogField } from "./log.ts";
import { sortieJSON, type SortieResult } from "./sortie.ts";
import { bounded } from "./spawn.ts";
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

/** `argv` is launchArgv's (command first); every copy gets `--detach` after the command, as `/ws/launch` does. A copy that throws is reported as its own failed result, never as the whole batch failing. */
export function launchCopies(cfg: Config, argv: string[], cwd: string, count: number, opts?: { rid?: string; metrics?: { sortieEnd(kind: string, outcome: string, seconds: number): void } }): Promise<SortieResult[]> {
  const detached = detachedArgv(argv);
  const now = cfg.now ?? (() => performance.now());
  const ts = cfg.now ?? (() => Date.now());
  return bounded(count, COPIES_PARALLEL, async (i) => {
    const started = now();
    // The bound request id (log.ts), when this batch runs inside one: every copy's failure line
    // pivots on the launch response's `x-request-id`. Null outside a request (tests).
    const rid = currentRequestId();
    const ridField: Record<string, LogField> = rid !== null ? { rid } : {};
    try {
      const r = await sortieJSON(cfg, detached, cwd, { ...(opts?.rid ? { rid: opts.rid } : {}), ...(opts?.metrics ? { metrics: opts.metrics } : {}) });
      if (!r.ok && r.kind !== "usage") {
        const msg = lastLines(r.message, 1);
        logLine("warn", "launch copy failed", {
          ...ridField,
          ...(opts?.rid ? { rid: opts.rid } : {}),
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
        ...ridField,
        ...(opts?.rid ? { rid: opts.rid } : {}),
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
