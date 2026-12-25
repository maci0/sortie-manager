import { defined } from "../defined.ts";
/**
 * This process's Prometheus series for `/metrics`: request counters, latency histograms and SSH
 * probe gauges, with labels from closed sets (route, status class, kind, outcome). Apart from
 * `log.ts`, so the log sink stays a sink.
 */
import { escLabel } from "./promlabel.ts";
import { codepoint } from "../codepoint.ts";

function statusClass(status: number): string {
  if (!Number.isFinite(status) || status < 100 || status >= 600) return "0xx";
  return `${Math.floor(status / 100)}xx`;
}

const BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30]; // histogram bounds
const LE = [...BUCKETS.map(String), "+Inf"];
type Histogram = { buckets: number[]; sum: number; count: number };

// Which worker asked for a probe. A closed set, so no caller can make a series per script: a
// wrong kind fails the type check, and at run time anything else counts as `other`.
export type SshKind = "journal" | "scrape" | "probe" | "components" | "kill" | "artifacts" | "paseo";
const SSH_KINDS: ReadonlySet<SshKind> = new Set<SshKind>(["journal", "scrape", "probe", "components", "kill", "artifacts", "paseo"]);
// Outcome labels `sshOutcome` accepts.
const SSH_OUTCOME = /^(ok|timeout|spawn|error)$/;
const SSH_EXIT = /^exit_\d{1,3}$/;

// The same rule for the other labels: the sortie command (`metricKind` in sortie.ts), the stream
// kind and the failure label, never a string from outside.
const SORTIE_KINDS = new Set(["ls", "status", "pull", "rm", "prune", "doctor", "run", "schema", "info", "history", "nomad", "port"]);
const SORTIE_OUTCOME = /^(ok|timeout|spawn|error|usage|remote|internal|protocol|cancelled)$/;
const STREAM_OUTCOME = /^(ok|ended|spawn|error|refused)$/;
/** Stream kinds, checked at compile time like `SshKind`. `term` is no stream kind (it is the `TermData` discriminant in `server.ts`): terminal streams count as `terminal`. */
export type StreamKind = "telemetry" | "desktop" | "terminal" | "stats";
const STREAM_KINDS: ReadonlySet<StreamKind> = new Set<StreamKind>(["telemetry", "desktop", "terminal", "stats"]);
const PAGE_FAILURE_LABELS = new Set(["page_build", "xterm_css", "novnc_module", "novnc_version", "fleet_metrics", "api_request", "font_file", "login_refused", "websocket_upgrade"]);

function folded(set: ReadonlySet<string>, v: string): string {
  return set.has(v) ? v : "other";
}

/**
 * The counters, histograms and gauges of one server, so tests can run several side by side.
 * `bindClock` sets the uptime clock once: a registry made without one and passed to `startServer`
 * takes `cfg.now`, so tests advance uptime, TTLs and durations together.
 */
export class Registry {
  private clock: () => number = () => performance.now();
  private bound = false;
  private http = new Map<string, number>();
  private httpErr = new Map<string, number>();
  private lat = new Map<string, Histogram>();
  private sshInFlight = 0;
  private sshWait = 0;
  // The same count per kind: tells a queue full of journal probes from one full of scrapes.
  private sshInFlightByKind = new Map<string, number>();
  private sshWaitByKind = new Map<string, number>();
  private sshTotal = new Map<string, number>();
  private sshDur = new Map<string, Histogram>();
  private sortieTotal = new Map<string, number>();
  private sortieDur = new Map<string, Histogram>();
  private streamTotal = new Map<string, number>();
  private pageFailures = new Map<string, number>();
  private logins = new Map<string, number>();
  private streamingLive = 0;
  private streamingRefused = new Map<string, number>();
  // Running totals from AgentTraces. Null, so not rendered, until the ingest route has reported:
  // a server with ingest disabled shows no series.
  private otlpIngest: { accepted: number; dropped: number; ignored: number; deduped: number } | null = null;
  // Alerts sent to the log route, by kind (the four AlertKinds).
  private telemetryAlerts = new Map<string, number>();
  // Uncaught errors that `logUnhandled` recorded, by kind (two).
  private unhandled = new Map<string, number>();
  // Start of the uptime, in ms of `clock`.
  private startedAt: number;

