import { defined } from "../defined.ts";
import { expect, test } from "bun:test";
import { errMessage } from "../src/error.ts";
import { errFields, logLine, logUnhandled } from "../src/log.ts";
import { requestId, withRequestId } from "../src/requestid.ts";
import { bindProcessContext, clearProcessContext, currentLogCapture, currentLogClock, currentRegistry, currentRequestId, enterRequest, ridField, runInRequest } from "../src/requestctx.ts";
import { LogSearch, logQuery } from "../src/log-search.ts";
import { routeOf } from "../src/route.ts";
import { Registry } from "../src/registry.ts";
import { captureStderr } from "./fixtures/capture-stderr.ts";

test("ridField is empty outside a request and carries the bound rid inside one", async () => {
  expect(ridField()).toEqual({});
  const reg = new Registry();
  await runInRequest("rid-field-1", reg, async () => {
    expect(ridField()).toEqual({ rid: "rid-field-1" });
  });
  await runInRequest("", reg, async () => {
    expect(ridField()).toEqual({});
  });
});

test("Registry counts logins by outcome and login_refused page failures", () => {
  const r = new Registry();
  r.login("ok");
  r.login("refused");
  r.login("refused");
  r.pageFailure("login_refused");
  const lines: string[] = [];
  r.renderInto(lines);
  const text = lines.join("\n");
  expect(text).toContain('sortie_manager_logins_total{outcome="ok"} 1');
  expect(text).toContain('sortie_manager_logins_total{outcome="refused"} 2');
  expect(text).toContain('sortie_manager_page_failures_total{label="login_refused"} 1');
  expect(text).toMatch(/# HELP sortie_manager_page_failures_total [^\n]*refused sign-ins/);
  r.reset();
  const after: string[] = [];
  r.renderInto(after);
  expect(after.join("\n")).not.toContain("sortie_manager_logins_total");
});

test("Registry counts unhandled escapes by kind and folds unknown kinds", () => {
  const r = new Registry();
  r.unhandledEscape("unhandledRejection");
  r.unhandledEscape("uncaughtException");
  r.unhandledEscape("other-kind" as never); // hostile wire spelling folds to `other`
  const lines: string[] = [];
  r.renderInto(lines);
  const text = lines.join("\n");
  expect(text).toContain('sortie_manager_unhandled_total{kind="unhandledRejection"} 2');
  expect(text).toContain('sortie_manager_unhandled_total{kind="uncaughtException"} 1');
  r.reset();
  const after: string[] = [];
  r.renderInto(after);
  expect(after.join("\n")).not.toContain("sortie_manager_unhandled_total");
});

test("logUnhandled counts the escape on the bound registry", () => {
  const reg = new Registry();
  const { lines: seen, restore } = captureStderr();
  try {
    runInRequest("rid-escape-1", reg, () => logUnhandled("uncaughtException", new Error("boom")));
    logUnhandled("unhandledRejection", new Error("outside request"));
  } finally { restore(); }
  expect(seen).toHaveLength(2);
  const lines: string[] = [];
  reg.renderInto(lines);
  expect(lines.join("\n")).toContain('sortie_manager_unhandled_total{kind="uncaughtException"} 1');
  expect(lines.join("\n")).not.toContain("unhandledRejection");
});

test("logLine writes one JSON object with ts, level, msg and fields", () => {
  const lines: string[] = [];
  logLine("warn", "ssh probe failed", { id: "20261211-122115", exitCode: 255 }, (l) => lines.push(l));
  expect(lines).toHaveLength(1);
  const o = JSON.parse(lines[0] ?? "{}") as Record<string, unknown>;
  expect(o.level).toBe("warn");
  expect(o.msg).toBe("ssh probe failed");
  expect(o.id).toBe("20261211-122115");
  expect(o.exitCode).toBe(255);
  expect(String(o.ts)).toMatch(/^\d{4}-\d{2}-\d{2}T/);
});

test("logLine stamps an injected instant verbatim, so a fixed clock replays byte-for-byte", () => {
  const lines: string[] = [];
  const at = Date.parse("2026-12-11T13:40:00Z");
  logLine("warn", "ssh probe failed", { id: "20261211-122115" }, (l) => lines.push(l), () => at);
  logLine("warn", "ssh probe failed", { id: "20261211-122115" }, (l) => lines.push(l), () => at);
  expect(lines[0]).toBe(lines[1]);
  expect((JSON.parse(lines[0] ?? "{}") as Record<string, unknown>).ts).toBe("2026-12-11T13:40:00.000Z");
  // No clock passed: the production default is still the wall clock.
  const live: string[] = [];
  logLine("info", "ready", {}, (l) => live.push(l));
  expect(String((JSON.parse(live[0] ?? "{}") as Record<string, unknown>).ts)).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  // An unnameable instant (past the last `Date`, or non-finite) reads as no instant, not a dropped line.
  const odd: string[] = [];
  logLine("info", "x", {}, (l) => odd.push(l), () => Infinity);
  logLine("info", "y", {}, (l) => odd.push(l), () => 8640000000000001);
  expect(odd).toHaveLength(2);
  expect((JSON.parse(odd[0] ?? "{}") as Record<string, unknown>).ts).toBeNull();
  expect((JSON.parse(odd[1] ?? "{}") as Record<string, unknown>).ts).toBeNull();
});

test("errFields keeps only the redacted message for errors, stringifies the rest", () => {
  // No stack field: the log rows also feed the /api/logs ring served to the page, and a
  // stack carries absolute install paths (and any value the Error captured) past the
  // redactor's credential shapes.
  const f = errFields(new Error("boom"));
  expect(f.error).toBe("boom");
  expect("stack" in f).toBe(false);
  expect(errFields("plain").error).toBe("plain");
  // A lone surrogate from parsed JSON text ("\\ud800") takes the sink's clean here too: the
  // same rows feed the /api/logs ring (Response.json), which never passes the logLine clean.
  expect(errFields(new Error("\ud800 boom")).error).toBe("\ufffd boom");
  expect(errFields("\ud800x").error).toBe("\ufffdx");
  // A non-Error whose String() throws reads as an unnameable error instead of propagating
  // out of errFields (logUnhandled's catch would drop the escape line whole).
  expect(errFields({ toString() { throw new Error("hostile"); } }).error).toBe("unnameable error");
});

test("errMessage renders Errors by message and everything else by String()", () => {
  expect(errMessage(new Error("boom"))).toBe("boom");
  expect(errMessage("plain")).toBe("plain");
  expect(errMessage(42)).toBe("42");
  expect(errMessage(null)).toBe("null");
  expect(errMessage(undefined)).toBe("undefined");
  expect(errMessage({ toString: () => "custom" })).toBe("custom");
  // A hostile non-Error (throwing toString/Symbol.toPrimitive) or an Error with a
  // throwing message getter reads as the unnameable error errFields names, never a
  // throw: provisioning's worker catch formats its cause through errMessage, and a
  // throw there leaked the copy's slot and stranded the job running.
  expect(errMessage({ toString() { throw new Error("hostile"); } })).toBe("unnameable error");
  expect(errMessage({ [Symbol.toPrimitive]() { throw new Error("hostile"); } })).toBe("unnameable error");
  const evil = new Error("x");
  Object.defineProperty(evil, "message", { get() { throw new Error("evil getter"); } });
  expect(errMessage(evil)).toBe("unnameable error");
  expect(errFields(evil).error).toBe("unnameable error");
});

test("requestId accepts a bounded inbound id and mints otherwise", () => {
  expect(requestId(new Headers({ "x-request-id": "abc-123" }))).toBe("abc-123");
  const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
  // The default mint is crypto.randomUUID: a bare length>8 check passed for
  // any string (e.g. "x" padded, a timestamp, the echoed invalid inbound),
  // letting a broken mint that echoes header bytes through unnoticed.
  expect(requestId(new Headers({ "x-request-id": "has spaces and/slashes" }))).toMatch(uuidRe);
  expect(requestId(new Headers())).toMatch(uuidRe);
});

test("requestId mints from the injected source when given one, else crypto", () => {
  let n = 0;
  const mint = () => `rid-${++n}`;
  expect(requestId(new Headers(), mint)).toBe("rid-1");
  expect(requestId(new Headers({ "x-request-id": "has spaces/and slashes" }), mint)).toBe("rid-2");
  // A valid inbound id wins and does not consume the counter.
  expect(requestId(new Headers({ "x-request-id": "abc-123" }), mint)).toBe("abc-123");
  expect(requestId(new Headers(), mint)).toBe("rid-3");
  // Default stays a crypto UUID (log pivot only; never a credential).
  expect(requestId(new Headers())).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
});

test("routeOf collapses session ids and allowlists shapes so cardinality stays bounded", () => {
  expect(routeOf("/api/sessions/20261211-122115/probe")).toBe("/api/sessions/:id/probe");
  expect(routeOf("/api/sessions/20261211-122115")).toBe("/api/sessions/:id");
  expect(routeOf("/api/sessions")).toBe("/api/sessions");
  expect(routeOf("/api/gauntlet")).toBe("/api/gauntlet");
  expect(routeOf("/api/perf")).toBe("/api/perf");
  expect(routeOf("/api/meta")).toBe("/api/meta");
  expect(routeOf("/api/prune")).toBe("/api/prune");
  expect(routeOf("/api/doctor")).toBe("/api/doctor");
  expect(routeOf("/api/launch")).toBe("/api/launch");
  expect(routeOf("/api/profiles")).toBe("/api/profiles");
  // Every FIXED_ROUTES member is pinned here: a new fixed route fails until it is
  // named, so it cannot ship outside the deny-side matrix in tests/server.test.ts.
  expect(routeOf("/api/history")).toBe("/api/history");
  expect(routeOf("/api/logs")).toBe("/api/logs");
  expect(routeOf("/api/nomad")).toBe("/api/nomad");
  expect(routeOf("/api/provisioning")).toBe("/api/provisioning");
  expect(routeOf("/api/otlp/v1/traces")).toBe("/api/otlp/v1/traces");
  expect(routeOf("/api/sessions/20261211-122115/paseo")).toBe("/api/sessions/:id/paseo");
  expect(routeOf("/api/sessions/20261211-122115/artifacts")).toBe("/api/sessions/:id/artifacts");
  expect(routeOf("/api/sessions/20261211-122115/timeline")).toBe("/api/sessions/:id/timeline");
  expect(routeOf("/api/provisioning/3f9a1b2c-1234-4abc-8def-0123456789ab")).toBe("/api/provisioning/:id");
  // Legacy session ids collapse too; a trailing slash or unknown sub-action is no route.
  expect(routeOf("/api/sessions/1211-122115/components")).toBe("/api/sessions/:id/components");
  expect(routeOf("/api/sessions/20261211-122115/")).toBe("other");
  expect(routeOf("/api/sessions/20261211-122115/evil")).toBe("other");
  expect(routeOf("/api/profiles/demo")).toBe("/api/profiles/:name");
  // Profile names are 1-40 chars (PROFILE_NAME in profiles.ts); a 41-char name is a
  // validation failure the server still answers on this route, so it labels the same.
  expect(routeOf(`/api/profiles/${"a".repeat(41)}`)).toBe("/api/profiles/:name");
  // Any over-long name labels the same, not only up to a length cap: a 65-char name is
  // answered by the same validation failure, and "other" would hide it from the series.
  expect(routeOf(`/api/profiles/${"a".repeat(65)}`)).toBe("/api/profiles/:name");
  expect(routeOf(`/api/profiles/${"a".repeat(5000)}`)).toBe("/api/profiles/:name");
  expect(routeOf("/metrics")).toBe("/metrics");
  expect(routeOf("/healthz")).toBe("/healthz");
  expect(routeOf("/ws/term")).toBe("/ws/term");
  expect(routeOf("/ws/stats")).toBe("/ws/stats");
  expect(routeOf("/ws/launch")).toBe("/ws/launch");
  expect(routeOf("/ws/desktop")).toBe("/ws/desktop");
  expect(routeOf("/ws/evil")).toBe("other");
  expect(routeOf("/")).toBe("other");
  // Malformed or hostile paths never mint a series.
  expect(routeOf("/api/sessions/not-an-id")).toBe("other");
  expect(routeOf("/api/sessions/x;reboot/components")).toBe("other");
  expect(routeOf("/api/profiles/..%2Fx")).toBe("other");
});

test("Registry buckets statuses by hundred, folding out-of-range to 0xx", () => {
  const r = new Registry();
  for (const s of [200, 404, 503, -5, 99, 600, 1e308, NaN]) r.observeHttp("/api/sessions", s, 0.01);
  const lines: string[] = [];
  r.renderInto(lines);
  const text = lines.join("\n");
  expect(text).toContain('sortie_manager_http_requests_total{route="/api/sessions",status="2xx"} 1');
  expect(text).toContain('sortie_manager_http_requests_total{route="/api/sessions",status="4xx"} 1');
  expect(text).toContain('sortie_manager_http_requests_total{route="/api/sessions",status="5xx"} 1');
  // Out-of-range statuses fold to the unknown bucket instead of minting labels like "1e+306xx" or "-1xx".
  expect(text).toContain('sortie_manager_http_requests_total{route="/api/sessions",status="0xx"} 5');
});

test("Registry renders RED counters, latency histograms and SSH series, gauge always present", () => {
  const r = new Registry();
  r.observeHttp("/api/sessions", 200, 0.01);
  r.observeHttp("/api/sessions", 200, 0.02);
  r.observeHttp("/api/sessions/:id/probe", 502, 1.5);
  r.sshStart("journal");
  r.sshQueued();
  r.sshEnd("ok", 0.5, "journal");
  r.sshDequeued();
  const lines: string[] = [];
  r.renderInto(lines);
  const text = lines.join("\n");
  expect(text).toContain('sortie_manager_http_requests_total{route="/api/sessions",status="2xx"} 2');
  expect(text).toContain('sortie_manager_http_requests_total{route="/api/sessions/:id/probe",status="5xx"} 1');
  expect(text).toContain('sortie_manager_http_errors_total{route="/api/sessions/:id/probe",status="5xx"} 1');
  expect(text).toContain('sortie_manager_http_request_duration_seconds_bucket{route="/api/sessions",le="0.01"} 1');
  expect(text).toContain('sortie_manager_http_request_duration_seconds_bucket{route="/api/sessions",le="+Inf"} 2');
  expect(text).toContain('sortie_manager_http_request_duration_seconds_count{route="/api/sessions"} 2');
  expect(text).toContain('sortie_manager_ssh_probes_total{kind="journal",outcome="ok"} 1');
  expect(text).toContain('sortie_manager_ssh_probe_duration_seconds_count{kind="journal"} 1');
  expect(text).toContain("sortie_manager_ssh_probes_in_flight 0");
  expect(text).toContain("sortie_manager_ssh_probes_waiting 0");
  r.otlpIngestCounts({ accepted: 3, dropped: 2, ignored: 4, deduped: 1 });
  r.telemetryAlert("disk-full");
  r.telemetryAlert("oom");
  r.telemetryAlert("bogus-kind");
  const lines2: string[] = [];
  r.renderInto(lines2);
  const text2 = lines2.join("\n");
  expect(text2).toContain('sortie_manager_otlp_spans_total{outcome="accepted"} 3');
  expect(text2).toContain('sortie_manager_otlp_spans_total{outcome="dropped"} 2');
  expect(text2).toContain('sortie_manager_otlp_spans_total{outcome="ignored"} 4');
  expect(text2).toContain('sortie_manager_otlp_spans_total{outcome="deduped"} 1');
  expect(text2).toContain('sortie_manager_telemetry_alerts_total{kind="disk-full"} 1');
  expect(text2).toContain('sortie_manager_telemetry_alerts_total{kind="disconnect"} 1');
  // No fleet label leaks onto this process's own series.
  expect(text).not.toContain('machine="');
});

test("Registry ssh outcomes stay a bounded label set: an unlisted outcome folds to error", () => {
  const r = new Registry();
  r.sshStart("journal");
  r.sshEnd("exit_255", 0.1, "journal");
  r.sshStart("scrape");
  r.sshEnd(`exit_${"9".repeat(40)}`, 0.1, "scrape");
  r.sshStart("machine-20261211-122115");
  r.sshEnd("machine-20261211-122115", 0.1, "machine-20261211-122115");
  const lines: string[] = [];
  r.renderInto(lines);
  const text = lines.join("\n");
  expect(text).toContain('sortie_manager_ssh_probes_total{kind="journal",outcome="exit_255"} 1');
  expect(text).toContain('sortie_manager_ssh_probes_total{kind="scrape",outcome="error"} 1');
  expect(text).toContain('sortie_manager_ssh_probes_total{kind="other",outcome="error"} 1');
  expect(text).not.toContain("20261211-122115");
  // Every allowlisted kind keeps its own label; anything else folds to other.
  const kinds = new Registry();
  for (const k of ["journal", "scrape", "probe", "components", "kill", "artifacts", "paseo", "machine-20261211-122115", ""]) {
    kinds.sshEnd("ok", 0.1, k);
  }
  const kindLines: string[] = [];
  kinds.renderInto(kindLines);
  const kindText = kindLines.join("\n");
  for (const k of ["journal", "scrape", "probe", "components", "kill", "artifacts", "paseo"]) {
    expect(kindText).toContain(`sortie_manager_ssh_probes_total{kind="${k}",outcome="ok"} 1`);
  }
  expect(kindText).toContain('sortie_manager_ssh_probes_total{kind="other",outcome="ok"} 2');
});

test("Registry histogram sums stay finite for NaN, negative and infinite durations", () => {
  const r = new Registry();
  r.observeHttp("/api/sessions", 200, NaN);
  r.observeHttp("/api/sessions", 200, -1);
  r.observeHttp("/api/sessions", 200, Infinity);
  r.sshEnd("ok", NaN, "journal");
  const lines: string[] = [];
  r.renderInto(lines);
  const text = lines.join("\n");
  // Invalid durations are no samples: the histogram series is absent, not zeroed.
  // The request counter still counts the requests.
  expect(text).not.toContain("sortie_manager_http_request_duration_seconds");
  expect(text).not.toContain("sortie_manager_ssh_probe_duration_seconds");
  expect(text).toContain('sortie_manager_http_requests_total{route="/api/sessions",status="2xx"} 3');
  expect(text).toContain('sortie_manager_ssh_probes_total{kind="journal",outcome="ok"} 1');
  expect(text).not.toContain("NaN");
  expect(text).not.toContain("Infinity");
});

test("ssh in-flight splits by kind while running, and the total stays", () => {
  const r = new Registry();
  r.sshStart("journal");
  r.sshStart("journal");
  r.sshStart("scrape");
  const lines: string[] = [];
  r.renderInto(lines);
  const text = lines.join("\n");
  expect(text).toContain("sortie_manager_ssh_probes_in_flight 3");
  expect(text).toContain('sortie_manager_ssh_probes_in_flight_by_kind{kind="journal"} 2');
  expect(text).toContain('sortie_manager_ssh_probes_in_flight_by_kind{kind="scrape"} 1');
  r.sshEnd("ok", 0.1, "journal");
  const after: string[] = [];
  r.renderInto(after);
  const afterText = after.join("\n");
  expect(afterText).not.toContain('sortie_manager_ssh_probes_in_flight_by_kind{kind="journal"} 2');
  // An end for a kind with nothing running clamps at zero instead of going negative.
  r.sshEnd("ok", 0.1, "journal");
  r.sshEnd("ok", 0.1, "journal");
  const settled: string[] = [];
  r.renderInto(settled);
  expect(settled.join("\n")).toContain("sortie_manager_ssh_probes_in_flight_by_kind{kind=\"scrape\"} 1");
});

test("process uptime is always present", () => {
  const r = new Registry();
  const lines: string[] = [];
  r.renderInto(lines);
  const text = lines.join("\n");
  expect(text).toContain("sortie_manager_process_uptime_seconds ");
  // Read right after the start it can be a plain 0.
  const m = /sortie_manager_process_uptime_seconds (\d+(?:\.\d+)?)$/m.exec(text);
  expect(Number(m?.[1])).toBeLessThan(60);
});

test("Registry constructed without a clock takes the server clock on bindClock, and only once", () => {
  let t = 1_000_000;
  const r = new Registry();
  r.bindClock(() => t);
  const uptime = () => {
    const lines: string[] = [];
    r.renderInto(lines);
    return Number(/sortie_manager_process_uptime_seconds (\d+(?:\.\d+)?)/.exec(lines.join("\n"))?.[1]);
  };
  expect(uptime()).toBe(0);
  t += 90_000;
  expect(uptime()).toBe(90);
  // A second bind is a no-op: the first bound clock (the server's) keeps ownership.
  let other = 5_000_000;
  r.bindClock(() => other);
  other += 90_000;
  expect(uptime()).toBe(90);
  // An explicit constructor clock is already bound and also wins over a later bind.
  let own = 2_000_000;
  const owned = new Registry(() => own);
  owned.bindClock(() => t);
  const ownUptime = () => {
    const lines: string[] = [];
    owned.renderInto(lines);
    return Number(/sortie_manager_process_uptime_seconds (\d+(?:\.\d+)?)/.exec(lines.join("\n"))?.[1]);
  };
  own += 30_000;
  expect(ownUptime()).toBe(30);
});

test("Registry uptime follows an injected clock, and reset re-bases it on that clock", () => {
  let t = 1_000;
  const r = new Registry(() => t);
  t += 5_000;
  const lines: string[] = [];
  r.renderInto(lines);
  expect(/sortie_manager_process_uptime_seconds (\d+(?:\.\d+)?)/.exec(lines.join("\n"))?.[1]).toBe("5");
  t += 3_600_000;
  r.reset(); // re-bases startedAt on the injected clock
  const later: string[] = [];
  r.renderInto(later);
  expect(/sortie_manager_process_uptime_seconds (\d+(?:\.\d+)?)/.exec(later.join("\n"))?.[1]).toBe("0");
});

test("Registry uptime never goes negative or NaN when the clock steps backwards", () => {
  let t = 10_000;
  const r = new Registry(() => t);
  const up = () => {
    const lines: string[] = [];
    r.renderInto(lines);
    return /^sortie_manager_process_uptime_seconds (\S+)$/m.exec(lines.join("\n"))?.[1];
  };
  t = 5_000; // stepped backwards: no negative gauge
  expect(up()).toBe("0");
  t = Number.NaN; // faulty clock: no NaN series Prometheus would reject
  expect(up()).toBe("0");
});

test("logLine replaces lone surrogates but keeps valid astral pairs", () => {
  const lines: string[] = [];
  logLine("warn", "a\ud800b\u{1f600}c", { stderr: "x\udc00y", n: 3 }, (l) => lines.push(l));
  expect(lines[0]).not.toContain("\\ud800");
  expect(lines[0]).not.toContain("\\udc00");
  const o = JSON.parse(lines[0] ?? "{}") as Record<string, unknown>;
  expect(o.msg).toBe("a\uFFFDb\u{1f600}c");
  expect(o.stderr).toBe("x\uFFFDy");
});

test("histogram buckets match the per-bucket scan at every bound and between them", () => {
  // The binary-search suffix bump (45cd2b2) claims the same counts as scanning every
  // bound. Pin it against that scan, at each bound's exact value and just either side:
  // an off-by-one search (`<` for `<=`) only shows at exact bounds.
  const BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30];
  const samples = [0, ...BUCKETS.flatMap((b) => [b * 0.999999, b, b * 1.000001]), 31, 1e6];
  const ref = BUCKETS.map((bound) => samples.filter((s) => s <= bound).length);
  const r = new Registry();
  for (const s of samples) {
    r.observeHttp("/api/sessions", 200, s);
    r.sshEnd("ok", s, "journal");
  }
  const lines: string[] = [];
  r.renderInto(lines);
  const text = lines.join("\n");
  BUCKETS.forEach((bound, i) => {
    expect(text).toContain(`sortie_manager_http_request_duration_seconds_bucket{route="/api/sessions",le="${bound}"} ${ref[i]}`);
    expect(text).toContain(`sortie_manager_ssh_probe_duration_seconds_bucket{kind="journal",le="${bound}"} ${ref[i]}`);
  });
  expect(text).toContain(`sortie_manager_http_request_duration_seconds_count{route="/api/sessions"} ${samples.length}`);
  expect(text).toContain(`sortie_manager_ssh_probe_duration_seconds_count{kind="journal"} ${samples.length}`);
  expect(text).toContain(`sortie_manager_ssh_probe_duration_seconds_sum{kind="journal"} ${Number(samples.reduce((a, b) => a + b, 0).toFixed(6))}`);
});

