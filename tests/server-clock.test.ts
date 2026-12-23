import { afterAll, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Registry } from "../src/registry.ts";
import { startServer } from "../src/server.ts";
import { parseSchema, sortieJSON } from "../src/sortie.ts";

const fake = join(import.meta.dir, "fixtures", "fake-sortie");
chmodSync(fake, 0o755);
const scratch = join(import.meta.dir, "..", ".scratch", "server-clock");
mkdirSync(scratch, { recursive: true });
// A counting wrapper around the fake: every sortie call's argv lands in the log.
const log = join(scratch, "calls.log");
writeFileSync(log, "");
const wrapper = join(scratch, "fake-sortie-counting");
writeFileSync(wrapper, `#!/bin/sh\necho "$@" >> "${log}"\nexec "${fake}" "$@"\n`, { mode: 0o755 });

// The server's cache clock: a test-held instant the server reads as "now", in ms.
let nowMs = Date.parse("2026-12-11T13:40:00Z");
const cfg = {
  port: 0,
  sortie: wrapper,
  intervalS: 2,
  profilesDir: join(scratch, "profiles"),
  now: () => nowMs,
};
const schemaDoc = await sortieJSON(cfg, ["schema"]);
if (!schemaDoc.ok) throw new Error(schemaDoc.message);
const schema = parseSchema(schemaDoc.data);
const token = "test-token";
// Port 0 picks a free port; the Host allow-list is built from cfg.port, so rebind it.
const probe = startServer(cfg, schema, token);
const port = probe.port;
if (port === undefined) throw new Error("test server has no port");
await probe.stop(true);
const server = startServer({ ...cfg, port }, schema, token);
afterAll(() => server.stop(true));

const base = `http://127.0.0.1:${port}`;
const authed = { cookie: `sortie_manager=${token}` };
const probes = (needle: string) =>
  (existsSync(log) ? readFileSync(log, "utf8").split("\n") : []).filter((l) => l.includes(needle)).length;
const journalProbes = () => probes("@@journal");
const scrapeProbes = () => probes("/metrics");

test("a token reading is stamped when its scrape answers, not when the scrape started", async () => {
  // A wrapper whose /metrics answer takes real time, so the test can move the
  // injected clock while a scrape is in flight (the queue-plus-probe latency a
  // live fleet scrape waits through). The live rate divides the counter gain by
  // the span between reading stamps, so a start stamp misstates that span by the
  // latency. Timeline on the injected clock (scrape TTL 10 s from completion,
  // rate span 60 s): scrape 1 starts at T and answers at T+9 s; scrape 2 starts
  // at T+19 s (10 s after scrape 1 landed, at the completion TTL) and answers
  // at T+79 s. Completion stamps span 70 s, so the constant counter reads a 0
  // live rate; start stamps span only 19 s (< the 60 s rate span) and would
  // read no rate at all.
  const slowLog = join(scratch, "slow-calls.log");
  writeFileSync(slowLog, "");
  // Gate the wrapper's /metrics sleep on this file: the test moves the injected
  // clock while a scrape is in flight, so it must know the scrape actually
  // entered the wrapper, not hope a fixed wall sleep covered spawn+queue lag
  // (clock moved before the probe read it, or after it answered — both silently
  // changed the stamps the rate divides by).
  const slowGate = join(scratch, "slow-gate");
  writeFileSync(slowGate, "held\n");
  const slowWrapper = join(scratch, "fake-sortie-slow");
  writeFileSync(
    slowWrapper,
    `#!/bin/sh\necho "$@" >> "${slowLog}"\ncase "$*" in *"/metrics"*) while [ -e "${slowGate}" ]; do sleep 0.02; done ;; esac\nexec "${fake}" "$@"\n`,
    { mode: 0o755 },
  );
  let slowNow = Date.parse("2026-12-11T13:40:00Z");
  const slowCfg = { port: 0, sortie: slowWrapper, intervalS: 2, profilesDir: join(scratch, "profiles"), now: () => slowNow };
  const slowProbe = startServer(slowCfg, schema, token);
  const slowPort = slowProbe.port;
  if (slowPort === undefined) throw new Error("test server has no port");
  await slowProbe.stop(true);
  const slowServer = startServer({ ...slowCfg, port: slowPort }, schema, token);
  try {
    const slowUrl = `http://127.0.0.1:${slowPort}/api/gauntlet?ids=20261211-122115`;
    const scrapeEntered = async (n: number) => {
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        const count = (existsSync(slowLog) ? readFileSync(slowLog, "utf8").split("\n") : []).filter((l) => l.includes("/metrics")).length;
        if (count >= n) return;
        await new Promise((r) => setTimeout(r, 10));
      }
      throw new Error(`scrape ${n} never entered the slow wrapper`);
    };
    const first = fetch(slowUrl, { headers: authed });
    await scrapeEntered(1); // the /metrics probe is gated inside the wrapper
    slowNow += 9_000;
    rmSync(slowGate, { force: true });
    expect((await first).status).toBe(200);
    slowNow += 10_000; // at the 10 s scrape TTL from the first scrape's completion (T+9 s): it probes again
    writeFileSync(slowGate, "held\n");
    const second = fetch(slowUrl, { headers: authed });
    await scrapeEntered(2);
    slowNow += 60_000;
    rmSync(slowGate, { force: true });
    const res2 = await second;
    expect(res2.status).toBe(200);
    const body2 = (await res2.json()) as { machines: Record<string, { live: number | null }> };
    expect(body2.machines["20261211-122115"]?.live).toBe(0);
  } finally {
    rmSync(slowGate, { force: true });
    await slowServer.stop(true);
  }
});

