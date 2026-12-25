/**
 * Writes one JSON line per event to stderr. Every tracked response (`/api/*`, `/metrics`,
 * `/healthz`) carries `x-request-id`; page, login and WebSocket replies do not, but a
 * failure there (status >= 400) still logs a `request` line with its rid. Access, error
 * and dependency-failure lines share that id, which joins them. There is no tracing: a
 * span per `sortie ssh` costs too much for one loopback process. Levels are `debug` (perf
 * samples, repeated telemetry deaths), `info`, `warn` and `error`.
 */

import { DATE_MAX_MS } from "../instant.ts";
import { errMessage } from "./error.ts";
import type { LogEntry, LogField, LogLevel } from "./logtypes.ts";
import { redact } from "./redact.ts";
import { currentLogCapture, currentLogClock, currentRegistry, currentRequestId } from "./requestctx.ts";
import { replaceLoneSurrogates } from "./text.ts";

export function logLine(level: LogLevel, msg: string, fields: Record<string, LogField> = {}, sink: (line: string) => void = (l) => process.stderr.write(`${l}\n`), now?: () => number): void {
  // Remote text reaches the fields (stderr tails, error messages), and a lone surrogate
  // in it would print as a "\ud800" escape that strict JSON parsers reject: replace those
  // in every string.
  // Logging never masks what it reports: a sink that throws (a broken pipe) must not turn
  // a handled 502 into an uncaught error.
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
    // A line logged inside a request carries its rid even when the caller did not pass
    // one. A `rid` field that was passed wins, also an empty or null one. Outside a
    // request (startup, tests, background work under the process default) there is none
    // to add.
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

/** A caught value as log fields: its message only, redacted because it can carry a remote stderr tail. No stack: the `/api/logs` ring serves these rows to the page, and a stack holds absolute install paths and values the redactor does not know. Lone surrogates are replaced, as in every log string. A value that cannot be turned into a string reads as `unnameable error`, so `logUnhandled` keeps its line. */
export function errFields(e: unknown): { error: string } {
  try {
    return { error: redact(replaceLoneSurrogates(errMessage(e))) };
  } catch {
    return { error: "unnameable error" };
  }
}