test("a refused probe counts once under its kind and never touches in-flight", () => {
  const r = new Registry();
  r.sshStart("journal");
  // The queue-full refusal in sshProbe: no start, so no in-flight decrement, and
  // the outcome lands under the probe's kind, not a minted "other" series.
  r.sshRefused("journal");
  const lines: string[] = [];
  r.renderInto(lines);
  const text = lines.join("\n");
  // A refusal is no duration sample: 0 s would read as an instant probe in the
  // fastest bucket, so a queue-full storm would mask itself in the histogram.
  expect(text).not.toContain("sortie_manager_ssh_probe_duration_seconds");
  expect(text).toContain(`sortie_manager_ssh_probes_total{kind="journal",outcome="error"} 1`);
  expect(text).not.toContain(`kind="other"`);
  expect(text).toContain("sortie_manager_ssh_probes_in_flight 1");
  expect(text).toContain(`sortie_manager_ssh_probes_in_flight_by_kind{kind="journal"} 1`);
});

test("runInRequest binds rid and registry for one async handling, and nothing outside it", async () => {
  const reg = new Registry();
  // A process default from an earlier file's live server (shared process) must not
  // masquerade as this lane's context: clear it for the assertions below.
  clearProcessContext();
  expect(currentRequestId()).toBeNull();
  expect(currentRegistry()).toBeNull();
  const seen = await runInRequest("rid-1", reg, async () => {
    await new Promise((r) => setTimeout(r, 1));
    return { rid: currentRequestId(), same: currentRegistry() === reg };
  });
  expect(seen).toEqual({ rid: "rid-1", same: true });
  expect(currentRequestId()).toBeNull();
  // Concurrent requests keep their own ids: no cross-request bleed through the shared store.
  const both = await Promise.all([
    runInRequest("slow", reg, async () => { await new Promise((r) => setTimeout(r, 15)); return currentRequestId(); }),
    runInRequest("fast", reg, async () => currentRequestId()),
  ]);
  expect(both).toEqual(["slow", "fast"]);
  await runInRequest("entered", reg, async () => {
    expect(currentRequestId()).toBe("entered");
    expect(currentRegistry()).toBe(reg);
  });
});

