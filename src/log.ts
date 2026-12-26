/** Structured JSON-line logger to stderr (`debug`, `info`, `warn`, `error`) correlated by request `rid`. */

import { DATE_MAX_MS } from "../instant.ts";
import { errMessage } from "./error.ts";
import type { LogEntry, LogField, LogLevel } from "./logtypes.ts";
import { redact } from "./redact.ts";
import { currentLogCapture, currentLogClock, currentRegistry, currentRequestId } from "./requestctx.ts";
import { replaceLoneSurrogates } from "./text.ts";

export function logLine(level: LogLevel, msg: string, fields: Record<string, LogField> = {}, sink: (line: string) => void = (l) => process.stderr.write(`${l}\n`), now?: () => number): void {
  // Clean lone surrogates for strict JSON consumers; swallow sink errors so logging never masks failures.
  try {
    // Null prototype, so a `__proto__` field is logged as data.
    const entry: Record<string, LogField> = Object.create(null);
    // `Date` throws RangeError past ±8.64e15 ms. Such a reading must not cost the line:
    // its stamp is null, which the log schema allows.
    const stamp = (now ?? currentLogClock() ?? (() => Date.now()))();
    entry.ts = Number.isFinite(stamp) && Math.abs(stamp) <= DATE_MAX_MS ? new Date(stamp).toISOString() : null;
    entry.level = level;
    entry.msg = replaceLoneSurrogates(msg);
    for (const k of Object.keys(fields)) {
      const v: LogField = fields[k] ?? null;
      entry[k] = typeof v === "string" ? redact(replaceLoneSurrogates(v)) : v;
    }
    // Attach request `rid` unless caller explicitly provided one (even null/empty).
    if (!Object.hasOwn(entry, "rid")) {
      const bound = currentRequestId();
      if (bound !== null && bound !== "") entry.rid = redact(replaceLoneSurrogates(bound));
    }
    // Guarded on its own: when the ring behind `/api/logs` cannot take the line, stderr
    // still gets it.
    try {
      currentLogCapture()?.(entry as LogEntry);
    } catch {
      // best effort: the stderr line below still stands
    }
    sink(JSON.stringify(entry));
  } catch {
    // best effort: the failure path's own answer stands
  }
}

/* One error line for an uncaught error, with the rid of its request when there is one. */
export function logUnhandled(kind: "unhandledRejection" | "uncaughtException", e: unknown, now?: () => number): void {
  // Counted on the request's registry, else on the process default, where errors from
  // collectors and timers land (`requestctx.ts`). Guarded, so a counting failure cannot
  // cost the line.
  try { currentRegistry()?.unhandledEscape?.(kind); } catch { /* best effort: the log line below stands */ }
  try {
    const rid = currentRequestId();
    logLine("error", kind, { ...(rid !== null ? { rid } : {}), ...errFields(e) }, undefined, now);
  } catch {
    // logLine guards its own writes; this covers errFields
  }
}

/** Redacted, surrogate-cleaned error message field (no `stack` to keep install paths/secrets off `/api/logs`). */
export function errFields(e: unknown): { error: string } {
  try {
    return { error: redact(replaceLoneSurrogates(errMessage(e))) };
  } catch {
    return { error: "unnameable error" };
  }
}