test("a supplied registry with no clock of its own, and minted request ids, follow cfg", async () => {
  // The two seams a caller-held Registry and the fetch wrapper used to miss:
  // uptime ran on the registry's own performance.now() while TTLs ran on
  // cfg.now, and a minted x-request-id was a fresh crypto UUID per request.
  // A replay with a fixed clock and mint must read identically twice.
  const run = async () => {
    let clock = Date.parse("2026-12-11T13:40:00Z");
    let seq = 0;
    const reg = new Registry();
    const runCfg = { port: 0, sortie: wrapper, intervalS: 2, profilesDir: join(scratch, "profiles"), now: () => clock, requestId: () => `rid-${++seq}` };
    const probeServer = startServer(runCfg, schema, token, reg);
    const runPort = probeServer.port;
    if (runPort === undefined) throw new Error("test server has no port");
    await probeServer.stop(true);
    const runServer = startServer({ ...runCfg, port: runPort }, schema, token, reg);
    try {
      const url = `http://127.0.0.1:${runPort}/metrics`;
      const first = await fetch(url);
      const rid1 = first.headers.get("x-request-id");
      clock += 3_600_000; // one injected hour
      const lines: string[] = [];
      reg.renderInto(lines);
      const uptime = Number(/sortie_manager_process_uptime_seconds (\d+(?:\.\d+)?)/.exec(lines.join("\n"))?.[1]);
      const second = await fetch(url);
      return { rid1, rid2: second.headers.get("x-request-id"), uptime };
    } finally {
      await runServer.stop(true);
    }
  };
  const a = await run();
  const b = await run();
  expect(a.rid1).toBe("rid-1");
  expect(a.rid2).toBe("rid-2");
  expect(a.uptime).toBe(3600);
  expect(a).toEqual(b);
});

test("caches work on the default (monotonic) clock with no injected now", async () => {
  // No `now` in cfg: server.ts falls back to `performance.now()`, which an NTP
  // step cannot move backwards to stretch a TTL (Date.now() could).
  const defCfg = { port: 0, sortie: wrapper, intervalS: 2, profilesDir: join(scratch, "profiles") };
  const probeServer = startServer(defCfg, schema, token);
  const defPort = probeServer.port;
  if (defPort === undefined) throw new Error("test server has no port");
  await probeServer.stop(true);
  const defServer = startServer({ ...defCfg, port: defPort }, schema, token);
  try {
    const before = journalProbes();
    const url = `http://127.0.0.1:${defPort}/api/gauntlet?ids=20261211-122115`;
    expect((await fetch(url, { headers: authed })).status).toBe(200);
    expect((await fetch(url, { headers: authed })).status).toBe(200);
    expect(journalProbes()).toBe(before + 1); // second ask inside the TTL reuses the one probe
  } finally {
    await defServer.stop(true);
  }
});