test("enterRequest binds rid and registry for the handler's async lane", async () => {
  const reg = new Registry();
  clearProcessContext();
  expect(currentRequestId()).toBeNull();
  expect(currentRegistry()).toBeNull();
  const seen = await (async () => {
    enterRequest("rid-fetch", reg);
    await new Promise((r) => setTimeout(r, 1));
    return { rid: currentRequestId(), same: currentRegistry() === reg };
  })();
  expect(seen).toEqual({ rid: "rid-fetch", same: true });
  // enterWith has no scoped exit: the binding lingers for this async lane (which is
  // the fetch handler's design). Re-enter with an empty store so later tests in
  // this file start clean.
  enterRequest("", null);
  expect(currentRequestId()).toBe("");
  expect(currentRegistry()).toBeNull();
  await runInRequest("x", reg, async () => {
    enterRequest("y", null);
    expect(currentRequestId()).toBe("y");
  });
});

test("enterRequest's captureLog feeds logLine to the log ring, and runInRequest carries none", async () => {
  const reg = new Registry();
  const captured: Array<Record<string, unknown>> = [];
  const sink: string[] = [];
  clearProcessContext();
  expect(currentLogCapture()).toBeUndefined();
  await (async () => {
    enterRequest("rid-ring-1", reg, (entry) => captured.push({ ...entry }));
    expect(currentLogCapture()).toBeDefined();
    logLine("warn", "probe failed", { rid: "rid-ring-1" }, (l) => sink.push(l));
    await new Promise((r) => setTimeout(r, 1));
    logLine("info", "still bound", {}, (l) => sink.push(l));
  })();
  // The /api/logs pivot: the same entry reaches both stderr and the ring. Dropping
  // the captureLog bind (or the currentLogCapture call in logLine) silently breaks it.
  expect(captured).toHaveLength(2);
  expect(captured[0]).toMatchObject({ level: "warn", msg: "probe failed", rid: "rid-ring-1" });
  expect(captured[1]).toMatchObject({ level: "info", msg: "still bound" });
  expect(sink).toHaveLength(2);
  expect(JSON.parse(defined(sink[0])).msg).toBe("probe failed");
  // runInRequest binds no capture: nested request work never double-appends to the ring.
  await runInRequest("rid-ring-2", reg, async () => {
    expect(currentLogCapture()).toBeUndefined();
    logLine("info", "uncaptured", {}, () => {});
  });
  expect(captured).toHaveLength(2);
  enterRequest("", null);
});

