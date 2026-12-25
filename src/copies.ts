/**
 * Launch copies: one validated launch argv run N times without a terminal, a few at a time.
 * Each copy is its own `sortie -o json ... --detach`, so one failure never stops the others.
 */
import { durationMsOf, monoClock, wallClock } from "./clock.ts";
import { LaunchError } from "./launcherror.ts";
import { errFields, logLine } from "./log.ts";
import type { LogField } from "./logtypes.ts";
import { ridField } from "./requestctx.ts";
import { redactDeep, redactedTail } from "./redact.ts";
import { sortieJSON, type SortieConfig, type SortieResult } from "./sortie.ts";
import { lastLines } from "./text.ts";

const MAX_COPIES = 20;

/** The number of copies: a whole number from 1 to `MAX_COPIES`, or a `LaunchError`. */
export function copyCount(v: unknown): number {
  if (typeof v !== "number" || !Number.isInteger(v) || v < 1 || v > MAX_COPIES) throw new LaunchError(`Machines must be a whole number from 1 to ${MAX_COPIES}`);
  return v;
}

/** `argv` with `--detach` after the command (argv[0]), as options precede the profile. */
export function detachedArgv(argv: string[]): string[] {
  if (argv.length === 0) throw new LaunchError("launch argv must name a command");
  return [...argv.slice(0, 1), "--detach", ...argv.slice(1)];
}

/** Runs one copy; `argv` is that of `launchArgv`. A copy that throws is reported as its own failed result, so it never fails the batch. An abort (SIGTERM) lets `sortie` end the launch itself: killed, it would leave behind the machine it had requested, and its deploy key. */
export async function launchCopy(cfg: SortieConfig, argv: string[], cwd: string, i: number, opts?: { signal: AbortSignal; timeoutMs: number }): Promise<SortieResult> {
  const detached = detachedArgv(argv);
  const now = monoClock(cfg);
  const ts = wallClock(cfg);
  const started = now();
  const rid = ridField();
  const failLog = (kind: string, exitCode: number, extra: Record<string, LogField>): void =>
    logLine("warn", "launch copy failed", { ...rid, copy: i, cmd: detached[0] ?? null, kind, exitCode, durationMs: durationMsOf(now(), started), ...extra }, undefined, ts);
  try {
    const r = await sortieJSON(cfg, detached, cwd, { ...opts, abortWith: "SIGTERM" });
    // `cancelled` is an abort at shutdown, no failure of the copy.
    if (!r.ok && r.kind !== "usage" && r.kind !== "cancelled") {
      failLog(r.kind, r.exitCode, { error: lastLines(redactedTail(r.message, 1000), 1) || null });
    }
    // The page shows this remote text: a credential that sortie printed must not reach the browser.
    if (r.ok) return { ...r, data: redactDeep(r.data) };
    return { ...r, message: redactDeep(r.message) as string };
  } catch (e) {
    // The page gets this text; the detail, which names the binary's path, goes to the log only.
    const message = "cannot run sortie";
    failLog("spawn", -1, errFields(e));
    return { ok: false, kind: "spawn", message, exitCode: -1 } satisfies SortieResult;
  }
}