  constructor(now?: () => number) {
    if (now) {
      this.clock = now;
      this.bound = true;
    }
    this.startedAt = this.clock();
  }
  /** Sets the uptime clock and restarts uptime on it. Does nothing once a clock is set, so one given to the constructor wins. */
  bindClock(now: () => number): void {
    if (this.bound) return;
    this.bound = true;
    this.clock = now;
    this.startedAt = now();
  }
  private hist(map: Map<string, Histogram>, key: string): Histogram {
    let h = map.get(key);
    if (!h) {
      h = { buckets: BUCKETS.map(() => 0), sum: 0, count: 0 };
      map.set(key, h);
    }
    return h;
  }
  private observe(map: Map<string, Histogram>, key: string, s: number): void {
    // Buckets are cumulative: raise every bound >= s. An invalid duration is no sample, never one
    // of 0 s.
    if (!Number.isFinite(s) || s < 0) return;
    const h = this.hist(map, key);
    h.sum += s;
    h.count++;
    for (let i = 0; i < BUCKETS.length; i++) if (s <= defined(BUCKETS[i])) h.buckets[i] = (h.buckets[i] ?? 0) + 1;
  }

  /** For tests only: drops every series, so a suite can assert exact counts. */
  reset(): void {
    this.startedAt = this.clock();
    this.http.clear();
    this.httpErr.clear();
    this.lat.clear();
    this.sshInFlight = 0;
    this.sshWait = 0;
    this.sshInFlightByKind.clear();
    this.sshWaitByKind.clear();
    this.sshTotal.clear();
    this.sshDur.clear();
    this.sortieTotal.clear();
    this.sortieDur.clear();
    this.streamTotal.clear();
    this.pageFailures.clear();
    this.logins.clear();
    this.streamingLive = 0;
    this.streamingRefused.clear();
    this.otlpIngest = null;
    this.telemetryAlerts.clear();
    this.unhandled.clear();
  }

  /** One finished HTTP request that took `seconds`. An invalid duration still counts as a request. */
  observeHttp(route: string, status: number, seconds: number): void {
    const cls = statusClass(status);
    const key = `${route}\x00${cls}`;
    this.http.set(key, (this.http.get(key) ?? 0) + 1);
    if (status >= 500) this.httpErr.set(key, (this.httpErr.get(key) ?? 0) + 1);
    this.observe(this.lat, route, seconds);
  }

  sshStart(kind = "other"): void {
    this.sshInFlight++;
    const k = folded(SSH_KINDS, kind);
    this.sshInFlightByKind.set(k, (this.sshInFlightByKind.get(k) ?? 0) + 1);
  }

  sshQueued(kind = "other"): void {
    this.sshWait++;
    const k = folded(SSH_KINDS, kind);
    this.sshWaitByKind.set(k, (this.sshWaitByKind.get(k) ?? 0) + 1);
  }

  sshDequeued(kind = "other"): void {
    this.sshWait = Math.max(0, this.sshWait - 1);
    const k = folded(SSH_KINDS, kind);
    this.sshWaitByKind.set(k, Math.max(0, (this.sshWaitByKind.get(k) ?? 0) - 1));
  }

  sshEnd(outcome: string, seconds: number, kind = "other"): void {
    this.sshInFlight = Math.max(0, this.sshInFlight - 1);
    const k0 = folded(SSH_KINDS, kind);
    this.sshInFlightByKind.set(k0, Math.max(0, (this.sshInFlightByKind.get(k0) ?? 0) - 1));
    this.sshOutcome(k0, outcome, seconds);
  }

  /** Counts a probe that never started (queue full, or its wait ran out). No in-flight decrement, as it never ran, and no duration (`NaN` is no sample): 0 s would land in the fastest bucket, and a burst of refusals would read as fast probes. */
  sshRefused(kind = "other"): void {
    this.sshOutcome(folded(SSH_KINDS, kind), "error", NaN);
  }

  /* One finished `sortie -o json` call, by command and outcome. Each copy of a launch counts once, so 20 copies read as 20 calls. `cancelled` (aborted by a shutdown) keeps its own label, apart from failures. */
  sortieEnd(kind: string, outcome: string, seconds: number): void {
    const k = folded(SORTIE_KINDS, kind);
    const label = SORTIE_OUTCOME.test(outcome) || SSH_EXIT.test(outcome) ? outcome : "error";
    const key = `${k}\x00${label}`;
    this.sortieTotal.set(key, (this.sortieTotal.get(key) ?? 0) + 1);
    this.observe(this.sortieDur, k, seconds);
  }

  streamStart(): void {
    this.streamingLive++;
  }

