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

// cfg.sortie is read at every spawn: changing it stands in for a sortie that
// goes missing and is repaired within the cache TTLs.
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

test("a failed sortie spawn is not cached, so /metrics and /api/gauntlet recover at once", async () => {
  const metrics = () => fetch(`${base}/metrics`, { headers: { host: new URL(base).host, ...authed } });
  const gauntlet = () => fetch(`${base}/api/gauntlet?ids=20261211-122115`, { headers: authed });

  // Without the binary /metrics has no fleet (503), and /api/gauntlet answers 502
  // with kind spawn: every probe failed to start, which is the server's failure
  // and not one machine's. The log names the failed `ls` with the rid of the
  // /metrics request.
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
  // The rid leads from this line to the request, so it must have the form that
  // requestId() makes and accepts.
  expect(fleetLog?.rid, "the rid of the fleet line").toMatch(/^[A-Za-z0-9._-]{1,64}$/);
  const broken = await gauntlet();
  expect(broken.status).toBe(502);
  const brokenBody = (await broken.json()) as { error?: { kind: string; message: string } };
  expect(brokenBody.error?.kind).toBe("spawn");
  // The page does not get the configured path; it is in the log.
  expect(brokenBody.error?.message).toBe("cannot run sortie");

  // Repaired within the TTL: both must answer without waiting for the 15 s of the
  // `ls` cache or the 45 s of the journal cache.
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

test("a queued ssh probe that gets no slot is refused after a bounded wait", async () => {
  // 16 probes (SSH_PARALLEL) run a fake sortie that sleeps, and the 17th waits.
  // SSH_WAIT_TIMEOUT_MS on the injected timers refuses it, although no slot became
  // free.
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
    // All 16 have started their fake sortie.
    const startedFile = join(dir, "started");
    await until(() => existsSync(startedFile) && readFileSync(startedFile, "utf8").length >= 16);
    // The answer for the 17th machine carries the refusal.
    advance(60_000);
    const many = await Promise.all(pending);
    // The 16 running probes reach their own bound of 60 s in the same step. Each error is
    // its own: sortie itself runs, so none says that it cannot.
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
  // `ls` as sortie prints it: one warning on stderr for a record it skips, and exit 0.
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
    // The warning of a listed machine differs from poll to poll, and its page shows it.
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

test("GET /api/sessions caches stripped redacted bytes per ls entry, serves 304, and refreshes after TTL", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sortie-sess-memo-"));
  const sortie = join(dir, "sortie");
  const dataFile = join(dir, "ls.json");
  const secret = `ghp_${"a".repeat(36)}`;
  writeFileSync(dataFile, JSON.stringify({ items: [{ id: "20261224-010101", profile: "shell", machine: "running", deploy_key: true, note: secret }] }));
  writeFileSync(sortie, `#!/bin/sh\ncat "${dataFile}"\n`, { mode: 0o700 });
  const clock = fakeTimers();
  const local = startServer({ port: 0, sortie, intervalS: 2, profilesDir: dir, timers: clock, now: clock.now }, schema, token);
  const url = `http://127.0.0.1:${local.port}/api/sessions`;
  try {
    const r1 = await fetch(url, { headers: authed });
    expect(r1.status).toBe(200);
    expect(r1.headers.get("vary")).toBe("Accept-Encoding");
    expect(r1.headers.get("content-length")).not.toBeNull();
    const etag1 = r1.headers.get("etag");
    expect(etag1).toBeTruthy();
    const b1 = await r1.json() as { items: Record<string, unknown>[] };
    expect(b1.items[0]?.deploy_key).toBeUndefined();
    expect(String(b1.items[0]?.note)).not.toContain(secret);

    // Revalidate with matching ETag -> 304.
    const r304 = await fetch(url, { headers: { ...authed, "if-none-match": etag1 ?? "" } });
    expect(r304.status).toBe(304);
    expect(r304.headers.get("vary")).toBe("Accept-Encoding");

    // Within TTL, even if backing file changes, memo matches lsCached() entry.
    writeFileSync(dataFile, JSON.stringify({ items: [{ id: "20261224-020202", profile: "shell", machine: "running" }] }));
    const r2 = await fetch(url, { headers: authed });
    expect(r2.headers.get("etag")).toBe(etag1);
    expect((await r2.json() as { items: { id: string }[] }).items[0]?.id).toBe("20261224-010101");

    // After TTL expires, fresh ls produces new bytes and new ETag.
    clock.advance(15_000);
    const r3 = await fetch(url, { headers: authed });
    expect(r3.headers.get("etag")).not.toBe(etag1);
    expect((await r3.json() as { items: { id: string }[] }).items[0]?.id).toBe("20261224-020202");
  } finally {
    await local.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
});

