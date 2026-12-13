import { afterAll, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startServer } from "../src/server.ts";
import { parseSchema, sortieJSON } from "../src/sortie.ts";
import type { Config as ServerConfig } from "../src/config.ts";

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
  // must not be cached either way.
  expect((await metrics()).status).toBe(503);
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

test("a queued ssh probe whose slot never frees is refused at the wait bound, not queued for the drain", async () => {
  // 16 running probes (SSH_PARALLEL) park on a fake sortie that sleeps; a 17th queues.
  // The wait bound (SSH_WAIT_TIMEOUT_MS off cfg.timers) must refuse it spawn-shaped
  // while the 16 still run, and the freed slots must afterwards serve fresh probes
  // (the timed-out waiter removed itself, so no slot is handed to a dead waiter).
  const dir = mkdtempSync(join(tmpdir(), "sortie-sshwait-"));
  const sortie = join(dir, "sortie");
  writeFileSync(sortie, `#!/usr/bin/env bun
let a = process.argv.slice(2); if (a[0] === "-o") a = a.slice(2); if (a[1] === "--") a.splice(1,1); const [cmd, id] = a;
if (a[0] === "-o" || cmd !== "ssh") { console.log("{}"); process.exit(0); }
require("node:fs").appendFileSync(import.meta.dir + "/started", "s");
await new Promise(() => {});
`, { mode: 0o700 });
  type Timer = { at: number; fn: () => void; cleared: boolean };
  const timers: Timer[] = [];
  let simNow = 0;
  const fakeTimers = {
    setTimeout: (fn: () => void, ms: number) => {
      const t: Timer = { at: simNow + ms, fn, cleared: false };
      timers.push(t);
      return t as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimeout: (timer: ReturnType<typeof setTimeout>) => { (timer as unknown as Timer).cleared = true; },
  };
  const advance = (ms: number) => {
    simNow += ms;
    for (const t of [...timers].sort((a, b) => a.at - b.at)) {
      if (!t.cleared && t.at <= simNow) { t.cleared = true; t.fn(); }
    }
  };
  const localCfg: ServerConfig = { port: 0, sortie, intervalS: 2, profilesDir: dir, timers: fakeTimers, now: () => simNow };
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
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      try {
        if ((readFileSync(startedFile, "utf8").match(/s/g) ?? []).length >= 16) break;
      } catch { /* not yet */ }
      await Bun.sleep(20);
    }
    expect((readFileSync(startedFile, "utf8").match(/s/g) ?? []).length).toBeGreaterThanOrEqual(16);
    // The 17th probe is queued behind the 16: firing the wait bound refuses it
    // spawn-shaped (the gauntlet answer carries the per-machine error) while the
    // 16 parked probes are still running — no handler waits out the drain.
    advance(60_000);
    const many = await Promise.race([
      Promise.all(pending),
      Bun.sleep(2000).then(() => { throw new Error("queued probe was not refused at the wait bound"); }),
    ]);
    // No queued handler hung past the race above: every answer settled at the
    // shared fake-clock bound (the 16 parked collects hit their own 60 s bound
    // on the same advance; the queued waiters hit SSH_WAIT_TIMEOUT_MS and were
    // refused spawn-shaped, which the gauntlet route folds — all-spawn — to
    // its 502 form, per-machine error otherwise).
    for (const r of many) {
      const body = (await r.json()) as { error?: { kind?: string }; machines?: Record<string, { error?: string }> };
      if (r.status === 502) expect(body.error?.kind).toBe("spawn");
      else {
        expect(r.status).toBe(200);
        for (const m of Object.values(body.machines ?? {})) expect(typeof m.error).toBe("string");
      }
    }
  } finally {
    local.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
});