  streamEnd(kind: StreamKind = "telemetry", outcome = "ended"): void {
    // A stream that failed to spawn never ran `streamStart`: ending it here would take another
    // stream's count.
    if (outcome !== "spawn") this.streamingLive = Math.max(0, this.streamingLive - 1);
    const k = folded(STREAM_KINDS, kind);
    const label = STREAM_OUTCOME.test(outcome) ? outcome : "error";
    const key = `${k}\x00${label}`;
    this.streamTotal.set(key, (this.streamTotal.get(key) ?? 0) + 1);
  }

  /* A refused stream never started, so the live gauge stays. It counts in both series, the refusals and `streams_total`. */
  streamRefused(kind: StreamKind): void {
    const k = folded(STREAM_KINDS, kind);
    this.streamingRefused.set(k, (this.streamingRefused.get(k) ?? 0) + 1);
    const key = `${k}\x00refused`;
    this.streamTotal.set(key, (this.streamTotal.get(key) ?? 0) + 1);
  }

  pageFailure(label: string): void {
    const k = folded(PAGE_FAILURE_LABELS, label);
    this.pageFailures.set(k, (this.pageFailures.get(k) ?? 0) + 1);
  }

  /* One POST /login attempt. The route is not among the tracked ones, so a successful sign-in is
   * counted nowhere else; guessing shows as `refused` climbing while `ok` stays flat. */
  login(outcome: "ok" | "refused"): void {
    this.logins.set(outcome, (this.logins.get(outcome) ?? 0) + 1);
  }

  /** Takes over the running totals of AgentTraces. */
  otlpIngestCounts(c: { accepted: number; dropped: number; ignored: number; deduped: number }): void {
    this.otlpIngest = { accepted: c.accepted, dropped: c.dropped, ignored: c.ignored, deduped: c.deduped };
  }

  /** One alert sent to the log route. An unknown kind counts as `disconnect`, so no message can make a label. */
  telemetryAlert(kind: string): void {
    const k = kind === "disk-full" || kind === "memory-pressure" || kind === "oom" ? kind : "disconnect";
    this.telemetryAlerts.set(k, (this.telemetryAlerts.get(k) ?? 0) + 1);
  }

  /** One uncaught error, by kind. An unknown kind counts as `unhandledRejection`, so no error can make a label. */
  unhandledEscape(kind: string): void {
    const k = kind === "uncaughtException" ? "uncaughtException" : "unhandledRejection";
    this.unhandled.set(k, (this.unhandled.get(k) ?? 0) + 1);
  }

  private sshOutcome(k: string, outcome: string, seconds: number): void {
    // Callers pass ok, timeout, spawn, error or exit_<code>; anything else counts as `error`, so
    // no caller can make a series per string.
    const label = SSH_OUTCOME.test(outcome) || SSH_EXIT.test(outcome) ? outcome : "error";
    const totalKey = `${k}\x00${label}`;
    this.sshTotal.set(totalKey, (this.sshTotal.get(totalKey) ?? 0) + 1);
    this.observe(this.sshDur, k, seconds);
  }

  private histLines(name: string, labels: string, h: Histogram): string[] {
    const out: string[] = [];
    LE.forEach((le, i) => {
      const v = le === "+Inf" ? h.count : (h.buckets[i] ?? 0);
      out.push(`${name}_bucket{${labels}${labels ? "," : ""}le="${le}"} ${v}`);
    });
    // Prometheus rejects "Infinity", which an overflowed sum would print. Wall time never gets
    // there.
    const sum = Number.isFinite(h.sum) ? Number(h.sum.toFixed(6)) : 0;
    out.push(`${name}_sum{${labels}} ${sum}`, `${name}_count{${labels}} ${h.count}`);
    return out;
  }

