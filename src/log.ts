/**
 * One structured JSON line per event on stderr, plus the server's own Prometheus
 * series for `/metrics`. Correlation is the request id: every `/api` and
 * `/metrics` response carries `x-request-id`, and the access and error lines
 * for that request carry the same id, so a metric anomaly, a log line and a
 * sortie failure pivot on one value. No tracing: this is one loopback
 * process, and a span per `sortie ssh` probe would cost more than it answers.
 */

/** A log field value; keep fields flat so one line stays one line. */
export type LogField = string | number | boolean | null;

/** Writes one JSON object per line; `sink` defaults to stderr. */
export function logLine(level: "info" | "warn" | "error", msg: string, fields: Record<string, LogField> = {}, sink: (line: string) => void = (l) => process.stderr.write(l + "\n")): void {
  // Field order is fixed so a line reads the same in every terminal.
  sink(JSON.stringify({ ts: new Date().toISOString(), level, msg, ...fields }));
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

/** Response headers that stamp a request id on every `/api` and `/metrics` reply. */
export function withRequestId(res: Response, id: string): Response {
  res.headers.set("x-request-id", id);
  return res;
}

/** HTTP status class for the `status` label: `2xx`, `4xx`, `5xx`. */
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

/** RED counters and latency histograms, plus SSH probe gauges. Bounded labels: route, status class, outcome. */
export class Registry {
  private http = new Map<string, number>();
  private httpErr = new Map<string, number>();
  private lat = new Map<string, { buckets: number[]; sum: number; count: number }>();
  private sshInFlight = 0;
  private sshWait = 0;
  private sshTotal = new Map<string, number>();
  private sshDur: { buckets: number[]; sum: number; count: number } | null = null;

  /** Clears every series; a test server resetting shared state, never production. */
  reset(): void {
    this.http.clear();
    this.httpErr.clear();
    this.lat.clear();
    this.sshInFlight = 0;
    this.sshWait = 0;
    this.sshTotal.clear();
    this.sshDur = null;
  }

  /** One finished HTTP request. `seconds` is its duration. */
  observeHttp(route: string, status: number, seconds: number): void {
    const cls = Number.isFinite(status) ? statusClass(status) : "0xx";
    const key = `${route}\x00${cls}`;
    this.http.set(key, (this.http.get(key) ?? 0) + 1);
    if (status >= 500) this.httpErr.set(key, (this.httpErr.get(key) ?? 0) + 1);
    let h = this.lat.get(route);
    if (!h) this.lat.set(route, (h = { buckets: BUCKETS.map(() => 0), sum: 0, count: 0 }));
    // Drop non-finite and negative durations from the histogram: one would poison `_sum` to NaN forever.
    const s = Number.isFinite(seconds) && seconds >= 0 ? seconds : 0;
    h.sum += s;
    h.count++;
    BUCKETS.forEach((bound, i) => {
      if (s <= bound) h.buckets[i] = (h.buckets[i] ?? 0) + 1;
    });
  }

  /** An SSH probe started: in flight now, and counted by outcome when it ends. */
  sshStart(): void {
    this.sshInFlight++;
  }

  /** An SSH probe queued behind the concurrency bound, waiting for a slot. */
  sshQueued(): void {
    this.sshWait++;
  }

  /** The queued probe left the queue (it holds a slot now, or the queue drained). */
  sshDequeued(): void {
    this.sshWait = Math.max(0, this.sshWait - 1);
  }

  /** An SSH probe finished; `outcome` is its exit class or `spawn`. */
  sshEnd(outcome: string, seconds: number): void {
    this.sshInFlight = Math.max(0, this.sshInFlight - 1);
    this.sshTotal.set(outcome, (this.sshTotal.get(outcome) ?? 0) + 1);
    if (!this.sshDur) this.sshDur = { buckets: BUCKETS.map(() => 0), sum: 0, count: 0 };
    const h = this.sshDur;
    const s = Number.isFinite(seconds) && seconds >= 0 ? seconds : 0;
    h.sum += s;
    h.count++;
    BUCKETS.forEach((bound, i) => {
      if (s <= bound) h.buckets[i] = (h.buckets[i] ?? 0) + 1;
    });
  }

  private static esc(v: string): string {
    return v.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("\n", "\\n");
  }

  private histLines(name: string, labels: string, h: { buckets: number[]; sum: number; count: number }): string[] {
    const out: string[] = [];
    LE.forEach((le, i) => {
      const v = le === "+Inf" ? h.count : (h.buckets[i] ?? 0);
      out.push(`${name}_bucket{${labels}${labels ? "," : ""}le="${le}"} ${v}`);
    });
    out.push(`${name}_sum{${labels}} ${Number(h.sum.toFixed(6))}`, `${name}_count{${labels}} ${h.count}`);
    return out;
  }

  /** Exposition text for `sortie_manager_*`, in `page` family order (the page is built by metrics.ts render()). */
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
    if (this.sshTotal.size || this.sshDur) {
      lines.push(`# HELP sortie_manager_ssh_probes_total sortie ssh probes finished, by outcome.`, `# TYPE sortie_manager_ssh_probes_total counter`);
      for (const [outcome, n] of [...this.sshTotal].sort()) lines.push(`sortie_manager_ssh_probes_total{outcome="${esc(outcome)}"} ${n}`);
    }
    if (this.sshDur) {
      lines.push(`# HELP sortie_manager_ssh_probe_duration_seconds sortie ssh probe duration.`, `# TYPE sortie_manager_ssh_probe_duration_seconds histogram`);
      lines.push(...this.histLines("sortie_manager_ssh_probe_duration_seconds", "", this.sshDur));
    }
    lines.push(
      `# HELP sortie_manager_ssh_probes_in_flight sortie ssh probes running now.`,
      `# TYPE sortie_manager_ssh_probes_in_flight gauge`,
      `sortie_manager_ssh_probes_in_flight ${this.sshInFlight}`,
      `# HELP sortie_manager_ssh_probes_waiting sortie ssh probes queued behind the concurrency bound.`,
      `# TYPE sortie_manager_ssh_probes_waiting gauge`,
      `sortie_manager_ssh_probes_waiting ${this.sshWait}`,
    );
  }
}