test("currentLogClock is the bound request clock only inside a request that bound one", async () => {
  // logLine stamps through currentLogClock when no explicit now is passed
  // (src/log.ts): a replayed request must stamp its injected instant on every
  // deep call, and a request that bound no clock must fall back to wall time,
  // never to another request's clock (or the previous test's lingering store).
  const at = Date.parse("2026-12-11T13:40:00Z");
  const clock = () => at;
  const reg = new Registry();
  await runInRequest("clock-1", reg, async () => {
    expect(currentLogClock()).toBeUndefined();
  });
  await runInRequest("clock-2", reg, async () => {
    expect(currentLogClock()).toBe(clock);
    const lines: string[] = [];
    logLine("info", "deep call", {}, (l) => lines.push(l), undefined);
    expect((JSON.parse(lines[0] ?? "{}") as Record<string, unknown>).ts).toBe("2026-12-11T13:40:00.000Z");
    // An explicit now still wins over the bound clock.
    const other = Date.parse("2026-12-11T14:00:00Z");
    logLine("info", "explicit", {}, (l) => lines.push(l), () => other);
    expect((JSON.parse(lines[1] ?? "{}") as Record<string, unknown>).ts).toBe("2026-12-11T14:00:00.000Z");
  }, clock);
  // enterRequest's clock (the fetch-handler lane) binds the same way.
  await (async () => {
    enterRequest("clock-3", null, undefined, clock);
    expect(currentLogClock()).toBe(clock);
    enterRequest("", null);
    expect(currentLogClock()).toBeUndefined();
  })();
});

