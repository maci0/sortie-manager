import { afterAll, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Registry } from "../src/registry.ts";
import { startServer } from "../src/server.ts";
import { parseSchema, sortieJSON } from "../src/sortie.ts";
import { until } from "./fixtures/until.ts";

const fake = join(import.meta.dir, "fixtures", "fake-sortie");
chmodSync(fake, 0o755);
const scratch = join(import.meta.dir, "..", ".scratch", "server-clock");
mkdirSync(scratch, { recursive: true });
// Logs the arguments of every sortie call, then runs the fake.
const log = join(scratch, "calls.log");
writeFileSync(log, "");
const wrapper = join(scratch, "fake-sortie-counting");
writeFileSync(wrapper, `#!/bin/sh\necho "$@" >> "${log}"\nexec "${fake}" "$@"\n`, { mode: 0o755 });

// The time that the server's caches read, in ms, held by the test.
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
// Port 0 picks a free port. The Host allowlist is built from cfg.port, so the server starts again
// on that port.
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

test("a token reading is stamped when its scrape answers", async () => {
  // The live rate is the tokens gained over the time between two stamps, so
  // stamps from the start of a scrape would be wrong by its duration. The first
  // scrape starts at T and answers at T+9 s. The second starts at T+19 s, when
  // the 10 s TTL ends, and answers at T+79 s. 70 s lie between the answers, more
  // than the 60 s a rate needs, and the constant counter gives 0. Between the
  // starts lie 19 s, which would give no rate.
  const slowLog = join(scratch, "slow-calls.log");
  writeFileSync(slowLog, "");
  // The wrapper holds the /metrics scrape while this file exists. The clock may
  // move only while a scrape is running: moved before it starts or after it
  // answered, the stamps would differ.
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
    const scrapeEntered = (n: number) =>
      until(() => (existsSync(slowLog) ? readFileSync(slowLog, "utf8").split("\n") : []).filter((l) => l.includes("/metrics")).length >= n);
    const first = fetch(slowUrl, { headers: authed });
    await scrapeEntered(1); // the scrape is held inside the wrapper
    slowNow += 9_000;
    rmSync(slowGate, { force: true });
    expect((await first).status).toBe(200);
    slowNow += 10_000; // the 10 s TTL from the first answer has passed, so it scrapes again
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

test("a supplied registry without a clock, and new request ids, follow cfg", async () => {
  // With a fixed clock and id source two runs must read the same: the uptime
  // comes from cfg.now, not performance.now(), and the request id from cfg, not
  // from crypto.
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

test("caches work on the default clock", async () => {
  // Without cfg.now the server uses `performance.now()`. A step back of the
  // wall clock would stretch a TTL on Date.now().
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
    expect(journalProbes()).toBe(before + 1); // the second request is within the TTL
  } finally {
    await defServer.stop(true);
  }
});

test("journal and scrape caches expire on the injected clock", async () => {
  const gauntlet = () => fetch(`${base}/api/gauntlet?ids=20261211-122115`, { headers: authed });
  // The log has the calls of earlier tests too, so the counts are taken before. One
  // request for one machine is one journal and one scrape.
  const baseJournal = journalProbes();
  const baseScrape = scrapeProbes();
  expect((await gauntlet()).status).toBe(200);
  const firstJournal = journalProbes();
  const firstScrape = scrapeProbes();
  expect(firstJournal - baseJournal).toBe(1);
  expect(firstScrape - baseScrape).toBe(1);

  // 1 ms later both TTLs hold (45 s for the journal, 10 s for the scrape).
  nowMs += 1;
  expect((await gauntlet()).status).toBe(200);
  expect(journalProbes()).toBe(firstJournal);
  expect(scrapeProbes()).toBe(firstScrape);

  // Past both TTLs on the simulated clock, both are read again.
  nowMs += 46_000;
  expect((await gauntlet()).status).toBe(200);
  expect(journalProbes()).toBe(firstJournal + 1);
  expect(scrapeProbes()).toBe(firstScrape + 1);
});

test("uptime and HTTP/SSH durations follow the injected clock", async () => {
  const metrics = async () => (await (await fetch(`${base}/metrics`)).text());
  const uptime = (text: string) => Number(/sortie_manager_process_uptime_seconds (\d+(?:\.\d+)?)/.exec(text)?.[1]);
  const before = uptime(await metrics());
  nowMs += 3_600_000;
  expect(uptime(await metrics()) - before).toBe(3600);
  // On a clock that stands still a request takes 0 s.
  const frozen = await metrics();
  const httpSum = (text: string) => Number(/sortie_manager_http_request_duration_seconds_sum\{route="\/api\/gauntlet"\} (\d+(?:\.\d+)?)/.exec(text)?.[1]);
  expect(httpSum(frozen)).toBe(0);
  expect((await fetch(`${base}/api/gauntlet?ids=20261211-122115`, { headers: authed })).status).toBe(200);
  expect(httpSum(await metrics())).toBe(0);
});

test("a session cookie stops working a week after the start", async () => {
  expect((await fetch(`${base}/api/meta`, { headers: authed })).status).toBe(200);
  nowMs += 604_800_000; // SESSION_MAX_MS, 7 days
  expect((await fetch(`${base}/api/meta`, { headers: authed })).status).toBe(401);
  // Back within the week the cookie works. (The production clock is monotonic.
  // `ageOf` stops at age 0 when a clock steps back, so a step neither extends
  // nor ends a session.)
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
    ws.onmessage = (e) => { if (typeof e.data === "string" && e.data.includes("exit")) resolve(JSON.parse(e.data).code); };
    ws.onerror = () => reject(new Error("launch socket failed"));
  });
  expect(code).toBe(0);
  expect(await fleet()).toBe(200);
  expect(lists()).toBe(before + 1);
});