test("journal and scrape caches expire on the injected clock, not the wall clock", async () => {
  const gauntlet = () => fetch(`${base}/api/gauntlet?ids=20261211-122115`, { headers: authed });
  // Baseline first: the log accumulates across this file's tests, so a bare >0 after
  // the call passes even if this call probed nothing (a cache that never probes would
  // then read identically below). Exactly one journal and one scrape delta for one
  // ids= call to one machine is the fan-out the TTL assertions below depend on.
  const baseJournal = journalProbes();
  const baseScrape = scrapeProbes();
  expect((await gauntlet()).status).toBe(200);
  const firstJournal = journalProbes();
  const firstScrape = scrapeProbes();
  expect(firstJournal - baseJournal).toBe(1);
  expect(firstScrape - baseScrape).toBe(1);

  // 1 ms of simulated time later both TTLs (45 s journal, 10 s scrape) still hold: no new probe.
  nowMs += 1;
  expect((await gauntlet()).status).toBe(200);
  expect(journalProbes()).toBe(firstJournal);
  expect(scrapeProbes()).toBe(firstScrape);

  // Past both TTLs on the simulated clock, journal and scrape are probed again even
  // though almost no wall-clock time passed.
  nowMs += 46_000;
  expect((await gauntlet()).status).toBe(200);
  expect(journalProbes()).toBe(firstJournal + 1);
  expect(scrapeProbes()).toBe(firstScrape + 1);
});

test("uptime and HTTP/SSH durations follow the injected clock, not the wall clock", async () => {
  const metrics = async () => (await (await fetch(`${base}/metrics`)).text());
  const uptime = (text: string) => Number(/sortie_manager_process_uptime_seconds (\d+(?:\.\d+)?)/.exec(text)?.[1]);
  const before = uptime(await metrics());
  nowMs += 3_600_000;
  expect(uptime(await metrics()) - before).toBe(3600);
  // A request measured on a frozen clock records a 0 s sample, not elapsed wall time.
  const frozen = await metrics();
  const httpSum = (text: string) => Number(/sortie_manager_http_request_duration_seconds_sum\{route="\/api\/gauntlet"\} (\d+(?:\.\d+)?)/.exec(text)?.[1]);
  expect(httpSum(frozen)).toBe(0);
  expect((await fetch(`${base}/api/gauntlet?ids=20261211-122115`, { headers: authed })).status).toBe(200);
  expect(httpSum(await metrics())).toBe(0);
});

test("a session cookie stops working a week after start, on the injected clock alone", async () => {
  expect((await fetch(`${base}/api/meta`, { headers: authed })).status).toBe(200);
  nowMs += 604_800_000; // SESSION_MAX_MS: 7 days of injected time, no wall time
  expect((await fetch(`${base}/api/meta`, { headers: authed })).status).toBe(401);
  // Back inside the bound the same cookie works again (the production clock is
  // monotonic and never steps back; `ageOf` separately floors a backward step
  // at age 0, so it can neither extend nor void a session).
  nowMs -= 604_800_000 - 1000;
  expect((await fetch(`${base}/api/meta`, { headers: authed })).status).toBe(200);
});

test("a sign-in refused past the session bound is counted and logged like any other refusal", async () => {
  const refusals = async () => Number((await (await fetch(`${base}/metrics`)).text()).match(/^sortie_manager_http_requests_total\{route="other",status="4xx"\} ([0-9]+)$/m)?.[1] ?? 0);
  const before = await refusals();
  nowMs += 604_800_000; // SESSION_MAX_MS
  try {
    const res = await fetch(`${base}/login`, { method: "POST", headers: { origin: base }, body: JSON.stringify({ t: token }) });
    expect(res.status).toBe(401);
    expect(await refusals()).toBe(before + 1);
  } finally {
    nowMs -= 604_800_000;
  }
});

test("a finished launch terminal drops the cached fleet, so the page's next poll sees its machine", async () => {
  const lists = () => probes("-o json ls");
  const fleet = async () => (await fetch(`${base}/api/sessions`, { headers: authed })).status;
  expect(await fleet()).toBe(200);
  const before = lists();
  expect(await fleet()).toBe(200);
  expect(lists(), "cached while the clock stands still").toBe(before);
  const spec = encodeURIComponent(JSON.stringify({ dir: import.meta.dir, profile: "shell" }));
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/launch?spec=${spec}`, { headers: { ...authed, origin: base } } as unknown as string[]);
  const code = await new Promise((resolve, reject) => {
    ws.onmessage = (e) => { if (typeof e.data === "string") resolve(JSON.parse(e.data).code); };
    ws.onerror = () => reject(new Error("launch socket failed"));
  });
  expect(code).toBe(0);
  expect(await fleet()).toBe(200);
  expect(lists()).toBe(before + 1);
});