test("withRequestId stamps the header on the same response and overwrites a stale one", () => {
  const res = new Response("ok");
  expect(withRequestId(res, "rid-1")).toBe(res);
  expect(res.headers.get("x-request-id")).toBe("rid-1");
  withRequestId(res, "rid-2");
  expect(res.headers.get("x-request-id")).toBe("rid-2");
});

test("Registry counts local sortie calls by command and outcome, labels stay bounded", () => {
  const r = new Registry();
  r.sortieEnd("ls", "ok", 0.01);
  r.sortieEnd("rm", "remote", 0.2);
  r.sortieEnd("run", "spawn", 0.001);
  r.sortieEnd("ls", "timeout", 60);
  // A machine id or a hostile outcome in command position folds, never mints a series.
  r.sortieEnd("machine-20261211-122115", "ok", 0.1);
  r.sortieEnd("ls", "machine-20261211-122115", 0.1);
  r.sortieEnd("ls", `exit_${"9".repeat(40)}`, 0.1);
  // A no-sample outcome still moves the counter, not the histogram.
  r.sortieEnd("prune", "error", NaN);
  r.sortieEnd("info", "ok", 0.01);
  r.sortieEnd("history", "cancelled", 0.01);
  r.sortieEnd("nomad", "error", 0.01);
  r.sortieEnd("port", "ok", 0.01);
  const lines: string[] = [];
  r.renderInto(lines);
  const text = lines.join("\n");
  expect(text).toContain("sortie_manager_sortie_commands_total{cmd=\"ls\",outcome=\"ok\"} 1");
  expect(text).toContain("sortie_manager_sortie_commands_total{cmd=\"rm\",outcome=\"remote\"} 1");
  expect(text).toContain("sortie_manager_sortie_commands_total{cmd=\"run\",outcome=\"spawn\"} 1");
  expect(text).toContain("sortie_manager_sortie_commands_total{cmd=\"ls\",outcome=\"timeout\"} 1");
  expect(text).toContain("sortie_manager_sortie_commands_total{cmd=\"other\",outcome=\"ok\"} 1");
  expect(text).toContain("sortie_manager_sortie_commands_total{cmd=\"ls\",outcome=\"error\"} 2");
  expect(text).toContain("sortie_manager_sortie_commands_total{cmd=\"prune\",outcome=\"error\"} 1");
  expect(text).toContain("sortie_manager_sortie_command_duration_seconds_count{cmd=\"ls\"} 4");
  expect(text).toContain("sortie_manager_sortie_command_duration_seconds_count{cmd=\"rm\"} 1");
  expect(text).toContain("sortie_manager_sortie_commands_total{cmd=\"info\",outcome=\"ok\"} 1");
  expect(text).toContain("sortie_manager_sortie_commands_total{cmd=\"history\",outcome=\"cancelled\"} 1");
  expect(text).toContain("sortie_manager_sortie_commands_total{cmd=\"nomad\",outcome=\"error\"} 1");
  expect(text).toContain("sortie_manager_sortie_commands_total{cmd=\"port\",outcome=\"ok\"} 1");
  expect(text).not.toContain("20261211-122115");
  expect(text).not.toContain("NaN");
});

