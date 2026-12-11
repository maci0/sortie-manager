/**
 * One structured JSON line per event on stderr, plus the server's own Prometheus
 * series for `/metrics`. Correlation is the request id: every `/api` and
 * `/metrics` response carries `x-request-id`, and the access and error lines
 * for that request carry the same id, so a metric anomaly, a log line and a
 * sortie failure pivot on one value. No tracing: this is one loopback
 * process, and a span per `sortie ssh` probe would cost more than it answers.
 */

import { replaceLoneSurrogates } from "./text.ts";

export type LogField = string | number | boolean | null;

export function logLine(level: "info" | "warn" | "error", msg: string, fields: Record<string, LogField> = {}, sink: (line: string) => void = (l) => process.stderr.write(l + "\n")): void {
  // Remote text reaches fields (stderr tails, error messages): a lone surrogate would emit a
  // "\ud800" escape that strict JSON parsers reject or mangle, so clean every string the way
  // any UTF-8 encoding of the line would.
  sink(JSON.stringify({ ts: new Date().toISOString(), level, msg: replaceLoneSurrogates(msg), ...Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, typeof v === "string" ? replaceLoneSurrogates(v) : v])) }));
}

/** `err` as log fields: message always, stack only for errors (never a bare String(err)). */
export function errFields(e: unknown): Record<string, LogField> {
  if (e instanceof Error) return { error: e.message, stack: e.stack ?? null };
  return { error: String(e) };
}

/** The request's id: a valid inbound `x-request-id`, else a fresh one. Bounded so a header cannot flood the log. */
export function requestId(headers: Headers): string {
  const inbound = headers.get("x-request-id") ?? "";
  return /^[A-Za-z0-9._-]{1,64}$/.test(inbound) ? inbound : crypto.randomUUID();
}

export function withRequestId(res: Response, id: string): Response {
  res.headers.set("x-request-id", id);
  return res;
}

export function statusClass(status: number): string {
  if (!Number.isFinite(status)) return "0xx";
  return `${Math.floor(status / 100)}xx`;
}

/**
 * Route label for metrics and logs: an allowlist of endpoint shapes with
 * session ids collapsed to `:id`, so cardinality stays bounded however
 * malformed the path is. Anything else is `other`.
 */
const ROUTES: [RegExp, string][] = [
  [/^\/api\/meta$/, "/api/meta"],
  [/^\/api\/perf$/, "/api/perf"],
  [/^\/api\/sessions$/, "/api/sessions"],
  [/^\/api\/sessions\/:id$/, "/api/sessions/:id"],
  [/^\/api\/sessions\/:id\/probe$/, "/api/sessions/:id/probe"],
  [/^\/api\/sessions\/:id\/pull$/, "/api/sessions/:id/pull"],
  [/^\/api\/sessions\/:id\/release$/, "/api/sessions/:id/release"],
  [/^\/api\/sessions\/:id\/components$/, "/api/sessions/:id/components"],
  [/^\/api\/sessions\/:id\/kill$/, "/api/sessions/:id/kill"],
  [/^\/api\/prune$/, "/api/prune"],
  [/^\/api\/gauntlet$/, "/api/gauntlet"],
  [/^\/api\/doctor$/, "/api/doctor"],
  [/^\/api\/launch$/, "/api/launch"],
  [/^\/api\/profiles$/, "/api/profiles"],
  [/^\/api\/profiles\/:name$/, "/api/profiles/:name"],
  [/^\/api\/perf$/, "/api/perf"],
];

export function routeOf(pathname: string): string {
  if (pathname === "/metrics") return "/metrics";
  const collapsed = pathname
    .replace(/\/((?:\d{8}|\d{4})-\d{6})(?=\/|$)/g, "/:id")
    .replace(/^\/api\/profiles\/[a-z0-9][a-z0-9-]{0,39}$/, "/api/profiles/:name");
  for (const [re, label] of ROUTES) if (re.test(collapsed)) return label;
  return "other";
}

const BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30];
const LE = [...BUCKETS.map(String), "+Inf"];


// Bounded probe kinds: which worker asked. Anything else folds to other,
// so a caller cannot mint a series per script.
const SSH_KINDS = new Set(["journal", "scrape", "probe", "components", "kill"]);

export function sshKind(kind: string): string {
  return SSH_KINDS.has(kind) ? kind : "other";
}

