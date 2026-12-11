/**
 * One structured JSON line per event on stderr. Correlation is the request id: every `/api` and
 * `/metrics` response carries `x-request-id`, and the access and error lines
 * for that request carry the same id, so a metric anomaly, a log line and a
 * sortie failure pivot on one value. No tracing: this is one loopback
 * process, and a span per `sortie ssh` probe would cost more than it answers.
 */

import { replaceLoneSurrogates } from "./text.ts";

export type LogField = string | number | boolean | null;

/**
 * `ts` is the wall instant behind a log line: production defaults to the real
 * clock, and a test or simulation passes its injected clock (the same `now`
 * behind the TTLs and durations) so a fixed instant replays line-for-line.
 */
export function logLine(level: "info" | "warn" | "error", msg: string, fields: Record<string, LogField> = {}, sink: (line: string) => void = (l) => process.stderr.write(l + "\n"), now: () => number = () => Date.now()): void {
  // Remote text reaches fields (stderr tails, error messages): a lone surrogate would emit a
  // "\ud800" escape that strict JSON parsers reject or mangle, so clean every string the way
  // any UTF-8 encoding of the line would.
  sink(JSON.stringify({ ts: new Date(now()).toISOString(), level, msg: replaceLoneSurrogates(msg), ...Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, typeof v === "string" ? replaceLoneSurrogates(v) : v])) }));
}

/** `err` as log fields: message always, stack only for errors (never a bare String(err)). */
export function errFields(e: unknown): Record<string, LogField> {
  if (e instanceof Error) return { error: e.message, stack: e.stack ?? null };
  return { error: String(e) };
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

export function withRequestId(res: Response, id: string): Response {
  res.headers.set("x-request-id", id);
  return res;
}

/**
 * Route label for metrics and logs: an allowlist of endpoint shapes with
 * session ids collapsed to `:id`, so cardinality stays bounded however
 * malformed the path is. Anything else is `other`.
 */
const SESSION_ROUTE = /^\/api\/sessions\/(?:\d{8}|\d{4})-\d{6}(?:\/(probe|pull|release|components|kill))?$/;
const PROFILE_ROUTE = /^\/api\/profiles\/([a-z0-9][a-z0-9-]{0,39})$/;
// Fixed single-segment routes, answered by one `Map` lookup instead of testing every
// pattern against every request path (routeOf runs once per /api + /metrics request).
const FIXED_ROUTES = new Map([
  ["/api/meta", "/api/meta"],
  ["/api/perf", "/api/perf"],
  ["/api/sessions", "/api/sessions"],
  ["/api/prune", "/api/prune"],
  ["/api/gauntlet", "/api/gauntlet"],
  ["/api/doctor", "/api/doctor"],
  ["/api/launch", "/api/launch"],
  ["/api/profiles", "/api/profiles"],
]);

export function routeOf(pathname: string): string {
  if (pathname === "/metrics") return "/metrics";
  const fixed = FIXED_ROUTES.get(pathname);
  if (fixed) return fixed;
  const session = SESSION_ROUTE.exec(pathname);
  if (session) return session[1] ? `/api/sessions/:id/${session[1]}` : "/api/sessions/:id";
  if (PROFILE_ROUTE.test(pathname)) return "/api/profiles/:name";
  return "other";
}