test("Registry streams gauge tracks live claims and refusals by bounded kind", () => {
  const r = new Registry();
  const lines: string[] = [];
  r.renderInto(lines);
  // Always present, like the ssh gauges: a dead process must read as a missing series.
  expect(lines.join("\n")).toContain("sortie_manager_streams_live 0");
  r.streamStart();
  r.streamStart();
  r.streamEnd("terminal");
  r.streamRefused("terminal");
  r.streamRefused("stats");
  r.streamRefused("machine-20261211-122115" as never); // hostile wire spelling folds to `other`
  const after: string[] = [];
  r.renderInto(after);
  const text = after.join("\n");
  expect(text).toContain("sortie_manager_streams_live 1");
  expect(text).toContain("sortie_manager_streams_refused_total{kind=\"terminal\"} 1");
  expect(text).toContain("sortie_manager_streams_refused_total{kind=\"stats\"} 1");
  expect(text).toContain("sortie_manager_streams_refused_total{kind=\"other\"} 1");
  expect(text).not.toContain("20261211-122115");
  // Ends clamp at zero; reset drops every new series too.
  r.streamEnd("terminal");
  r.streamEnd("terminal");
  r.reset();
  const settled: string[] = [];
  r.renderInto(settled);
  const settledText = settled.join("\n");
  expect(settledText).toContain("sortie_manager_streams_live 0");
  expect(settledText).not.toContain("sortie_manager_streams_refused_total");
  expect(settledText).not.toContain("sortie_manager_sortie_commands_total");
});

