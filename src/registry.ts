import { defined } from "../defined.ts";
/**
 * This process's Prometheus series for `/metrics`: RED counters, latency
 * histograms and SSH probe gauges. Bounded labels: route, status class, outcome.
 * Kept apart from `log.ts` so the log sink stays a sink and this stays the
 * only `/metrics` surface.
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

// Bounded probe kinds: which worker asked. Anything else folds to other,
// so a caller cannot mint a series per script. `SshKind` names the closed set
// once, at the label-folding sink, so every `sshProbe` caller (`src/server.ts`)
// is checked against it at compile time: a typo'd kind fails tsc instead of
// silently folding to `other` in metrics and logs.
export type SshKind = "journal" | "scrape" | "probe" | "components" | "kill" | "artifacts" | "paseo";
const SSH_KINDS: ReadonlySet<SshKind> = new Set<SshKind>(["journal", "scrape", "probe", "components", "kill", "artifacts", "paseo"]);
// ssh outcome labels validated per `sshDone` (compiled once here, not per call).
const SSH_OUTCOME = /^(ok|timeout|spawn|error)$/;
const SSH_EXIT = /^exit_\d{1,3}$/;

// Bounded sortie/stream/page-failure labels, same folding rule: the label is
// the sortie command (first non-flag argv, see sortie.ts metricKind) or the socket kind,
// never a caller-supplied string.
const SORTIE_KINDS = new Set(["ls", "status", "pull", "rm", "prune", "doctor", "run", "schema", "info", "history", "nomad", "port"]);
// Outcome patterns for the sortie/stream counters, compiled once here, not per call (`sortieEnd`
// runs on every `sortie -o json` finish and `streamEnd` on every stream end).
const SORTIE_OUTCOME = /^(ok|timeout|spawn|error|usage|remote|internal|protocol|cancelled)$/;
const STREAM_OUTCOME = /^(ok|ended|spawn|error|refused)$/;
/** Closed stream-label set, named once: every `streamEnd`/`streamRefused` caller passes one of these, so a typo folds at tsc, not silently to `other` on `/metrics`. `term` is not a stream kind (it is the `TermData` discriminant in `server.ts`); terminal streams label `terminal`. */
export type StreamKind = "telemetry" | "desktop" | "terminal" | "stats";
const STREAM_KINDS: ReadonlySet<StreamKind> = new Set<StreamKind>(["telemetry", "desktop", "terminal", "stats"]);
const PAGE_FAILURE_LABELS = new Set(["page_build", "xterm_css", "novnc_module", "novnc_version", "fleet_metrics", "api_request", "font_file", "login_refused", "websocket_upgrade"]);

function folded(set: ReadonlySet<string>, v: string): string {
  return set.has(v) ? v : "other";
}

/**
 * Each server has isolated RED counters, latency histograms and SSH probe gauges, even in
 * multi-server tests. Bound labels to route, status class and outcome. `bindClock` binds
 * uptime once. Without its own clock, a registry passed to `startServer` uses `cfg.now` so
 * tests advance uptime, TTLs and durations together.
 */
export class Registry {
  private clock: () => number = () => performance.now();
  private bound = false;
  private http = new Map<string, number>();
  private httpErr = new Map<string, number>();
  private lat = new Map<string, Histogram>();
  private sshInFlight = 0;
  private sshWait = 0;
  // Per-kind in-flight, same accounting as the total. So an operator can tell a journal storm queued behind the bound from a scrape storm without a machine label.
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
  // Last ingest outcomes snapshot (accepted/dropped/deduped cumulative in AgentTraces); rendered
  // only once a non-disabled route has reported, so a disabled-ingest process stays silent.
  private otlpIngest: { accepted: number; dropped: number; ignored: number; deduped: number } | null = null;
  // Telemetry alerts emitted (history routes=log), by kind. Bounded to the four AlertKinds.
  private telemetryAlerts = new Map<string, number>();
  // Fatal escapes captured by the global handlers (`logUnhandled`), by kind. Bounded to the two kinds.
  private unhandled = new Map<string, number>();
  // Seconds since construction, for sortie_manager_process_uptime_seconds.
  private startedAt: number;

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
  private hist(map: Map<string, Histogram>, key: string): Histogram {
    let h = map.get(key);
    if (!h) {
      h = { buckets: BUCKETS.map(() => 0), sum: 0, count: 0 };
      map.set(key, h);
    }
    return h;
  }
  private observe(map: Map<string, Histogram>, key: string, s: number): void {
    // Cumulative buckets: bump every bound >= s. An invalid duration is no sample, never a 0 s fast probe.
    if (!Number.isFinite(s) || s < 0) return;
    const h = this.hist(map, key);
    h.sum += s;
    h.count++;
    for (let i = 0; i < BUCKETS.length; i++) if (s <= defined(BUCKETS[i])) h.buckets[i] = (h.buckets[i] ?? 0) + 1;
  }

  /** Test-only: drop every series so a suite can assert exact counts from a known-empty registry. Production never calls it. */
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

  /** Counts a probe that never started (queue-full refusal): no in-flight decrement for a start that never happened, and no duration sample: 0 s would land in the fastest bucket and a refusal storm would read as a fleet of instant probes. The counter still moves; `NaN` is the existing no-sample sentinel in `sshOutcome`. */
  sshRefused(kind = "other"): void {
    this.sshOutcome(folded(SSH_KINDS, kind), "error", NaN);
  }

