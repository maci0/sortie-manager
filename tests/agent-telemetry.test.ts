import { defined } from "../defined.ts";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { AgentTraces } from "../src/agent-telemetry.ts";
import { loadConfig } from "../src/config.ts";
import { sessionEnv } from "../src/childenv.ts";
import { startServer } from "../src/server.ts";
import { parseSchema, sortieJSON } from "../src/sortie.ts";
import { captureStderr } from "./fixtures/capture-stderr.ts";

const session = "20261211-122115";
const other = "20261211-130000";
const trace = "a".repeat(32);
const parent = "b".repeat(16);
const review = { name: "invoke_agent microagent", traceId: trace, spanId: parent };
const root = { name: "invoke_agent microagent", traceId: trace, spanId: "c".repeat(16), parentSpanId: parent };

function exportTrace(session: string, source: string, ...spans: unknown[]) {
  return {
    resourceSpans: [{
      resource: { attributes: [{ key: "sortie.session.id", value: { stringValue: session } }] },
      scopeSpans: [{ scope: { name: source }, spans }],
    }],
  };
}

test("OTLP ingest counts accepted, dropped (unusable shape) and deduped re-deliveries", () => {
  const traces = new AgentTraces();
  traces.ingest(exportTrace(session, "gauntlet", { ...review, traceId: "0".repeat(32) }), 0);
  traces.ingest(exportTrace(session, "other", review), 0);
  traces.ingest(exportTrace(session, "gauntlet", review), 0);
  traces.ingest(exportTrace(session, "gauntlet", review), 1);
  expect({ accepted: traces.accepted, dropped: traces.dropped, deduped: traces.deduped }).toEqual({ accepted: 1, dropped: 2, deduped: 1 });
});

test("the other spans of a healthy export count as ignored, not dropped", () => {
  const traces = new AgentTraces();
  traces.ingest(exportTrace(session, "gauntlet", review, { ...review, name: "execute_tool Bash", spanId: "d".repeat(16) }), 0);
  traces.ingest(exportTrace(session, "microagent", root, { ...root, name: "chat", spanId: "e".repeat(16) }), 0);
  expect({ accepted: traces.accepted, dropped: traces.dropped, ignored: traces.ignored }).toEqual({ accepted: 2, dropped: 0, ignored: 2 });
  traces.ingest(exportTrace(session, "gauntlet", { ...review, name: "execute_tool Bash", spanId: "0".repeat(16) }), 0);
  expect({ dropped: traces.dropped, ignored: traces.ignored }).toEqual({ dropped: 1, ignored: 2 });
});

test("OTLP ids match in either letter case, as the OTLP/JSON spec defines them", () => {
  const traces = new AgentTraces();
  const upper = (span: object) => JSON.parse(JSON.stringify(span).replace(/[0-9a-f]{16,}/g, (id) => id.toUpperCase())) as object;
  traces.ingest(exportTrace(session, "gauntlet", upper(review)), 0);
  traces.ingest(exportTrace(session, "microagent", root), 0);
  traces.ingest(exportTrace(session, "gauntlet", review), 1);
  traces.ingest(exportTrace(session, "microagent", upper(root)), 1);
  expect({ accepted: traces.accepted, dropped: traces.dropped, deduped: traces.deduped }).toEqual({ accepted: 2, dropped: 0, deduped: 2 });
  expect(traces.summary([session], 1)[session]).toEqual({ reviews: 1, microagentRuns: 1, linkedRuns: 1 });
});