/** RED counters and latency histograms, plus SSH probe gauges. Bounded labels: route, status class, outcome. One instance per server: tests start several servers in one process and must not read each other's counts. */
export class Registry {
  constructor(private readonly now?: () => number) {
    this.startedAt = now?.() ?? performance.now();
  }
  private http = new Map<string, number>();
  private httpErr = new Map<string, number>();
  private lat = new Map<string, { buckets: number[]; sum: number; count: number }>();
  private sshInFlight = 0;
  private sshWait = 0;
  // Per-kind in-flight, same accounting as the total. So an operator can tell a journal storm queued behind the bound from a scrape storm without a machine label.
  private sshInFlightByKind = new Map<string, number>();
  private sshTotal = new Map<string, number>();
  private sshDur = new Map<string, { buckets: number[]; sum: number; count: number }>();
  // Seconds since construction, for sortie_manager_process_uptime_seconds.
  private startedAt: number;
  // Test hook: seconds to add to a reading. reset zeroes it.
  uptimeSkewS = 0;

  /** Test-only: drop every series so a suite can assert exact counts from a known-empty registry. Production never calls it. */
  reset(): void {
    this.startedAt = this.now?.() ?? performance.now();
    this.http.clear();
    this.httpErr.clear();
    this.lat.clear();
    this.sshInFlight = 0;
    this.sshWait = 0;
    this.sshInFlightByKind.clear();
    this.sshTotal.clear();
    this.sshDur.clear();
    this.uptimeSkewS = 0;
  }