  /* One finished non-ssh sortie call (ls/status/pull/rm/prune/doctor/run/up/schema/info/history/nomad). Same bounded outcome rule as SSH probes; a launch's copies each count once, so a 20-copy storm reads as 20 attempts. `cancelled` (shutdown abort) keeps its own label so a drain reads apart from failures. */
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
    // A spawn failure never claimed the gauge (streamStart runs only on a successful
    // spawn), so ending it would steal another stream's live count; the clamp only
    // hid the theft at zero. Every other outcome ends a stream that did start.
    if (outcome !== "spawn") this.streamingLive = Math.max(0, this.streamingLive - 1);
    const k = folded(STREAM_KINDS, kind);
    const label = STREAM_OUTCOME.test(outcome) ? outcome : "error";
    const key = `${k}\x00${label}`;
    this.streamTotal.set(key, (this.streamTotal.get(key) ?? 0) + 1);
  }

  /* A refused stream never started: count it without touching the live gauge. Both series move: the cap-refusal counter and streams_total refused. */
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

  /* One POST /login attempt: ok | refused. Boundedness is structural (two literals at the call site),
     so no folding: a guessing burst shows as refused climbing while ok stays flat. Successful logins
     have no HTTP RED series (the 303 is untracked like the page), so this is their only count. */
  login(outcome: "ok" | "refused"): void {
    this.logins.set(outcome, (this.logins.get(outcome) ?? 0) + 1);
  }

  /** Snapshot of cumulative OTLP ingest outcomes (accepted/dropped/ignored/deduped) from AgentTraces. */
  otlpIngestCounts(c: { accepted: number; dropped: number; ignored: number; deduped: number }): void {
    this.otlpIngest = { accepted: c.accepted, dropped: c.dropped, ignored: c.ignored, deduped: c.deduped };
  }

  /** One emitted telemetry alert, by kind (the four history AlertKinds; anything else folds to `disconnect` so no label can be minted per message). */
  telemetryAlert(kind: string): void {
    const k = kind === "disk-full" || kind === "memory-pressure" || kind === "oom" ? kind : "disconnect";
    this.telemetryAlerts.set(k, (this.telemetryAlerts.get(k) ?? 0) + 1);
  }

  /** One fatal escape captured by `logUnhandled`, by kind (unhandledRejection | uncaughtException; anything else folds to unhandledRejection so no label can be minted per error). */
  unhandledEscape(kind: string): void {
    const k = kind === "uncaughtException" ? "uncaughtException" : "unhandledRejection";
    this.unhandled.set(k, (this.unhandled.get(k) ?? 0) + 1);
  }

  private sshOutcome(k: string, outcome: string, seconds: number): void {
    // Bounded label: the caller already buckets to ok/timeout/spawn/error/exit_<code>, but an
    // exit code is only ever a small ssh status; anything else folds to `error` so a future
    // caller cannot mint a series per distinct string.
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
    // An overflowed sum renders "Infinity" without the guard, which Prometheus rejects; durations are wall time, so this is unreachable in practice, but the page must stay parseable.
    const sum = Number.isFinite(h.sum) ? Number(h.sum.toFixed(6)) : 0;
    out.push(`${name}_sum{${labels}} ${sum}`, `${name}_count{${labels}} ${h.count}`);
    return out;
  }

  renderInto(lines: string[]): void {
    /** One gauge per kind above zero, sorted for a stable page: a zero series per kind would be five idle gauges. */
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
    // Under a name of their own: beside the total, `sum()` over one name counts every probe twice.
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
    // A stepped or faulty clock (an injected test clock run backwards, NaN) must not emit a
    // negative or NaN gauge: Prometheus gauges are non-negative durations here, and -5 s reads
    // as a broken scraper rather than an uptime. Production's monotonic clock never does this.
    const uptime = Number.isFinite(uptimeRaw) && uptimeRaw > 0 ? uptimeRaw : 0;
    lines.push(
      `# HELP sortie_manager_ssh_probes_waiting sortie ssh probes queued behind the concurrency bound.`,
      `# TYPE sortie_manager_ssh_probes_waiting gauge`,
      `sortie_manager_ssh_probes_waiting ${this.sshWait}`,
    );
    byKind("sortie_manager_ssh_probes_waiting_by_kind", "sortie ssh probes queued behind the concurrency bound, by kind.", this.sshWaitByKind);
    lines.push(
      // Streaming spawns alive now (`/ws/term`, `/ws/desktop`, collector streams): the saturation
      // gauge behind the 256 cap, always present like the ssh gauges so a scraper alerting on a
      // missing series pages instead of going quiet.
      `# HELP sortie_manager_streams_live Streaming spawns (terminal, desktop, telemetry) alive now.`,
      `# TYPE sortie_manager_streams_live gauge`,
      `sortie_manager_streams_live ${this.streamingLive}`,
      // Uptime is this process's own lifetime, not a fleet signal: always present so a scraper alerting on a missing series pages on a dead process instead of going quiet.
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
      lines.push(`# HELP sortie_manager_otlp_spans_total OTLP spans by ingest outcome (accepted stored, dropped unusable, ignored not a review or agent run, deduped re-delivery).`, `# TYPE sortie_manager_otlp_spans_total counter`);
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
