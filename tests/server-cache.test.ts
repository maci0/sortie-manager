import { afterAll, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startServer } from "../src/server.ts";
import { parseSchema, sortieJSON } from "../src/sortie.ts";
import type { Config as ServerConfig } from "../src/config.ts";
import { captureStderr } from "./fixtures/capture-stderr.ts";
import { fakeTimers } from "./fixtures/fake-timers.ts";
import { until } from "./fixtures/until.ts";

const fake = join(import.meta.dir, "fixtures", "fake-sortie");
chmodSync(fake, 0o755);
const schemaDoc = await sortieJSON({ port: 0, sortie: fake, intervalS: 2, profilesDir: "/tmp/x" } as ServerConfig, ["schema"]);
if (!schemaDoc.ok) throw new Error(schemaDoc.message);
const schema = parseSchema(schemaDoc.data);
const token = "test-token";

// cfg.sortie is read on every spawn, so flipping it stands in for sortie going
// missing and then being repaired, all within one server's cache TTLs.
const cfg: ServerConfig = { port: 0, sortie: "/nonexistent/sortie-manager-test", intervalS: 2, profilesDir: join(import.meta.dir, "..", ".scratch", "test-cache-profiles") };
const probe = startServer(cfg, schema, token);
const port = probe.port;
if (port === undefined) throw new Error("test server has no port");
await probe.stop(true);
cfg.port = port;
const server = startServer(cfg, schema, token);
afterAll(() => server.stop(true));

const base = `http://127.0.0.1:${port}`;
const authed = { cookie: `sortie_manager=${token}` };

test("a failed sortie spawn is not cached for the TTL: /metrics and /api/gauntlet recover at once", async () => {
  const metrics = () => fetch(`${base}/metrics`, { headers: { host: new URL(base).host, ...authed } });
  const gauntlet = () => fetch(`${base}/api/gauntlet?ids=20261211-122115`, { headers: authed });

  // Broken binary: probes fail. /metrics has no fleet to show (503); /api/gauntlet
  // answers 502 kind spawn when every probe failed to spawn (the binary itself
  // missing is a server failure, not per-machine data; see the gauntlet handler
  // in server.ts. sshProbe never rejects, so the run completes) — the failure
  // must not be cached either way. The /metrics 503 pivots to its cause in the
  // log: fleetMetrics names the failed `ls` inventory beside the scrape's rid
  // instead of leaving only the handler's generic 500 line.
  const cap = captureStderr();
  let metricsStatus: number;
  try {
    metricsStatus = (await metrics()).status;
  } finally {
    cap.restore();
  }
  expect(metricsStatus).toBe(503);
  const fleetLog = cap.lines.map((l) => { try { return JSON.parse(l) as { msg?: string; cmd?: string; kind?: string; rid?: string }; } catch { return {}; } }).find((e) => e.msg === "fleet metrics inventory failed");
  expect(fleetLog?.cmd).toBe("ls");
  expect(fleetLog?.kind).toBe("spawn");
  // The rid pivots the fleet line to the /metrics request: it must be the
  // bounded request-id shape requestId() mints/accepts, never an empty or
  // unbounded string a broken bind could leak into the log line.
  expect(fleetLog?.rid, "fleet log rid shape").toMatch(/^[A-Za-z0-9._-]{1,64}$/);
  const broken = await gauntlet();
  expect(broken.status).toBe(502);
  const brokenBody = (await broken.json()) as { error?: { kind: string; message: string } };
  expect(brokenBody.error?.kind).toBe("spawn");
  // The configured binary path stays in the operator log; the page sees the bare form.
  expect(brokenBody.error?.message).toBe("cannot run sortie");

  // Binary repaired within the same TTL window: both must answer without waiting out
  // the 15 s ls cache or the 45 s journal cache held by a poisoned rejected promise.
  cfg.sortie = fake;
  const m = await metrics();
  expect(m.status).toBe(200);
  expect(await m.text()).toContain('sortie_manager_scrape_up{machine="20261211-122115",repo="o/r"} 1');
  const g = await gauntlet();
  expect(g.status).toBe(200);
  expect(((await g.json()) as { machines: Record<string, { tokens?: number }> }).machines["20261211-122115"]?.tokens).toBe(1200);
});

