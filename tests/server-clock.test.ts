import { afterAll, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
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
  expect((await gauntlet()).status).toBe(200);
  const firstJournal = journalProbes();
  const firstScrape = scrapeProbes();
  expect(firstJournal).toBeGreaterThan(0);
  expect(firstScrape).toBeGreaterThan(0);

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
