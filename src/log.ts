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

export function statusClass(status: number): string {
  if (!Number.isFinite(status) || status < 100 || status >= 600) return "0xx";
  return `${Math.floor(status / 100)}xx`;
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

const BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30];
const LE = [...BUCKETS.map(String), "+Inf"];
type Histogram = { buckets: number[]; sum: number; count: number };

// Bounded probe kinds: which worker asked. Anything else folds to other,
// so a caller cannot mint a series per script.
const SSH_KINDS = new Set(["journal", "scrape", "probe", "components", "kill"]);

export function sshKind(kind: string): string {
  return SSH_KINDS.has(kind) ? kind : "other";
}

/**
 * RED counters and latency histograms, plus SSH probe gauges. Bounded labels: route, status class, outcome. One instance per server: tests start several servers in one process and must not read each other's counts.
 * The uptime clock is bound once here (`bindClock`): a registry handed to `startServer` with no
 * clock of its own takes the server's `cfg.now`, so uptime, TTLs and durations all read the one
 * injected instant instead of a second real clock the test cannot advance.
 */
export class Registry {
  private clock: () => number = () => performance.now();
  constructor(now?: () => number) {
    if (now) {
      this.clock = now;
      this.bound = true;
    }
    this.startedAt = this.clock();
  }
  /** Binds the uptime clock when none was given at construction; re-bases uptime on it. A no-op once bound, so an explicit constructor clock always wins. */
  bindClock(now: () => number): void {
    if (this.bound) return;
    this.bound = true;
    this.clock = now;
    this.startedAt = now();
  }
  private bound = false;
  private http = new Map<string, number>();
  private httpErr = new Map<string, number>();
  private lat = new Map<string, Histogram>();
  private hist(map: Map<string, Histogram>, key: string): Histogram {
    let h = map.get(key);
    if (!h) map.set(key, (h = { buckets: BUCKETS.map(() => 0), sum: 0, count: 0 }));
    return h;
  }
  private observe(map: Map<string, Histogram>, key: string, s: number): void {
    // Cumulative buckets: bump every bound >= s. An invalid duration is no sample, never a 0 s fast probe.
    if (!Number.isFinite(s) || s < 0) return;
    const h = this.hist(map, key);
    h.sum += s;
    h.count++;
    for (let i = 0; i < BUCKETS.length; i++) if (s <= BUCKETS[i]!) h.buckets[i] = (h.buckets[i] ?? 0) + 1;
  }
  private sshInFlight = 0;
  private sshWait = 0;
  // Per-kind in-flight, same accounting as the total. So an operator can tell a journal storm queued behind the bound from a scrape storm without a machine label.
  private sshInFlightByKind = new Map<string, number>();
  private sshTotal = new Map<string, number>();
  private sshDur = new Map<string, Histogram>();
  // Seconds since construction, for sortie_manager_process_uptime_seconds.
  private startedAt: number;

  /** Test-only: drop every series so a suite can assert exact counts from a known-empty registry. Production never calls it. */
  reset(): void {
    this.startedAt = this.clock();
    this.http.clear();
    this.httpErr.clear();
    this.lat.clear();
    this.sshInFlight = 0;
    this.sshWait = 0;
    this.sshInFlightByKind.clear();
    this.sshTotal.clear();
    this.sshDur.clear();
  }

  /** One finished HTTP request. `seconds` is its duration. */
  observeHttp(route: string, status: number, seconds: number): void {
    const cls = statusClass(status);
    const key = `${route}\x00${cls}`;
    this.http.set(key, (this.http.get(key) ?? 0) + 1);
    if (status >= 500) this.httpErr.set(key, (this.httpErr.get(key) ?? 0) + 1);
    // The request counter above still counts the request itself even when the duration is no sample.
    this.observe(this.lat, route, seconds);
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

  /** Counts a probe that never started (queue-full refusal): no in-flight decrement for a start that never happened, and no duration sample: 0 s would land in the fastest bucket and a refusal storm would read as a fleet of instant probes. The counter still moves; `NaN` is the existing no-sample sentinel in `sshOutcome`. */
  sshRefused(kind = "other"): void {
    this.sshOutcome(sshKind(kind), "error", NaN);
  }

  private sshOutcome(k: string, outcome: string, seconds: number): void {
    // Bounded label: the caller already buckets to ok/timeout/spawn/error/exit_<code>, but an
    // exit code is only ever a small ssh status; anything else folds to `error` so a future
    // caller cannot mint a series per distinct string.
    const label = /^(ok|timeout|spawn|error)$/.test(outcome) || /^exit_\d{1,3}$/.test(outcome) ? outcome : "error";
    const totalKey = `${k}\x00${label}`;
    this.sshTotal.set(totalKey, (this.sshTotal.get(totalKey) ?? 0) + 1);
    this.observe(this.sshDur, k, seconds);
  }

  private static esc(v: string): string {
    return v.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("\n", "\\n").replaceAll("\r", "\\r");
  }

  private histLines(name: string, labels: string, h: Histogram): string[] {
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
    const uptime = (this.clock() - this.startedAt) / 1000;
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
