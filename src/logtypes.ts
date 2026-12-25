/**
 * The types of a log line. A leaf, so `requestctx.ts` can name the capture that
 * receives lines without importing `log.ts`, which imports `requestctx.ts`.
 */

export type LogField = string | number | boolean | null;

export type LogLevel = "debug" | "info" | "warn" | "error";

/** The same set at run time, for the level in a `/api/logs` query (`logQuery`, `src/log-search.ts`). */
const LOG_LEVELS: ReadonlySet<LogLevel> = new Set<LogLevel>(["debug", "info", "warn", "error"]);
export const isLogLevel = (v: string): v is LogLevel => LOG_LEVELS.has(v as LogLevel);

/** One log line. `ts` is null only when the clock returned an instant `Date` cannot stamp (`logLine`): the line and its ring row survive. */
export type LogEntry = Record<string, LogField> & { ts: string | null; level: LogLevel; msg: string };