test("Registry histogram sum stays finite when durations overflow the sum", () => {
  const r = new Registry();
  for (let i = 0; i < 5; i++) r.observeHttp("/x", 200, 1e308);
  const lines: string[] = [];
  r.renderInto(lines);
  const text = lines.join("\n");
  expect(text).not.toContain("Infinity");
  expect(text).not.toContain("NaN");
  expect(text).toContain('sortie_manager_http_request_duration_seconds_count{route="/x"} 5');
});

test("Registry counts sortie calls, streams and page failures under bounded labels, and reset clears them", () => {
  const r = new Registry();
  r.sortieEnd("ls", "ok", 0.01);
  r.sortieEnd("run", "spawn", 0.001);
  r.sortieEnd("machine-20261211-122115", "machine-20261211-122115", 0.01);
  r.streamRefused("desktop");
  r.streamStart();
  r.streamEnd("terminal", "ok");
  // A spawn failure never started a stream, so it counts without ending a live gauge:
  // pairing it with a start would silently spend that start's decrement.
  r.streamEnd("telemetry", "spawn");
  r.pageFailure("page_build");
  r.pageFailure("caller-minted-label");
  const lines: string[] = [];
  r.renderInto(lines);
  const text = lines.join("\n");
  expect(text).toContain('sortie_manager_sortie_commands_total{cmd="ls",outcome="ok"} 1');
  expect(text).toContain('sortie_manager_sortie_commands_total{cmd="run",outcome="spawn"} 1');
  expect(text).toContain('sortie_manager_sortie_commands_total{cmd="other",outcome="error"} 1');
  expect(text).toContain('sortie_manager_sortie_command_duration_seconds_count{cmd="ls"} 1');
  expect(text).toContain('sortie_manager_streams_total{kind="desktop",outcome="refused"} 1');
  expect(text).toContain('sortie_manager_streams_total{kind="terminal",outcome="ok"} 1');
  expect(text).toContain('sortie_manager_streams_total{kind="telemetry",outcome="spawn"} 1');
  expect(text).toContain('sortie_manager_page_failures_total{label="page_build"} 1');
  expect(text).toContain('sortie_manager_page_failures_total{label="other"} 1');
  expect(text).not.toContain("20261211-122115");
  expect(text).not.toContain("caller-minted-label");
  // A refused stream never started, so the live gauge returns to zero once the terminal ends.
  expect(text).toContain("sortie_manager_streams_live 0");
  r.reset();
  const after: string[] = [];
  r.renderInto(after);
  const afterText = after.join("\n");
  expect(afterText).not.toContain("sortie_manager_sortie_commands_total");
  expect(afterText).not.toContain("sortie_manager_streams_total");
  expect(afterText).not.toContain("sortie_manager_page_failures_total");
  expect(afterText).toContain("sortie_manager_streams_live 0");
});

test("the streams_live gauge is always present, like uptime", () => {
  const r = new Registry();
  const lines: string[] = [];
  r.renderInto(lines);
  expect(lines.join("\n")).toContain("sortie_manager_streams_live 0");
});

test("a throwing log sink never masks the operation it reports", () => {
  expect(() => logLine("error", "probe failed", { id: "x" }, () => { throw new Error("sink boom"); })).not.toThrow();
});

test("a throwing ring capture never drops the stderr line", () => {
  // The capture and the stderr sink are independent sinks: a full/broken ring
  // append must not swallow the operator line the handler just reported.
  const lines: string[] = [];
  bindProcessContext(null, () => { throw new Error("ring boom"); });
  try {
    expect(() => logLine("warn", "capture victim", { id: "x" }, (l) => lines.push(l))).not.toThrow();
  } finally {
    clearProcessContext();
  }
  expect(lines).toHaveLength(1);
  expect(lines[0]).toContain("capture victim");
});

test("logLine and errFields redact credential-shaped remote text in fields", () => {
  // Remote stderr tails reach log fields verbatim from probe and collector failures;
  // a credential-shaped value there must not persist into the stderr log.
  const secret = "hunter2-secret";
  const lines: string[] = [];
  logLine("warn", "ssh probe failed", { stderr: `ssh: --token ${secret} failed https://user:${secret}@host/` }, (l) => lines.push(l));
  expect(lines[0]).not.toContain(secret);
  expect(lines[0]).toContain("[redacted]");
  const f = errFields(new Error(`cannot run sortie --api-key=${secret}: boom`));
  expect(f.error).not.toContain(secret);
  expect("stack" in f).toBe(false);
  expect(errFields(`Bearer ${secret}`).error).not.toContain(secret);
});

test("a null-ts log row (unnameable instant) still reaches the ring instead of being dropped whole", () => {
  const ring = new LogSearch();
  ring.append({ ts: null, level: "warn", msg: "odd-clock failure" });
  const q = defined(logQuery(new URLSearchParams("q=odd-clock")));
  expect(ring.search(q).items).toMatchObject([{ ts: null, msg: "odd-clock failure" }]);
});

test("background work with no request context counts and rings through the process default; an ALS store suppresses it", () => {
  // Collector timers, stream callbacks and the global escape handlers run with no ALS
  // store (`fetch` is the only bind in production). Before the process default they
  // counted on no registry and reached no ring: `sortie_manager_unhandled_total` and
  // every background failure line existed only on stderr, unpivoted.
  const reg = new Registry();
  const ring = new LogSearch();
  const { lines: seen, restore: restoreStderr } = captureStderr();
  try {
    bindProcessContext(reg, ring.append);
    try {
      logUnhandled("unhandledRejection", new Error("background boom"));
      logLine("warn", "telemetry stream ended", { id: "m1", kind: "telemetry" }, () => {});
      // Inside a request the ALS store wins (here: no ring, explicit null registry).
      runInRequest("rid-bg-1", null, () => logLine("info", "request-only line", {}, () => {}));
    } finally {
      clearProcessContext(reg, ring.append);
    }
    // After the clear (server stop), background work counts nowhere again.
    logUnhandled("unhandledRejection", new Error("after stop"));
  } finally { restoreStderr(); }
  const lines: string[] = [];
  reg.renderInto(lines);
  expect(lines.join("\n")).toContain('sortie_manager_unhandled_total{kind="unhandledRejection"} 1');
  const bg = defined(logQuery(new URLSearchParams("q=telemetry")));
  expect(ring.search(bg).items).toMatchObject([{ msg: "telemetry stream ended", id: "m1" }]);
  const reqOnly = defined(logQuery(new URLSearchParams("q=request-only")));
  expect(ring.search(reqOnly).items).toEqual([]);
  expect(seen.length).toBeGreaterThanOrEqual(2);
});