test("a fleet scrape does not wait for machines that a provider may have recycled", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sortie-recycled-"));
  const sortie = join(dir, "sortie");
  const items = ["running", "finished", "unknown"].map((machine, i) => ({ id: `20261211-12211${i}`, profile: "gauntlet", backend: "grok", repo: "o/r", machine }));
  writeFileSync(sortie, `#!/bin/sh\ncase "$*" in *ssh*) echo "$*" | grep -o '20261211-[0-9]*' | head -n 1 >> '${dir}/asked'; exit 1;; esac\necho '${JSON.stringify({ items })}'\n`, { mode: 0o700 });
  const server = startServer({ port: 0, sortie, intervalS: 1, profilesDir: dir }, { version: "t", profiles: ["gauntlet"], backends: ["grok"] }, "test-token");
  const cap = captureStderr();
  try {
    const page = await (await fetch(`http://127.0.0.1:${server.port}/metrics`, { headers: { cookie: "sortie_manager=test-token" } })).text();
    expect(page.match(/^sortie_manager_scrape_up\{.*$/gm)).toEqual(['sortie_manager_scrape_up{machine="20261211-122110",repo="o/r"} 0']);
    expect(readFileSync(join(dir, "asked"), "utf8")).toBe("20261211-122110\n");
  } finally { cap.restore(); server.stopAll(); rmSync(dir, { recursive: true, force: true }); }
});

test("a queued ssh probe whose slot never frees is refused at the wait bound, not queued for the drain", async () => {
  // 16 running probes (SSH_PARALLEL) park on a fake sortie that sleeps; a 17th queues.
  // The wait bound (SSH_WAIT_TIMEOUT_MS off cfg.timers) must refuse it
  // while the 16 still run, and the freed slots must afterwards serve fresh probes
  // (the timed-out waiter removed itself, so no slot is handed to a dead waiter).
  const dir = mkdtempSync(join(tmpdir(), "sortie-sshwait-"));
  const sortie = join(dir, "sortie");
  writeFileSync(sortie, `#!/bin/sh
[ "$1" = ssh ] || { echo '{}'; exit 0; }
printf s >> "\${0%/*}/started"
exec sleep 60
`, { mode: 0o700 });
  const fake = fakeTimers();
  const { advance } = fake;
  const localCfg: ServerConfig = { port: 0, sortie, intervalS: 2, profilesDir: dir, timers: fake, now: fake.now };
  const local = startServer(localCfg, schema, token);
  const localPort = local.port;
  if (localPort === undefined) throw new Error("test server has no port");
  const localBase = `http://127.0.0.1:${localPort}`;
  const localAuth = { cookie: `sortie_manager=${token}` };
  try {
    const ids = Array.from({ length: 17 }, (_, i) => `20261211-1221${String(i).padStart(2, "0")}`);
    const pending = ids.map((target) => fetch(`${localBase}/api/gauntlet?ids=${target}`, { headers: localAuth }));
    // Wait until all 16 running probes have spawned their fake sortie.
    const startedFile = join(dir, "started");
    await until(() => existsSync(startedFile) && readFileSync(startedFile, "utf8").length >= 16);
    // The 17th probe is queued behind the 16: firing the wait bound refuses it
    // (the gauntlet answer carries the per-machine error) while the
    // 16 parked probes are still running — no handler waits out the drain.
    advance(60_000);
    const many = await Promise.all(pending);
    // No queued handler hung: every answer settled at the
    // shared fake-clock bound (the 16 parked collects hit their own 60 s bound
    // on the same advance; the queued waiters hit SSH_WAIT_TIMEOUT_MS and were
    // refused, each with its own error: sortie itself runs, so no answer says it cannot).
    const errors: unknown[] = [];
    for (const r of many) {
      expect(r.status).toBe(200);
      const body = (await r.json()) as { machines?: Record<string, { error?: string }> };
      errors.push(...Object.values(body.machines ?? {}).map((m) => m.error));
    }
    expect(errors).toHaveLength(17);
    expect(errors).toContain("too many SSH reads at once, try again");
    expect(errors.join("\n")).not.toContain("cannot run sortie");
  } finally {
    local.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a failed ls that replaces an expired answer is logged once, as itself and not as a cached one", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sortie-lsttl-"));
  const sortie = join(dir, "sortie");
  writeFileSync(sortie, `#!/bin/sh\n[ -e "${dir}/down" ] && { echo '{"error":{"kind":"remote","message":"boom"}}' >&2; exit 1; }\necho '{"items":[]}'\n`, { mode: 0o700 });
  const clock = fakeTimers();
  const local = startServer({ port: 0, sortie, intervalS: 2, profilesDir: dir, timers: clock, now: clock.now }, schema, token);
  const ask = async (rid: string) => (await fetch(`http://127.0.0.1:${local.port}/api/sessions`, { headers: { cookie: `sortie_manager=${token}`, "x-request-id": rid } })).status;
  const cap = captureStderr();
  try {
    expect(await ask("good")).toBe(200);
    writeFileSync(join(dir, "down"), "");
    clock.advance(16_000);
    expect(await ask("fails")).toBe(502);
    expect(await ask("replayed")).toBe(502);
    const lines = cap.lines.flatMap((l) => l.trim().split("\n")).filter((l) => l.includes("sortie command failed")).map((l) => JSON.parse(l) as { rid: string; cached?: boolean });
    expect(lines.map((l) => [l.rid, l.cached ?? false])).toEqual([["fails", false], ["replayed", true]]);
  } finally { cap.restore(); local.stop(true); rmSync(dir, { recursive: true, force: true }); }
});

