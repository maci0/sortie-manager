/**
 * The structured-line types, as a leaf: `log.ts` writes lines, `log-search.ts`
 * stores them, and `requestctx.ts` names the capture sink that receives them.
 * Owning the types here (not in `log.ts`) keeps that graph acyclic:
 * `requestctx.ts` -> `logtypes.ts` <- `log.ts` -> `requestctx.ts`.
 * Consumers import this leaf directly (no `log.ts`/`log-search.ts` type facade).
 */

export type LogField = string | number | boolean | null;

/**
 * `ts` is the wall instant behind a log line: production defaults to the real
 * clock, and a test or simulation passes its injected clock (the same `now`
 * behind the TTLs and durations) so a fixed instant replays line-for-line.
 * `logUnhandled` takes the same clock, so an escape line replays too.
 */
export type LogLevel = "debug" | "info" | "warn" | "error";

/** Runtime membership for the closed level set: `logLine` writes only these, so `logQuery` (`src/log-search.ts`) validates a wire level against the one set here instead of a second hand-copied list that can drift from the type. */
export const LOG_LEVELS: ReadonlySet<LogLevel> = new Set<LogLevel>(["debug", "info", "warn", "error"]);
export const isLogLevel = (v: string): v is LogLevel => LOG_LEVELS.has(v as LogLevel);

/** One structured line: required `ts`/`level`/`msg`, every other field a `LogField`. `ts` is `null` only for the unnameable-instant fallback (`logLine` in `log.ts`): the field stays present so the line and its ring row survive. */
export type LogEntry = Record<string, LogField> & { ts: string | null; level: LogLevel; msg: string };