test("logUnhandled stamps the injected instant, so an escape line replays byte-for-byte", () => {
  const { lines: seen, restore: restoreStderr } = captureStderr();
  try {
    const at = Date.parse("2026-12-11T13:40:00Z");
    const boom = new Error("boom");
    logUnhandled("unhandledRejection", boom, () => at);
    logUnhandled("unhandledRejection", boom, () => at);
  } finally { restoreStderr(); }
  expect(seen).toHaveLength(2);
  expect(seen[0]).toBe(seen[1]);
  expect((JSON.parse(seen[0] ?? "{}") as Record<string, unknown>).ts).toBe("2026-12-11T13:40:00.000Z");
});

test("a bare logLine inside a request stamps the bound clock, so deep failures replay byte-for-byte", () => {
  const at = Date.parse("2026-12-11T13:40:00Z");
  const lines: string[] = [];
  runInRequest("rid-clock-1", null, () => {
    logLine("warn", "artifact probe failed", { id: "x" }, (l) => lines.push(l));
    logLine("warn", "artifact probe failed", { id: "x" }, (l) => lines.push(l));
  }, () => at);
  enterRequest("", null);
  expect(lines).toHaveLength(2);
  expect(lines[0]).toBe(lines[1]);
  expect((JSON.parse(lines[0] ?? "{}") as Record<string, unknown>).ts).toBe("2026-12-11T13:40:00.000Z");
});

test("logUnhandled emits one redacted error line carrying the bound rid if any", () => {
  const { lines: seen, restore: restoreStderr } = captureStderr();
  try {
    runInRequest("rid-unhandled-1", null, () => logUnhandled("unhandledRejection", new Error("boom --token hunter2-secret")));
    logUnhandled("uncaughtException", new Error("plain boom"));
  } finally { restoreStderr(); }
  const objs = seen.map((l) => { try { return JSON.parse(l.trim()) as Record<string, unknown>; } catch { return {} as Record<string, unknown>; } });
  expect(objs).toHaveLength(2);
  expect(objs[0]?.msg).toBe("unhandledRejection");
  expect(objs[0]?.level).toBe("error");
  expect(objs[0]?.rid).toBe("rid-unhandled-1");
  expect(String(objs[0]?.error)).toContain("boom");
  expect(seen.join("")).not.toContain("hunter2-secret");
  expect(objs[1]?.msg).toBe("uncaughtException");
  expect(objs[1]?.rid).toBeUndefined();
});

test("debug is a first-class log level for low-value samples", () => {
  const lines: string[] = [];
  logLine("debug", "perf sample", { rid: "r1" }, (l) => lines.push(l));
  const o = JSON.parse(lines[0] ?? "{}") as Record<string, unknown>;
  expect(o.level).toBe("debug");
  expect(o.rid).toBe("r1");
});

test("a bare logLine inside a request carries the bound rid; outside or explicitly suppressed it does not", () => {
  const lines: string[] = [];
  runInRequest("rid-auto-1", null, () => {
    logLine("warn", "no rid spread", { id: "x" }, (l) => lines.push(l));
    logLine("warn", "explicit wins", { rid: "rid-explicit" }, (l) => lines.push(l));
    logLine("warn", "explicit empty suppresses", { rid: "" }, (l) => lines.push(l));
  });
  logLine("warn", "outside a request", {}, (l) => lines.push(l));
  enterRequest("", null);
  const objs = lines.map((l) => JSON.parse(l) as Record<string, unknown>);
  expect(objs).toHaveLength(4);
  expect(objs[0]?.rid).toBe("rid-auto-1");
  expect(objs[1]?.rid).toBe("rid-explicit");
  expect(objs[2]?.rid).toBe("");
  expect(objs[3]?.rid).toBeUndefined();
});

test("ssh waiting splits by kind only while queued; the total gauge is unchanged", () => {
  const r = new Registry();
  r.sshQueued("journal");
  r.sshQueued("scrape");
  r.sshQueued("totally-bogus-kind");
  const mid = (() => { const l: string[] = []; r.renderInto(l); return l.join("\n"); })();
  expect(mid).toContain("sortie_manager_ssh_probes_waiting 3");
  expect(mid).toContain('sortie_manager_ssh_probes_waiting_by_kind{kind="journal"} 1');
  expect(mid).toContain('sortie_manager_ssh_probes_waiting_by_kind{kind="scrape"} 1');
  expect(mid).toContain('sortie_manager_ssh_probes_waiting_by_kind{kind="other"} 1');
  r.sshDequeued("journal");
  r.sshDequeued("scrape");
  r.sshDequeued("totally-bogus-kind");
  const done = (() => { const l: string[] = []; r.renderInto(l); return l.join("\n"); })();
  expect(done).toContain("sortie_manager_ssh_probes_waiting 0");
  expect(done).not.toContain("sortie_manager_ssh_probes_waiting_by_kind{");
});

test("registry renders series in code-point order, not UTF-16 unit order", () => {
  const r = new Registry(() => 0);
  r.observeHttp("\u{10000}", 200, 0.001);
  r.observeHttp("\uE000", 200, 0.001);
  const lines: string[] = [];
  r.renderInto(lines);
  const http = lines.filter((l) => l.includes("http_requests_total{"));
  expect(http).toHaveLength(2);
  expect(http[0]).toContain("\uE000");
  expect(http[1]).toContain("\u{10000}");
});