test("a session file sortie cannot read is named to the page while it lasts, and logged once", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sortie-lswarn-"));
  const sortie = join(dir, "sortie");
  // `ls` as sortie prints it: a record it skips is one warning on stderr, exit 0.
  writeFileSync(sortie, `#!/bin/sh\ncat "${dir}/err" >&2\necho '{"items":[{"id":"20261224-010101","profile":"shell","machine":"unknown"}]}'\n`, { mode: 0o700 });
  const skipped = "session 20261224-020202 is corrupt: bad rendezvous";
  const say = (...warnings: string[]) => writeFileSync(join(dir, "err"), warnings.map((w) => `warning: ${w}\n`).join(""));
  const clock = fakeTimers();
  const local = startServer({ port: 0, sortie, intervalS: 2, profilesDir: dir, timers: clock, now: clock.now }, schema, token);
  const cap = captureStderr();
  try {
    const poll = async () => {
      clock.advance(15_000); // LS_TTL_MS
      return (await (await fetch(`http://127.0.0.1:${local.port}/api/sessions`, { headers: authed })).json()) as { items: unknown[]; warnings?: string[] };
    };
    const logged = () => cap.lines.flatMap((l) => l.trim().split("\n")).filter((l) => l.includes('"msg":"sortie ls warning"')).map((l) => (JSON.parse(l) as { warning?: string }).warning);
    // A listed machine's own warning differs from poll to poll, and its page shows it.
    say(skipped, "20261224-010101: machine status unknown: dial 10.0.0.1:52100");
    expect((await poll()).warnings).toEqual([skipped]);
    say(skipped, "20261224-010101: machine status unknown: dial 10.0.0.1:52101");
    expect((await poll()).warnings).toEqual([skipped]);
    expect(logged()).toEqual([skipped]);
    say();
    expect(Object.keys(await poll())).toEqual(["items"]);
    say(skipped);
    await poll();
    expect(logged(), "back after it was gone").toEqual([skipped, skipped]);
  } finally {
    cap.restore();
    await local.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
});
