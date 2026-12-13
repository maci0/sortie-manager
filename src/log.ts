/**
 * Write one JSON line per event to stderr. Every tracked response (`/api/*`, `/metrics`,
 * `/healthz`) carries `x-request-id`; the page bundle and WebSocket upgrades do not.
 * Access, error and dependency-failure logs share that ID to correlate metrics and
 * sortie failures. `src/server.ts` binds `enterRequest` from `requestctx.ts` across
 * the request, including probes. Skip tracing: spans per `sortie ssh` cost too much
 * for one loopback process. Levels are `debug` (perf samples, repeat telemetry
 * deaths), `info`, `warn` and `error`.
 */

import type { LogEntry, LogField, LogLevel } from "./logtypes.ts";
import { redact } from "./redact.ts";
import { currentLogCapture, currentLogClock, currentRegistry, currentRequestId } from "./requestctx.ts";
import { DATE_MAX_MS } from "../instant.ts";
import { replaceLoneSurrogates } from "./text.ts";

export function logLine(level: LogLevel, msg: string, fields: Record<string, LogField> = {}, sink: (line: string) => void = (l) => process.stderr.write(`${l}\n`), now?: () => number): void {
  // Remote text reaches fields (stderr tails, error messages): a lone surrogate would emit a
  // "\ud800" escape that strict JSON parsers reject or mangle, so clean every string the way
  // any UTF-8 encoding of the line would.
  // Logging never masks the operation it reports: a failing sink (broken pipe, throwing
  // injected sink) must not turn a handled 502/503 into an unhandled throw mid-handler.
  try {
    // Null-prototype row built in one pass: spreading `Object.fromEntries` allocated an
    // entries array plus a mapped array per call, and `entry[k] = …` on a plain object
    // would let a `__proto__` key swallow the value instead of logging it as data.
    const entry: Record<string, LogField> = Object.create(null);
    // An out-of-range injected/default reading (`Date` throws RangeError past ±8.64e15)
    // must not drop the line: read it as the null instant the log schema admits, the way
    // `web/time.ts` ServerClock falls back for an unnameable instant.
    const stamp = (now ?? currentLogClock() ?? (() => Date.now()))();
    entry.ts = Number.isFinite(stamp) && Math.abs(stamp) <= DATE_MAX_MS ? new Date(stamp).toISOString() : null;
    entry.level = level;
    entry.msg = replaceLoneSurrogates(msg);
    for (const k of Object.keys(fields)) {
      const v: LogField = fields[k] ?? null;
      entry[k] = typeof v === "string" ? redact(replaceLoneSurrogates(v)) : v;
    }
    // The bound request id is the log<->metric pivot, so a line emitted inside a request
    // carries it even when the caller forgot the spread (the historical sites spread
    // `ridField()` or threaded `rid` by hand, and the misses read as pivot-less). An
    // explicit field wins verbatim, including an explicit empty/null suppression; an
    // unbound (startup/test) context adds nothing, like `ridField()`. Background work
    // under the process default (`requestctx.ts`) likewise adds no rid — it has none —
    // but its line still reaches that server's ring and registry.
    if (!Object.hasOwn(entry, "rid")) {
      const bound = currentRequestId();
      if (bound !== null && bound !== "") entry.rid = redact(replaceLoneSurrogates(bound));
    }
    // The ring capture is a sink like the stderr sink below: a throwing capture must
    // not drop this line from stderr (the operator channel) — the line stands even
    // when the ring does not take it. Guard capture alone, never the whole build.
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

/* Global capture for escapes no handler claimed: one error line each, ALS rid when present. */
export function logUnhandled(kind: "unhandledRejection" | "uncaughtException", e: unknown, now?: () => number): void {
  // Count the escape on the serving registry — the ALS-bound one inside a request, else
  // the process default (`requestctx.ts`), which is where a collector/timer escape lands
  // — so a fatal rejection is visible in metrics as well as in the log line below; a
  // counting failure must not mask the line, so this runs guarded before it.
  try { currentRegistry()?.unhandledEscape?.(kind); } catch { /* best effort: the log line below stands */ }
  try {
    const rid = currentRequestId();
    logLine("error", kind, { ...(rid !== null ? { rid } : {}), ...errFields(e) }, undefined, now);
  } catch {
    // covered by logLine sink guard for writes; this covers errFields on a hostile error shape
  }
}

/** `err` as log fields: the redacted message only (never a bare String(err)). Redacted like every other field: an error message can carry a remote stderr tail. No stack: the same rows feed the `/api/logs` ring served to the page, and a stack carries absolute install paths and any value the constructor captured beyond the redactor's shapes. Lone surrogates take the same `replaceLoneSurrogates` as the log sink (an Error can be built from parsed JSON text carrying a `"\ud800"` escape, and the ring serves the value without the sink's clean), and a non-Error whose `String()` throws (a throwing `toString`/`Symbol.toPrimitive`) reads as an unnameable error instead of propagating: `logUnhandled`'s catch would otherwise drop the escape line whole. */
export function errFields(e: unknown): { error: string } {
  try {
    return { error: redact(replaceLoneSurrogates(errMessage(e))) };
  } catch {
    return { error: "unnameable error" };
  }
}

/**
 * The request's id: a valid inbound `x-request-id`, else a fresh one. Bounded so a header cannot flood the log.
 * `mint` is the fresh-id source: production defaults to `crypto.randomUUID` (an id is only a
 * log pivot, never a credential — the session token stays on `crypto.getRandomValues`), and a
 * test or simulation passes a counter so a replayed run carries the same ids byte-for-byte.
 */
export function requestId(headers: Headers, mint: () => string = () => crypto.randomUUID()): string {
  const inbound = headers.get("x-request-id") ?? "";
  return /^[A-Za-z0-9._-]{1,64}$/.test(inbound) ? inbound : mint();
}

/** `e` as a displayable message without trusting its shape: Error message, else String(e). Total like `errFields`: a hostile non-Error (throwing `toString`/`Symbol.toPrimitive`) or an `Error` with a throwing `message` getter reads as `unnameable error` instead of propagating into a failure path (provisioning's worker catch formats its cause here; a throw leaked the slot). */
export function errMessage(e: unknown): string {
  try {
    return e instanceof Error ? e.message : String(e);
  } catch {
    return "unnameable error";
  }
}

export function withRequestId(res: Response, id: string): Response {
  res.headers.set("x-request-id", id);
  return res;
}
