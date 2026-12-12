/**
 * Launch copies: one validated launch argv run N times without a terminal, a few at a time.
 * Each copy is its own `sortie -o json ... --detach`, so one failure never stops the others.
 */
import { monoClock, wallClock } from "./clock.ts";
import type { Config } from "./config.ts";
import { LaunchError } from "./launch.ts";
import { errFields, logLine, type LogField } from "./log.ts";
import { currentRequestId } from "./requestctx.ts";
import { redactDeep } from "./redact.ts";
import { sortieJSON, type SortieResult } from "./sortie.ts";
import { bounded } from "./concurrency.ts";
import { lastLines, tailChars } from "./text.ts";

const MAX_COPIES = 20;
/** Concurrent starts. Each copy occupies a local sortie process awaiting its backend. */
const COPIES_PARALLEL = 4;

/** Launch `count` as an integer from 1 to `MAX_COPIES` (20), or a `LaunchError` naming the range. */
export function copyCount(v: unknown): number {
  if (typeof v !== "number" || !Number.isInteger(v) || v < 1 || v > MAX_COPIES) throw new LaunchError(`count must be an integer from 1 to ${MAX_COPIES}`);
  return v;
}

/** `argv` with `--detach` inserted after the command (argv[0]); options precede the profile in both forms. An empty argv has no command to detach: refuse it here instead of spawning a bare `--detach` with no `run`/`up`. */
export function detachedArgv(argv: string[]): string[] {
  if (argv.length === 0) throw new LaunchError("launch argv must name a command");
  return [...argv.slice(0, 1), "--detach", ...argv.slice(1)];
}

/** `argv` is launchArgv's (command first); every copy gets `--detach` after the command, as `/ws/launch` does. A copy that throws is reported as its own failed result, never as the whole batch failing. Rid and registry come from the ALS request context (`enterRequest`), as for every other sortie call. */
export function launchCopies(cfg: Config, argv: string[], cwd: string, count: number): Promise<SortieResult[]> {
  copyCount(count); // the 1..MAX_COPIES rule owns every entry point, not only the HTTP route's copyCount
  return bounded(count, COPIES_PARALLEL, (i) => launchCopy(cfg, argv, cwd, i));
}

export async function launchCopy(cfg: Config, argv: string[], cwd: string, i: number, opts?: { signal: AbortSignal; timeoutMs: number }): Promise<SortieResult> {
  const detached = detachedArgv(argv);
  const now = monoClock(cfg);
  const ts = wallClock(cfg);
  const started = now();
  const rid = currentRequestId();
  const ridField: Record<string, LogField> = rid !== null && rid !== "" ? { rid } : {};
  const failLog = (kind: string, exitCode: number, extra: Record<string, LogField>): void =>
    logLine("warn", "launch copy failed", { ...ridField, copy: i, cmd: detached[0] ?? null, kind, exitCode, durationMs: Math.round(now() - started), ...extra }, undefined, ts);
  try {
    const r = await sortieJSON(cfg, detached, cwd, opts && { ...opts, maxBytes: 8192 });
    // `cancelled` is a shutdown abort, not a copy failure (see logSortieFailure).
    if (!r.ok && r.kind !== "usage" && r.kind !== "cancelled") {
      failLog(r.kind, r.exitCode, { error: tailChars(lastLines(r.message, 1), 1000) || null });
    }
    // The copy result is displayed remote text like every other line redact cleans
    // (probes, journal, doctor): a credential sortie printed rides neither to the
    // browser (the data/message below) nor past the logLine redaction on failure.
    if (r.ok) return { ...r, data: redactDeep(r.data) };
    return { ...r, message: redactDeep(r.message) as string };
  } catch (e) {
    // The failure detail names the binary path (`posix_spawn '<path>'`); the page sees the bare form, the log keeps the detail via errFields below.
    const message = "cannot run sortie";
    failLog("spawn", -1, errFields(e));
    return { ok: false, kind: "spawn", message, exitCode: -1 } satisfies SortieResult;
  }
}