  /** One finished HTTP request. `seconds` is its duration. */
  observeHttp(route: string, status: number, seconds: number): void {
    const cls = statusClass(status);
    const key = `${route}\x00${cls}`;
    this.http.set(key, (this.http.get(key) ?? 0) + 1);
    if (status >= 500) this.httpErr.set(key, (this.httpErr.get(key) ?? 0) + 1);
    // A non-finite or negative duration is no sample at all: recording it as 0 would
    // land it in the fastest bucket and pass a broken clock off as a fast request.
    // The request counter above still counts the request itself.
    if (!Number.isFinite(seconds) || seconds < 0) return;
    let h = this.lat.get(route);
    if (!h) this.lat.set(route, (h = { buckets: BUCKETS.map(() => 0), sum: 0, count: 0 }));
    const s = seconds;
    h.sum += s;
    h.count++;
    // Cumulative buckets: binary search for the first bound >= s, then bump the suffix. Same counts as the per-bucket scan.
    let lo = 0;
    let hi = BUCKETS.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (s <= BUCKETS[mid]!) hi = mid;
      else lo = mid + 1;
    }
    for (let i = lo; i < BUCKETS.length; i++) h.buckets[i] = (h.buckets[i] ?? 0) + 1;
  }

  sshStart(kind = "other"): void {
    this.sshInFlight++;
    const k = sshKind(kind);
    this.sshInFlightByKind.set(k, (this.sshInFlightByKind.get(k) ?? 0) + 1);
  }

  sshQueued(): void {
    this.sshWait++;
  }

  sshDequeued(): void {
    this.sshWait = Math.max(0, this.sshWait - 1);
  }

  sshEnd(outcome: string, seconds: number, kind = "other"): void {
    this.sshInFlight = Math.max(0, this.sshInFlight - 1);
    const k0 = sshKind(kind);
    this.sshInFlightByKind.set(k0, Math.max(0, (this.sshInFlightByKind.get(k0) ?? 0) - 1));
    this.sshOutcome(k0, outcome, seconds);
  }

  /** Counts a probe that never started (queue-full refusal): no in-flight decrement for a start that never happened. */
  sshRefused(kind = "other"): void {
    this.sshOutcome(sshKind(kind), "error", 0);
  }

  private sshOutcome(k: string, outcome: string, seconds: number): void {
    // Bounded label: the caller already buckets to ok/timeout/spawn/error/exit_<code>, but an
    // exit code is only ever a small ssh status; anything else folds to `error` so a future
    // caller cannot mint a series per distinct string.
    const label = /^(ok|timeout|spawn|error)$/.test(outcome) || /^exit_\d{1,3}$/.test(outcome) ? outcome : "error";
    const totalKey = `${k}\x00${label}`;
    this.sshTotal.set(totalKey, (this.sshTotal.get(totalKey) ?? 0) + 1);
    // Same as observeHttp: an invalid duration is no sample, never a 0 s fast probe.
    if (!Number.isFinite(seconds) || seconds < 0) return;
    let h = this.sshDur.get(k);
    if (!h) this.sshDur.set(k, (h = { buckets: BUCKETS.map(() => 0), sum: 0, count: 0 }));
    const s = seconds;
    h.sum += s;
    h.count++;
    // Cumulative buckets: binary search for the first bound >= s, then bump the suffix. Same counts as the per-bucket scan.
    let lo = 0;
    let hi = BUCKETS.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (s <= BUCKETS[mid]!) hi = mid;
      else lo = mid + 1;
    }
    for (let i = lo; i < BUCKETS.length; i++) h.buckets[i] = (h.buckets[i] ?? 0) + 1;
  }

  private static esc(v: string): string {
    return v.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("\n", "\\n").replaceAll("\r", "\\r");
  }

  private histLines(name: string, labels: string, h: { buckets: number[]; sum: number; count: number }): string[] {
    const out: string[] = [];
    LE.forEach((le, i) => {
      const v = le === "+Inf" ? h.count : (h.buckets[i] ?? 0);
      out.push(`${name}_bucket{${labels}${labels ? "," : ""}le="${le}"} ${v}`);
    });
    // An overflowed sum renders "Infinity" without the guard, which Prometheus rejects; durations are wall time, so this is unreachable in practice, but the page must stay parseable.
    const sum = Number.isFinite(h.sum) ? Number(h.sum.toFixed(6)) : 0;
    out.push(`${name}_sum{${labels}} ${sum}`, `${name}_count{${labels}} ${h.count}`);
    return out;
  }

  renderInto(lines: string[]): void {
    const esc = Registry.esc;
    if (this.http.size) {
      lines.push(`# HELP sortie_manager_http_requests_total HTTP requests finished, by route and status class.`, `# TYPE sortie_manager_http_requests_total counter`);
      for (const [key, n] of [...this.http].sort()) {
        const [route = "", cls = ""] = key.split("\x00");
        lines.push(`sortie_manager_http_requests_total{route="${esc(route)}",status="${cls}"} ${n}`);
      }
    }
    if (this.httpErr.size) {
      lines.push(`# HELP sortie_manager_http_errors_total HTTP requests answered 5xx, by route and status class.`, `# TYPE sortie_manager_http_errors_total counter`);
      for (const [key, n] of [...this.httpErr].sort()) {
        const [route = "", cls = ""] = key.split("\x00");
        lines.push(`sortie_manager_http_errors_total{route="${esc(route)}",status="${cls}"} ${n}`);
      }
    }
    if (this.lat.size) {
      lines.push(`# HELP sortie_manager_http_request_duration_seconds HTTP request duration.`, `# TYPE sortie_manager_http_request_duration_seconds histogram`);
      for (const route of [...this.lat.keys()].sort()) {
        const h = this.lat.get(route);
        if (h) lines.push(...this.histLines("sortie_manager_http_request_duration_seconds", `route="${esc(route)}"`, h));
      }
    }
    if (this.sshTotal.size) {
      lines.push(`# HELP sortie_manager_ssh_probes_total sortie ssh probes finished, by kind and outcome.`, `# TYPE sortie_manager_ssh_probes_total counter`);
      for (const [key, n] of [...this.sshTotal].sort()) {
        const [kind = "", outcome = ""] = key.split("\x00");
        lines.push(`sortie_manager_ssh_probes_total{kind="${esc(kind)}",outcome="${esc(outcome)}"} ${n}`);
      }
    }
    if (this.sshDur.size) {
      lines.push(`# HELP sortie_manager_ssh_probe_duration_seconds sortie ssh probe duration, by kind.`, `# TYPE sortie_manager_ssh_probe_duration_seconds histogram`);
      for (const kind of [...this.sshDur.keys()].sort()) {
        const h = this.sshDur.get(kind);
        if (h) lines.push(...this.histLines("sortie_manager_ssh_probe_duration_seconds", `kind="${esc(kind)}"`, h));
      }
    }
    lines.push(
      `# HELP sortie_manager_ssh_probes_in_flight sortie ssh probes running now.`,
      `# TYPE sortie_manager_ssh_probes_in_flight gauge`,
      `sortie_manager_ssh_probes_in_flight ${this.sshInFlight}`,
    );
    // Per-kind in-flight only for kinds in flight: a zero series per kind would be five idle gauges. Sorted for a stable page.
    for (const kind of [...this.sshInFlightByKind.keys()].sort()) {
      const n = this.sshInFlightByKind.get(kind) ?? 0;
      if (n > 0) lines.push(`sortie_manager_ssh_probes_in_flight{kind="${esc(kind)}"} ${n}`);
    }
    const uptime = ((this.now?.() ?? performance.now()) - this.startedAt) / 1000 + this.uptimeSkewS;
    lines.push(
      `# HELP sortie_manager_ssh_probes_waiting sortie ssh probes queued behind the concurrency bound.`,
      `# TYPE sortie_manager_ssh_probes_waiting gauge`,
      `sortie_manager_ssh_probes_waiting ${this.sshWait}`,
      // Uptime is this process's own lifetime, not a fleet signal: always present so a scraper alerting on a missing series pages on a dead process instead of going quiet.
      `# HELP sortie_manager_process_uptime_seconds Seconds since this process started.`,
      `# TYPE sortie_manager_process_uptime_seconds gauge`,
      `sortie_manager_process_uptime_seconds ${Number.isFinite(uptime) ? Number(uptime.toFixed(6)) : 0}`,
    );
  }
}