  renderInto(lines: string[]): void {
    /** One gauge per kind above zero, sorted for a stable page: idle kinds would only add zero lines. */
    const byKind = (name: string, help: string, counts: ReadonlyMap<string, number>): void => {
      const busy = [...counts].filter(([, n]) => n > 0).sort(([a], [b]) => codepoint(a, b));
      if (busy.length) lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} gauge`, ...busy.map(([kind, n]) => `${name}{kind="${escLabel(kind)}"} ${n}`));
    };
    if (this.http.size) {
      lines.push(`# HELP sortie_manager_http_requests_total HTTP requests finished, by route and status class.`, `# TYPE sortie_manager_http_requests_total counter`);
      for (const [key, n] of [...this.http].sort(([a],[b])=>codepoint(a,b))) {
        const [route = "", cls = ""] = key.split("\x00");
        lines.push(`sortie_manager_http_requests_total{route="${escLabel(route)}",status="${cls}"} ${n}`);
      }
    }
    if (this.httpErr.size) {
      lines.push(`# HELP sortie_manager_http_errors_total HTTP requests answered 5xx, by route and status class.`, `# TYPE sortie_manager_http_errors_total counter`);
      for (const [key, n] of [...this.httpErr].sort(([a],[b])=>codepoint(a,b))) {
        const [route = "", cls = ""] = key.split("\x00");
        lines.push(`sortie_manager_http_errors_total{route="${escLabel(route)}",status="${cls}"} ${n}`);
      }
    }
    if (this.lat.size) {
      lines.push(`# HELP sortie_manager_http_request_duration_seconds HTTP request duration.`, `# TYPE sortie_manager_http_request_duration_seconds histogram`);
      for (const route of [...this.lat.keys()].sort(codepoint)) {
        const h = this.lat.get(route);
        if (h) lines.push(...this.histLines("sortie_manager_http_request_duration_seconds", `route="${escLabel(route)}"`, h));
      }
    }
    if (this.sshTotal.size) {
      lines.push(`# HELP sortie_manager_ssh_probes_total sortie ssh probes finished, by kind and outcome.`, `# TYPE sortie_manager_ssh_probes_total counter`);
      for (const [key, n] of [...this.sshTotal].sort(([a],[b])=>codepoint(a,b))) {
        const [kind = "", outcome = ""] = key.split("\x00");
        lines.push(`sortie_manager_ssh_probes_total{kind="${escLabel(kind)}",outcome="${escLabel(outcome)}"} ${n}`);
      }
    }
    if (this.sshDur.size) {
      lines.push(`# HELP sortie_manager_ssh_probe_duration_seconds sortie ssh probe duration, by kind.`, `# TYPE sortie_manager_ssh_probe_duration_seconds histogram`);
      for (const kind of [...this.sshDur.keys()].sort(codepoint)) {
        const h = this.sshDur.get(kind);
        if (h) lines.push(...this.histLines("sortie_manager_ssh_probe_duration_seconds", `kind="${escLabel(kind)}"`, h));
      }
    }
    lines.push(
      `# HELP sortie_manager_ssh_probes_in_flight sortie ssh probes running now.`,
      `# TYPE sortie_manager_ssh_probes_in_flight gauge`,
      `sortie_manager_ssh_probes_in_flight ${this.sshInFlight}`,
    );
    // A name of its own: beside the total, `sum()` over one name would count every probe twice.
    byKind("sortie_manager_ssh_probes_in_flight_by_kind", "sortie ssh probes running now, by kind.", this.sshInFlightByKind);
    if (this.streamTotal.size) {
      lines.push(`# HELP sortie_manager_streams_total Streaming spawns finished, by kind and outcome.`, `# TYPE sortie_manager_streams_total counter`);
      for (const [key, n] of [...this.streamTotal].sort(([a],[b])=>codepoint(a,b))) {
        const [kind = "", outcome = ""] = key.split("\x00");
        lines.push(`sortie_manager_streams_total{kind="${escLabel(kind)}",outcome="${escLabel(outcome)}"} ${n}`);
      }
    }
    if (this.pageFailures.size) {
      lines.push(`# HELP sortie_manager_page_failures_total Failures by label: pages and assets that could not be built or served, refused sign-ins, failed websocket upgrades, internal errors.`, `# TYPE sortie_manager_page_failures_total counter`);
      for (const [label, n] of [...this.pageFailures].sort(([a],[b])=>codepoint(a,b))) {
        lines.push(`sortie_manager_page_failures_total{label="${escLabel(label)}"} ${n}`);
      }
    }
    if (this.logins.size) {
      lines.push(`# HELP sortie_manager_logins_total POST /login attempts by outcome.`, `# TYPE sortie_manager_logins_total counter`);
      for (const [outcome, n] of [...this.logins].sort(([a],[b])=>codepoint(a,b))) {
        lines.push(`sortie_manager_logins_total{outcome="${escLabel(outcome)}"} ${n}`);
      }
    }
    const uptimeRaw = (this.clock() - this.startedAt) / 1000;
    // An injected clock that runs backwards or returns NaN must not print a negative or NaN
    // uptime. The monotonic clock of production never does.
    const uptime = Number.isFinite(uptimeRaw) && uptimeRaw > 0 ? uptimeRaw : 0;
    lines.push(
      `# HELP sortie_manager_ssh_probes_waiting sortie ssh probes queued behind the concurrency bound.`,
      `# TYPE sortie_manager_ssh_probes_waiting gauge`,
      `sortie_manager_ssh_probes_waiting ${this.sshWait}`,
    );
    byKind("sortie_manager_ssh_probes_waiting_by_kind", "sortie ssh probes queued behind the concurrency bound, by kind.", this.sshWaitByKind);
    lines.push(
      // The gauge behind the 256 cap. Always present, like the ssh gauges, so an alert on a
      // missing series fires.
      `# HELP sortie_manager_streams_live Streaming spawns (terminal, desktop, telemetry) alive now.`,
      `# TYPE sortie_manager_streams_live gauge`,
      `sortie_manager_streams_live ${this.streamingLive}`,
      // Always present, so an alert on a missing series fires when the process is dead.
      `# HELP sortie_manager_process_uptime_seconds Seconds since this process started.`,
      `# TYPE sortie_manager_process_uptime_seconds gauge`,
      `sortie_manager_process_uptime_seconds ${Number(uptime.toFixed(6))}`,
    );
    if (this.sortieTotal.size) {
      lines.push(`# HELP sortie_manager_sortie_commands_total Local sortie -o json calls finished, by command and outcome.`, `# TYPE sortie_manager_sortie_commands_total counter`);
      for (const [key, n] of [...this.sortieTotal].sort(([a],[b])=>codepoint(a,b))) {
        const [cmd = "", outcome = ""] = key.split("\x00");
        lines.push(`sortie_manager_sortie_commands_total{cmd="${escLabel(cmd)}",outcome="${escLabel(outcome)}"} ${n}`);
      }
    }
    if (this.sortieDur.size) {
      lines.push(`# HELP sortie_manager_sortie_command_duration_seconds Local sortie -o json call duration, by command.`, `# TYPE sortie_manager_sortie_command_duration_seconds histogram`);
      for (const cmd of [...this.sortieDur.keys()].sort(codepoint)) {
        const h = this.sortieDur.get(cmd);
        if (h) lines.push(...this.histLines("sortie_manager_sortie_command_duration_seconds", `cmd="${escLabel(cmd)}"`, h));
      }
    }
    if (this.streamingRefused.size) {
      lines.push(`# HELP sortie_manager_streams_refused_total Streaming spawns refused at the live cap, by kind.`, `# TYPE sortie_manager_streams_refused_total counter`);
      for (const [kind, n] of [...this.streamingRefused].sort(([a],[b])=>codepoint(a,b))) {
        lines.push(`sortie_manager_streams_refused_total{kind="${escLabel(kind)}"} ${n}`);
      }
    }
    if (this.otlpIngest) {
      lines.push(`# HELP sortie_manager_otlp_spans_total OTLP spans by outcome: accepted, dropped (unusable), ignored (no review or agent run), deduped (delivered again).`, `# TYPE sortie_manager_otlp_spans_total counter`);
      lines.push(`sortie_manager_otlp_spans_total{outcome="accepted"} ${this.otlpIngest.accepted}`);
      lines.push(`sortie_manager_otlp_spans_total{outcome="dropped"} ${this.otlpIngest.dropped}`);
      lines.push(`sortie_manager_otlp_spans_total{outcome="ignored"} ${this.otlpIngest.ignored}`);
      lines.push(`sortie_manager_otlp_spans_total{outcome="deduped"} ${this.otlpIngest.deduped}`);
    }
    if (this.unhandled.size) {
      lines.push(`# HELP sortie_manager_unhandled_total Fatal unhandled rejections and exceptions captured by the global handlers, by kind.`, `# TYPE sortie_manager_unhandled_total counter`);
      for (const [kind, n] of [...this.unhandled].sort(([a],[b])=>codepoint(a,b))) {
        lines.push(`sortie_manager_unhandled_total{kind="${escLabel(kind)}"} ${n}`);
      }
    }
    if (this.telemetryAlerts.size) {
      lines.push(`# HELP sortie_manager_telemetry_alerts_total Telemetry alerts emitted (history log route), by kind.`, `# TYPE sortie_manager_telemetry_alerts_total counter`);
      for (const [kind, n] of [...this.telemetryAlerts].sort(([a],[b])=>codepoint(a,b))) {
        lines.push(`sortie_manager_telemetry_alerts_total{kind="${escLabel(kind)}"} ${n}`);
      }
    }
  }
}
