/**
 * One structured JSON line per event on stderr. Correlation is the
 * request id: every `/api` and
 * `/metrics` response carries `x-request-id`, and the access, error and dependency-failure lines
 * for that request carry the same id (`enterRequest`/`runInRequest` in `requestctx.ts`, bound in `src/server.ts`, bind it for the whole request, dependency
 * probes included), so a metric anomaly, a log line and a
 * sortie failure pivot on one value. No tracing: this is one loopback
 * process, and a span per `sortie ssh` probe would cost more than it answers.
 * Levels: `debug` (perf samples, repeat telemetry deaths), `info`, `warn`, `error`.
 */

import { redact } from "./redact.ts";
import { currentLogCapture, currentRequestId } from "./requestctx.ts";
import { replaceLoneSurrogates } from "./text.ts";

export type LogField = string | number | boolean | null;

/**
 * `ts` is the wall instant behind a log line: production defaults to the real
 * clock, and a test or simulation passes its injected clock (the same `now`
 * behind the TTLs and durations) so a fixed instant replays line-for-line.
 * `logUnhandled` takes the same clock, so an escape line replays too.
 */
export type LogLevel = "debug" | "info" | "warn" | "error";

export function logLine(level: LogLevel, msg: string, fields: Record<string, LogField> = {}, sink: (line: string) => void = (l) => process.stderr.write(l + "\n"), now: () => number = () => Date.now()): void {
  // Remote text reaches fields (stderr tails, error messages): a lone surrogate would emit a
  // "\ud800" escape that strict JSON parsers reject or mangle, so clean every string the way
  // any UTF-8 encoding of the line would.
  // Logging never masks the operation it reports: a failing sink (broken pipe, throwing
  // injected sink) must not turn a handled 502/503 into an unhandled throw mid-handler.
  try {
    const entry = { ts: new Date(now()).toISOString(), level, msg: replaceLoneSurrogates(msg), ...Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, typeof v === "string" ? replaceLoneSurrogates(redact(v)) : v])) };
    currentLogCapture()?.(entry);
    sink(JSON.stringify(entry));
  } catch {
    // best effort: the failure path's own answer stands
  }
}

/* Global capture for escapes no handler claimed: one error line each, ALS rid when present. */
export function logUnhandled(kind: "unhandledRejection" | "uncaughtException", e: unknown, now: () => number = () => Date.now()): void {
  try {
    const rid = currentRequestId();
    logLine("error", kind, { ...(rid !== null ? { rid } : {}), ...errFields(e) }, undefined, now);
  } catch {
    // covered by logLine sink guard for writes; this covers errFields on a hostile error shape
  }
}

/** `err` as log fields: message always, stack only for errors (never a bare String(err)). Redacted like every other field: an error message can carry a remote stderr tail. */
export function errFields(e: unknown): { error: string; stack?: string | null } {
  if (e instanceof Error) return { error: redact(e.message), stack: e.stack ? redact(e.stack) : null };
  return { error: redact(String(e)) };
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

/** `e` as a displayable message without trusting its shape: Error message, else String(e). */
export function errMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export function withRequestId(res: Response, id: string): Response {
  res.headers.set("x-request-id", id);
  return res;
}