test("OTLP colliding span id with a different kind/parent is dropped, never deduped or overwritten", () => {
  // Same session/trace/spanId, different kind+parent: a re-delivery carries the same kind and
  // parent, so this is not a replay. The stored review must survive in either arrival order.
  const traces = new AgentTraces();
  traces.ingest(exportTrace(session, "gauntlet", review), 0);
  traces.ingest(exportTrace(session, "microagent", { ...root, spanId: parent, parentSpanId: "d".repeat(16) }), 1);
  expect({ accepted: traces.accepted, dropped: traces.dropped, deduped: traces.deduped }).toEqual({ accepted: 1, dropped: 1, deduped: 0 });
  expect(traces.summary([session], 1)[session]).toEqual({ reviews: 1, microagentRuns: null, linkedRuns: null });
  // A true replay (same kind and parent) still dedups, with no state change.
  traces.ingest(exportTrace(session, "microagent", root), 2);
  traces.ingest(exportTrace(session, "microagent", root), 3);
  expect({ accepted: traces.accepted, dropped: traces.dropped, deduped: traces.deduped }).toEqual({ accepted: 2, dropped: 1, deduped: 1 });
  expect(traces.summary([session], 3)[session]).toEqual({ reviews: 1, microagentRuns: 1, linkedRuns: 1 });
  // Child-first order: the child wins, the colliding review is dropped, and a replay of the
  // winning child still dedups -- running the same payload twice matches running it once.
  const reversed = new AgentTraces();
  reversed.ingest(exportTrace(session, "microagent", { ...root, spanId: parent, parentSpanId: "d".repeat(16) }), 0);
  reversed.ingest(exportTrace(session, "gauntlet", review), 1);
  expect({ accepted: reversed.accepted, dropped: reversed.dropped, deduped: reversed.deduped }).toEqual({ accepted: 1, dropped: 1, deduped: 0 });
  expect(reversed.summary([session], 1)[session]).toEqual({ reviews: null, microagentRuns: 1, linkedRuns: 0 });
});

test("OTLP roots link only to a review in the same session and trace, regardless of arrival order", () => {
  const traces = new AgentTraces();
  expect(traces.ingest({}, 0)).toBe(false);
  traces.ingest(exportTrace(session, "microagent", root, root, { ...root, spanId: "0".repeat(16) }), 0);
  traces.ingest(exportTrace(other, "gauntlet", review), 1);
  traces.ingest(exportTrace(session, "gauntlet", { ...review, traceId: "d".repeat(32) }), 2);
  expect(traces.summary([session], 2)[session]).toEqual({ reviews: 1, microagentRuns: 1, linkedRuns: 0 });
  traces.ingest(exportTrace(session, "gauntlet", review), 3);
  expect(traces.summary([session], 3)[session]).toEqual({ reviews: 2, microagentRuns: 1, linkedRuns: 1 });
  expect(traces.summary([session], 30 * 60 * 1000 + 3)[session]).toEqual({ reviews: null, microagentRuns: null, linkedRuns: null });
});

test("OTLP summary is read-only: a later read cannot erase a span an earlier read counts", () => {
  // summary() used to delete expired spans in place, so a read at t+retention
  // erased the span even for a later read at a stepped-back `now`. It now skips
  // expired spans without mutating, and a backwards reading still dedups.
  const traces = new AgentTraces();
  traces.ingest(exportTrace(session, "gauntlet", review), 100_000);
  expect(traces.summary([session], 100_000 + 30 * 60 * 1000)[session]).toEqual({ reviews: null, microagentRuns: null, linkedRuns: null });
  expect(traces.summary([session], 100_000)[session]).toEqual({ reviews: 1, microagentRuns: null, linkedRuns: null });
  traces.ingest(exportTrace(session, "gauntlet", review), 10_000);
  expect(traces.deduped).toBe(1);
});

test("OTLP ingest sweeps expired spans from the head, so the store does not pin at its cap", () => {
  // Without the ingest sweep the 8,192-entry map stayed full of expired spans
  // forever (summary skipped them read-only), and FIFO eviction at the cap
  // dropped live spans ahead of expired ones refreshed past them. One
  // post-retention ingest releases the expired head; a backwards-stepped
  // ingest sweeps nothing a later read could still count.
  const traces = new AgentTraces();
  for (let i = 0; i < 9000; i++) traces.ingest(exportTrace(session, "gauntlet", { ...review, spanId: (i + 1).toString(16).padStart(16, "0") }), 0);
  const size = () => (traces as unknown as { spans: Map<unknown, unknown> }).spans.size;
  expect(size()).toBe(8192);
  const later = 31 * 60 * 1000;
  traces.ingest(exportTrace(session, "gauntlet", { ...review, spanId: "f".repeat(16) }), later);
  expect(size()).toBe(1);
  expect(traces.summary([session], later)[session]).toEqual({ reviews: 1, microagentRuns: null, linkedRuns: null });
  // A stepped-back ingest (`pastMs` reads it as inside retention) sweeps nothing.
  traces.ingest(exportTrace(session, "gauntlet", { ...review, spanId: "e".repeat(16) }), 0);
  expect(size()).toBe(2);
  expect(traces.summary([session], later)[session]).toEqual({ reviews: 1, microagentRuns: null, linkedRuns: null });
});

test("OTLP config validates and strips the ingest-only secret from terminal environments", () => {
  const token = "a".repeat(43);
  expect(loadConfig({ SORTIE_MANAGER_OTLP_TOKEN: token }).otlpToken).toBe(token);
  expect(() => loadConfig({ SORTIE_MANAGER_OTLP_TOKEN: "too-short" })).toThrow(/43 to 128/);
  expect(sessionEnv({ SORTIE_MANAGER_OTLP_TOKEN: token })).not.toHaveProperty("SORTIE_MANAGER_OTLP_TOKEN");
});

test("startServer drops the ingest token from the process env so inherited-env spawns cannot leak it", async () => {
  const saved = process.env.SORTIE_MANAGER_OTLP_TOKEN;
  const folded = "sortie_manager_otlp_token";
  const savedFolded = process.env[folded];
  process.env.SORTIE_MANAGER_OTLP_TOKEN = "c".repeat(43);
  process.env[folded] = "d".repeat(43);
  try {
    const cfg = { otlpToken: "b".repeat(43), port: 0, sortie: join(import.meta.dir, "fixtures", "fake-sortie"), intervalS: 2, profilesDir: import.meta.dir };
    const schema = await sortieJSON(cfg, ["schema"]);
    if (!schema.ok) throw new Error(schema.message);
    const server = startServer(cfg, parseSchema(schema.data), "fixture");
    try {
      expect(process.env.SORTIE_MANAGER_OTLP_TOKEN).toBeUndefined();
      expect(process.env[folded]).toBeUndefined();
    } finally { await server.stop(true); }
  } finally {
    if (saved === undefined) delete process.env.SORTIE_MANAGER_OTLP_TOKEN;
    else process.env.SORTIE_MANAGER_OTLP_TOKEN = saved;
    if (savedFolded === undefined) delete process.env[folded];
    else process.env[folded] = savedFolded;
  }
});

test("scoped native OTLP exports augment the fixture's existing Gauntlet response", async () => {
  const cfg = { otlpToken: "b".repeat(43), port: 0, sortie: join(import.meta.dir, "fixtures", "fake-sortie"), intervalS: 2, profilesDir: import.meta.dir };
  const schema = await sortieJSON(cfg, ["schema"]);
  if (!schema.ok) throw new Error(schema.message);
  const parsed = parseSchema(schema.data);
  const reservation = startServer(cfg, parsed, "fixture");
  const port = defined(reservation.port);
  await reservation.stop(true);
  const server = startServer({ ...cfg, port }, parsed, "fixture");
  try {
    const base = `http://127.0.0.1:${port}`;
    const headers = { "content-type": "application/json" };
    const ingest = { ...headers, authorization: `Bearer ${cfg.otlpToken}` };
    const cookie = "sortie_manager=fixture";
    const post = (payload: unknown, headers: Record<string, string>) => fetch(`${base}/api/otlp/v1/traces`, {
      method: "POST", headers, body: JSON.stringify(payload),
    });
    expect((await post(exportTrace(session, "gauntlet", review), headers)).status).toBe(401);
    expect((await post(exportTrace(session, "gauntlet", review), { ...headers, cookie, origin: base })).status).toBe(401);
    expect((await post(exportTrace(session, "gauntlet", review), { ...ingest, host: "example.invalid" })).status).toBe(421);
    expect((await post(exportTrace(session, "gauntlet", review), { ...ingest, "content-type": "application/x-protobuf" })).status).toBe(415);
    const accepted = await post(exportTrace(session, "gauntlet", review), { ...ingest, "x-request-id": cfg.otlpToken });
    expect(accepted.status).toBe(200);
    expect(accepted.headers.get("x-request-id")).not.toContain(cfg.otlpToken);
    expect((await post(exportTrace(session, "microagent", root), ingest)).status).toBe(200);
    expect((await fetch(`${base}/api/gauntlet?ids=${session}`, { headers: ingest })).status).toBe(401);
    expect((await fetch(`${base}/api/logs`, { headers: ingest })).status).toBe(401);
    expect((await fetch(`${base}/api/sessions/${session}/timeline`, { headers: ingest })).status).toBe(401);
    // The two credentials are not interchangeable in either direction: the OTLP
    // bearer is trace-submission only (cookied as a session it authorises nothing,
    // and /metrics with it serves only self series, never the fleet page), and the
    // session token ("fixture" here) does not mint trace submission.
    expect((await fetch(`${base}/api/sessions`, { headers: { cookie: `sortie_manager=${cfg.otlpToken}` } })).status).toBe(401);
    expect((await post(exportTrace(session, "gauntlet", review), { ...headers, authorization: "Bearer fixture" })).status).toBe(401);
    const otlpMetrics = await (await fetch(`${base}/metrics`, { headers: { cookie: `sortie_manager=${cfg.otlpToken}` } })).text();
    expect(otlpMetrics).not.toContain("sortie_manager_machine_info");
    // Function-level deny side for the narrower principal, across verb classes the
    // happy-path checks above do not cover: the OTLP bearer (as cookie or Bearer)
    // authorises no mutation, no privileged read, and no WebSocket upgrade; a
    // truncated/prefixed session token is likewise no session.
    const otlpCookie = `sortie_manager=${cfg.otlpToken}`;
    expect((await fetch(`${base}/api/prune`, { method: "POST", headers: { cookie: otlpCookie, origin: base, "content-type": "application/json" }, body: "{}" })).status).toBe(401);
    expect((await fetch(`${base}/api/sessions/${session}/kill`, { method: "POST", headers: { cookie: otlpCookie, origin: base, "content-type": "application/json" }, body: JSON.stringify({ pid: 2 }) })).status).toBe(401);
    expect((await fetch(`${base}/api/profiles/evil`, { method: "PUT", headers: { authorization: `Bearer ${cfg.otlpToken}`, origin: base, "content-type": "application/json" }, body: JSON.stringify({ script: "#!/bin/sh\n" }) })).status).toBe(401);
    expect((await fetch(`${base}/api/doctor`, { headers: { authorization: `Bearer ${cfg.otlpToken}` } })).status).toBe(401);
    expect((await fetch(`${base}/ws/stats?id=${session}`, { headers: { cookie: otlpCookie, origin: base, upgrade: "websocket", connection: "Upgrade", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==", "sec-websocket-version": "13" } })).status).toBe(401);
    expect((await fetch(`${base}/api/sessions`, { headers: { cookie: "sortie_manager=fix" } })).status).toBe(401);
    expect((await fetch(`${base}/api/sessions`, { headers: { cookie: "sortie_manager=fixturex" } })).status).toBe(401);
    // A padded session token as the rid is scrubbed like the exact token.
    const paddedRid = await fetch(`${base}/api/meta`, { headers: { cookie, "x-request-id": "xfixturex" } });
    expect(paddedRid.headers.get("x-request-id") ?? "").not.toContain("fixture");
    const metrics = await (await fetch(`${base}/metrics`)).text();
    expect(metrics).toContain('sortie_manager_http_requests_total{route="/api/otlp/v1/traces",status="2xx"} 2');
    // Dropped-span visibility: valid envelope + zeroed trace id answers 200 but warns and counts.
    {
      const { lines: seen, restore } = captureStderr();
      try {
        const badShape = await post(exportTrace(session, "gauntlet", { ...review, traceId: "0".repeat(32), spanId: "e".repeat(16) }), { ...ingest, "x-request-id": "rid-otlp-dropped" });
        expect(badShape.status).toBe(200);
        await badShape.text();
        const deniedBadHost = await post(exportTrace(session, "gauntlet", review), { ...ingest, host: "example.invalid", "x-request-id": "rid-otlp-host" });
        expect(deniedBadHost.status).toBe(421);
        await deniedBadHost.text();
        const deniedBearer = await post(exportTrace(session, "gauntlet", review), { ...headers, "x-request-id": "rid-otlp-bearer" });
        expect(deniedBearer.status).toBe(401);
        await deniedBearer.text();
        const malformed = await fetch(`${base}/api/otlp/v1/traces`, { method: "POST", headers: { ...ingest, "x-request-id": "rid-otlp-malformed" }, body: "{not json" });
        expect(malformed.status).toBe(400);
        await malformed.text();
        // A parsed envelope with no `resourceSpans` array is invalid the same way, but
        // never reaches the malformed-body arm: it too names its 400.
        const badEnvelope = await post({ notResourceSpans: true }, { ...ingest, "x-request-id": "rid-otlp-bad-envelope" });
        expect(badEnvelope.status).toBe(400);
        await badEnvelope.text();
      } finally { restore(); }
      const objs = seen.flatMap((l) => l.trim().split("\n")).map((l) => { try { return JSON.parse(l) as Record<string, unknown>; } catch { return {} as Record<string, unknown>; } });
      const dropped = objs.find((o) => o.msg === "OTLP spans dropped");
      expect(dropped?.rid).toBe("rid-otlp-dropped");
      expect(dropped?.route).toBe("/api/otlp/v1/traces");
      expect(Number(dropped?.dropped)).toBeGreaterThanOrEqual(1);
      expect(objs.find((o) => o.rid === "rid-otlp-host")?.msg).toBe("request denied");
      expect(objs.find((o) => o.rid === "rid-otlp-host")?.route).toBe("/api/otlp/v1/traces");
      expect(objs.find((o) => o.rid === "rid-otlp-bearer")?.reason).toBe("bad OTLP bearer");
      // A malformed JSON body never reaches ingest, so no dropped-count warn fires for it:
      // the refusal logs its own `OTLP body invalid` line (rid+route+cause, body unlogged).
      const badBody = objs.find((o) => o.rid === "rid-otlp-malformed" && o.msg === "OTLP body invalid");
      expect(badBody?.route).toBe("/api/otlp/v1/traces");
      expect(typeof badBody?.error).toBe("string");
      const badEnvelopeLine = objs.find((o) => o.rid === "rid-otlp-bad-envelope" && o.msg === "OTLP body invalid");
      expect(badEnvelopeLine?.route).toBe("/api/otlp/v1/traces");
      expect(typeof badEnvelopeLine?.error).toBe("string");
      const m2 = await (await fetch(`${base}/metrics`)).text();
      expect(m2).toContain('sortie_manager_otlp_spans_total{outcome="accepted"}');
      expect(m2).toMatch(/sortie_manager_otlp_spans_total\{outcome="dropped"\} [1-9]/);
    }
    const res = await fetch(`${base}/api/gauntlet?ids=${session}`, { headers: { cookie } });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      machines: { [session]: { reviews: expect.any(Number) } },
      traces: { [session]: { reviews: 1, microagentRuns: 1, linkedRuns: 1 } },
    });
  } finally {
    await server.stop(true);
  }
});

test("OTLP ingest still serves when the ingest bearer equals the session token string", async () => {
  // The two credentials are distinct principals (bearer: trace submission only,
  // cookie: full cockpit). Setting the same string for both must not collapse
  // the ingest digest to null: ingest stays on, a cookie-only POST still 401s,
  // and the shared string still authorises the cockpit as a session.
  const shared = "e".repeat(43);
  const cfg = { otlpToken: shared, port: 0, sortie: join(import.meta.dir, "fixtures", "fake-sortie"), intervalS: 2, profilesDir: import.meta.dir };
  const schema = await sortieJSON(cfg, ["schema"]);
  if (!schema.ok) throw new Error(schema.message);
  const probe = startServer(cfg, parseSchema(schema.data), shared);
  const port = defined(probe.port);
  await probe.stop(true);
  const server = startServer({ ...cfg, port }, parseSchema(schema.data), shared);
  try {
    const base = `http://127.0.0.1:${port}`;
    const ingest = { "content-type": "application/json", authorization: `Bearer ${shared}` };
    expect((await fetch(`${base}/api/otlp/v1/traces`, { method: "POST", headers: ingest, body: JSON.stringify(exportTrace(session, "gauntlet", review)) })).status).toBe(200);
    expect((await fetch(`${base}/api/otlp/v1/traces`, { method: "POST", headers: { "content-type": "application/json", cookie: `sortie_manager=${shared}`, origin: base }, body: JSON.stringify(exportTrace(session, "gauntlet", review)) })).status).toBe(401);
    expect((await fetch(`${base}/api/sessions`, { headers: { cookie: `sortie_manager=${shared}` } })).status).toBe(200);
    expect((await fetch(`${base}/api/meta`, { headers: { cookie: `sortie_manager=${shared}` } })).status).toBe(200);
  } finally {
    await server.stop(true);
  }
});

test("OTLP bearer guesses are throttled like login (10 failures / 60 s)", async () => {
  // An uncapped bearer probe must slow to the window rate: after 10 bad
  // bearers the right bearer is refused with the same 401, and a success
  // inside the window clears the counter for the next burst.
  const cfg = { otlpToken: "f".repeat(43), port: 0, sortie: join(import.meta.dir, "fixtures", "fake-sortie"), intervalS: 2, profilesDir: import.meta.dir };
  const schema = await sortieJSON(cfg, ["schema"]);
  if (!schema.ok) throw new Error(schema.message);
  const probe = startServer(cfg, parseSchema(schema.data), "fixture");
  const port = defined(probe.port);
  await probe.stop(true);
  const server = startServer({ ...cfg, port }, parseSchema(schema.data), "fixture");
  try {
    const base = `http://127.0.0.1:${port}`;
    const good = { "content-type": "application/json", authorization: `Bearer ${cfg.otlpToken}` };
    const badGuess = { "content-type": "application/json", authorization: `Bearer ${"0".repeat(43)}` };
    const post = (headers: Record<string, string>) => fetch(`${base}/api/otlp/v1/traces`, {
      method: "POST", headers, body: JSON.stringify(exportTrace(session, "gauntlet", review)),
    });
    // A page on another site can post here too, unasked: it is refused before it counts as a guess.
    const foreign = [{ origin: "https://evil.example" }, { origin: "null" }, { "sec-fetch-site": "cross-site" }, { origin: `http://localhost:${port + 1}`, "sec-fetch-site": "same-site" }];
    for (let i = 0; i < 12; i++) expect((await post({ "content-type": "text/plain", ...foreign[i % foreign.length] })).status).toBe(403);
    expect((await post({ ...good, origin: "https://evil.example" })).status).toBe(403);
    // A success inside the window clears the counter: 9 bad, 1 good, 9 bad
    // more must not trip the cap.
    for (let i = 0; i < 9; i++) expect((await post(badGuess)).status).toBe(401);
    expect((await post(good)).status).toBe(200);
    for (let i = 0; i < 10; i++) expect((await post(badGuess)).status).toBe(401);
    // Window full: even the right bearer gets the same 401.
    expect((await post(good)).status).toBe(401);
  } finally {
    await server.stop(true);
  }
});

test("concurrent OTLP exports attribute dropped deltas to their own request only", async () => {
  // The dropped-span warn's delta is snapshotted around ingest; with the snapshot
  // taken before `await body(req)`, a fast exporter's drops land in a slow peer's
  // window and are misattributed to its rid (firing a warn for a clean export).
  // The slow peer's body arrives on a delayed stream so the fast drop ingest
  // provably lands while it is still reading.
  const cfg = { otlpToken: "d".repeat(43), port: 0, sortie: join(import.meta.dir, "fixtures", "fake-sortie"), intervalS: 2, profilesDir: import.meta.dir };
  const schema = await sortieJSON(cfg, ["schema"]);
  if (!schema.ok) throw new Error(schema.message);
  const reservation = startServer(cfg, parseSchema(schema.data), "fixture");
  const port = defined(reservation.port);
  await reservation.stop(true);
  const server = startServer({ ...cfg, port }, parseSchema(schema.data), "fixture");
  try {
    const base = `http://127.0.0.1:${port}`;
    const ingest = { "content-type": "application/json", authorization: `Bearer ${cfg.otlpToken}` };
    const { lines: seen, restore } = captureStderr();
    try {
      const cleanBytes = new TextEncoder().encode(JSON.stringify(exportTrace(session, "gauntlet", { ...review, spanId: "f".repeat(16) })));
      const slowBody = new ReadableStream<Uint8Array>({
        start(controller) {
          setTimeout(() => { controller.enqueue(cleanBytes); controller.close(); }, 150);
        },
      });
      const slow = fetch(`${base}/api/otlp/v1/traces`, {
        method: "POST",
        headers: { ...ingest, "x-request-id": "rid-otlp-slow-clean" },
        body: slowBody,
        duplex: "half",
      } as RequestInit);
      const fast = await fetch(`${base}/api/otlp/v1/traces`, {
        method: "POST",
        headers: { ...ingest, "x-request-id": "rid-otlp-fast-dropped" },
        body: JSON.stringify(exportTrace(session, "gauntlet", { ...review, traceId: "0".repeat(32), spanId: "e".repeat(16) })),
      });
      expect(fast.status).toBe(200);
      await fast.text();
      const slowRes = await slow;
      expect(slowRes.status).toBe(200);
      await slowRes.text();
    } finally { restore(); }
    const objs = seen.flatMap((l) => l.trim().split("\n")).map((l) => { try { return JSON.parse(l) as Record<string, unknown>; } catch { return {} as Record<string, unknown>; } });
    const droppedLines = objs.filter((o) => o.msg === "OTLP spans dropped");
    expect(droppedLines.map((o) => o.rid)).toEqual(["rid-otlp-fast-dropped"]);
    expect(Number(droppedLines[0]?.dropped)).toBe(1);
  } finally {
    await server.stop(true);
  }
});

test("OTLP spans past the resource/scope caps count dropped, like spans past the span cap", () => {
  // THREAT_MODEL T5: the walk is capped at 64 resources / 64 scopes / 1,024 spans and
  // over-cap spans count dropped. Spans are the counted unit: a skipped resource or
  // scope drops every span it carries, not one per container.
  const spanAt = (i: number) => ({ name: "invoke_agent microagent", traceId: trace, spanId: (i + 1).toString(16).padStart(16, "0") });
  const resourceWith = (spans: unknown[]) => ({
    resource: { attributes: [{ key: "sortie.session.id", value: { stringValue: session } }] },
    scopeSpans: [{ scope: { name: "microagent" }, spans }],
  });
  const resources = new AgentTraces();
  expect(resources.ingest({ resourceSpans: Array.from({ length: 70 }, (_, i) => resourceWith([spanAt(i)])) }, 0)).toBe(true);
  expect(resources.accepted).toBe(64);
  expect(resources.dropped).toBe(6);
  const scopes = new AgentTraces();
  const manyScopes = {
    resourceSpans: [{
      resource: { attributes: [{ key: "sortie.session.id", value: { stringValue: session } }] },
      scopeSpans: Array.from({ length: 70 }, (_, i) => ({ scope: { name: "microagent" }, spans: [spanAt(i), spanAt(100 + i)] })),
    }],
  };
  expect(scopes.ingest(manyScopes, 0)).toBe(true);
  expect(scopes.accepted).toBe(128);
  expect(scopes.dropped).toBe(12);
});

test("OTLP spans in a resource with no valid session id count dropped, not silently skipped", () => {
  // Missing, malformed, and duplicated `sortie.session.id` resources drop every
  // span they carry, like over-cap containers and bad spans.
  const span = { name: "invoke_agent microagent", traceId: trace, spanId: "0000000000000001" };
  const withAttrs = (attributes: unknown) => ({
    resourceSpans: [{ resource: { attributes }, scopeSpans: [{ scope: { name: "microagent" }, spans: [span] }] }],
  });
  for (const attributes of [
    [],
    [{ key: "sortie.session.id", value: { stringValue: "not-a-session" } }],
    [
      { key: "sortie.session.id", value: { stringValue: session } },
      { key: "sortie.session.id", value: { stringValue: session } },
    ],
  ]) {
    const traces = new AgentTraces();
    expect(traces.ingest(withAttrs(attributes), 0)).toBe(true);
    expect(traces.accepted).toBe(0);
    expect(traces.dropped).toBe(1);
  }
});

test("OTLP ingest caps the per-request walk: excess spans count dropped, not accepted", () => {
  const traces = new AgentTraces();
  const spans = Array.from({ length: 1500 }, (_, i) => ({
    name: "invoke_agent microagent",
    traceId: trace,
    spanId: `f${i.toString(16).padStart(15, "0")}`,
  }));
  expect(traces.ingest(exportTrace(session, "gauntlet", ...spans), 0)).toBe(true);
  expect(traces.accepted).toBe(1024);
  expect(traces.dropped).toBe(476);
  expect(traces.summary([session], 0)[session]?.reviews).toBe(1024);
  // Resources past the cap are not walked at all: 200 copies walk 64, deduped after the first.
  const many = new AgentTraces();
  const payload = { resourceSpans: Array.from({ length: 200 }, () => exportTrace(session, "gauntlet", review).resourceSpans[0]) };
  expect(many.ingest(payload, 0)).toBe(true);
  expect(many.accepted).toBe(1);
  expect(many.deduped).toBe(63);
});

test("OTLP ingest caps accepted spans per minute: a flood counts dropped instead of evicting stored spans", () => {
  // The per-request cap alone let a bearer refill the 8,192-span store in seconds and
  // FIFO-evict legitimate spans (30x1,024 in one minute accepted 30,720 and erased the
  // first 8,000). Past 8,192 accepted spans in a minute, new spans count dropped; the
  // window rolls after a minute, so a later rebuild still lands.
  const spanAt = (i: number) => ({ name: "invoke_agent microagent", traceId: trace, spanId: `f${i.toString(16).padStart(15, "0")}` });
  const batch = (from: number, n: number) => exportTrace(session, "microagent", ...Array.from({ length: n }, (_, j) => spanAt(from + j)));
  const traces = new AgentTraces();
  for (let r = 0; r < 8; r++) traces.ingest(batch(r * 1000, 1000), r * 1000);
  expect(traces.accepted).toBe(8000);
  expect(traces.dropped).toBe(0);
  traces.ingest(batch(8000, 1000), 8000);
  expect(traces.accepted).toBe(8192);
  expect(traces.dropped).toBe(808);
  // The flood evicts nothing: the first 1,000 legitimate spans still summarize.
  expect(traces.summary([session], 9000)[session]?.microagentRuns).toBeGreaterThanOrEqual(1000);
  // A re-delivery still dedups past the cap (it adds nothing).
  traces.ingest(batch(0, 1), 9000);
  expect(traces.deduped).toBe(1);
  // One minute on, the window rolls and a new span lands again.
  traces.ingest(batch(9000, 1), 68_000);
  expect(traces.accepted).toBe(8193);
});

test("summary stores a __proto__ id as data, not a prototype mutation", () => {
  const traces = new AgentTraces();
  const summary = traces.summary(["__proto__"], 0);
  expect(Object.keys(summary)).toEqual(["__proto__"]);
  expect(Object.getOwnPropertyDescriptor(summary, "__proto__")?.value).toEqual({ reviews: null, microagentRuns: null, linkedRuns: null });
  expect(JSON.stringify(summary)).toBe('{"__proto__":{"reviews":null,"microagentRuns":null,"linkedRuns":null}}');
  expect(Object.getPrototypeOf(summary)).toBe(null);
});
