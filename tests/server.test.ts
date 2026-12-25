import { defined } from "../defined.ts";
import { afterAll, beforeEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loopbackHosts, startServer } from "../src/server.ts";
import { REDACT_MARGIN } from "../src/redact.ts";
import { Registry } from "../src/registry.ts";
import { parseSchema, sortieJSON } from "../src/sortie.ts";
import { captureStderr } from "./fixtures/capture-stderr.ts";
import { until } from "./fixtures/until.ts";
import { fakeTimers } from "./fixtures/fake-timers.ts";

const fake = join(import.meta.dir, "fixtures", "fake-sortie");
chmodSync(fake, 0o755);
const cfg = { port: 0, sortie: fake, intervalS: 2, profilesDir: join(import.meta.dir, "..", ".scratch", "test-profiles") };
const schemaDoc = await sortieJSON(cfg, ["schema"]);
if (!schemaDoc.ok) throw new Error(schemaDoc.message);
const token = "test-token";
// Port 0 picks a free port; the Host/Origin allow-list is built from cfg.port, so rebind it.
const probe = startServer(cfg, parseSchema(schemaDoc.data), token);
const port = probe.port;
if (port === undefined) throw new Error("test server has no port");
await probe.stop(true);
const serverRegistry = new Registry();
const server = startServer({ ...cfg, port }, parseSchema(schemaDoc.data), token, serverRegistry);
afterAll(() => server.stop(true));

const base = `http://127.0.0.1:${port}`;
const authed = { cookie: `sortie_manager=${token}` };
const FONT_BYTES = readFileSync(join(import.meta.dir, "..", "web", "fonts", "b612-latin-400-normal.woff2")).byteLength;
// This server's own registry: other test files' scrapes must not inflate the exact counts asserted below.
beforeEach(() => serverRegistry.reset());

// Poll until `pid` is reaped (kill(pid, 0) throws).
const expectReaped = (pid: number): Promise<void> =>
  until(() => { try { process.kill(pid, 0); return false; } catch { return true; } });

test("a dependency failure line carries the response request id, so the 502 pivots to its cause", async () => {
  const { lines: seen, restore: restoreStderr } = captureStderr();
  try {
    // release runs the failing rm: the sortie-command line must carry this request id.
    const res = await fetch(`${base}/api/sessions/20261211-122115/release`, {
      method: "POST",
      headers: { ...authed, origin: base, "x-request-id": "rid-release-1" },
      body: "{}",
    });
    expect(res.status).toBe(502);
    expect(res.headers.get("x-request-id")).toBe("rid-release-1");
    await res.text();
    // A down machine journal + scrape: both ssh failure lines carry this request id.
    const g = await fetch(`${base}/api/gauntlet?ids=20261211-130000`, { headers: { ...authed, "x-request-id": "rid-gauntlet-1" } });
    expect(g.headers.get("x-request-id")).toBe("rid-gauntlet-1");
    await g.text();
  } finally {
    restoreStderr();
  }
  const objs = seen.map((l) => { try { return JSON.parse(l.trim().split("\n").pop() ?? "{}") as Record<string, unknown>; } catch { return {} as Record<string, unknown>; } });
  const sortieLine = objs.find((o) => o.msg === "sortie command failed");
  expect(sortieLine?.rid).toBe("rid-release-1");
  const sshLines = objs.filter((o) => o.msg === "ssh probe failed");
  // A down machine (20261211-130000) journal + scrape fan out over ssh: both probes
  // fail and both must carry this request's rid. Pinning the count (not >0) catches
  // a fan-out that silently drops a probe or logs a success-path line in its place.
  expect(sshLines).toHaveLength(2);
  expect(sshLines.map((o) => o.id)).toEqual(["20261211-130000", "20261211-130000"]);
  for (const o of sshLines) expect(o.rid).toBe("rid-gauntlet-1");
  // And the finished local calls landed on this server registry counters.
  const self: string[] = [];
  serverRegistry.renderInto(self);
  const text = self.join("\n");
  expect(text).toContain("sortie_manager_sortie_commands_total{cmd=\"rm\",outcome=\"remote\"} 1");
  expect(text).toContain("sortie_manager_sortie_command_duration_seconds_count{cmd=\"rm\"} 1");
  expect(text).toContain("sortie_manager_streams_live 0");
});

test("a refused login leaves one warn line naming the request id and the refusal reason", async () => {
  const { lines: seen, restore: restoreStderr } = captureStderr();
  try {
    const res = await fetch(`${base}/login`, {
      method: "POST",
      redirect: "manual",
      headers: { "content-type": "application/json", origin: base, "x-request-id": "rid-login-1" },
      body: JSON.stringify({ t: "guess-the-token" }),
    });
    expect(res.status).toBe(401);
    await res.text();
  } finally {
    restoreStderr();
  }
  const objs = seen.map((l) => { try { return JSON.parse(l.trim().split("\n").pop() ?? "{}") as Record<string, unknown>; } catch { return {} as Record<string, unknown>; } }).filter((o) => o.msg === "login refused");
  expect(objs).toHaveLength(1);
  expect(objs[0]?.rid).toBe("rid-login-1");
  expect(objs[0]?.level).toBe("warn");
  expect(objs[0]?.reason).toBe("bad token");
  // The presented credential never reaches the log.
  expect(seen.join("")).not.toContain("guess-the-token");
});

test("a cached ls failure re-logs under the asking request rid, a fresh one only once", async () => {
  const falseBin = Bun.which("false"); // /usr/bin/false on macOS, no /bin/false
  if (falseBin === null) throw new Error("test prerequisite missing from PATH: false");
  const probe = startServer({ ...cfg, port: 0, sortie: falseBin }, parseSchema(schemaDoc.data), token);
  const p3 = probe.port;
  if (p3 === undefined) throw new Error("cached ls test server has no port");
  await probe.stop(true);
  const srv = startServer({ ...cfg, port: p3, sortie: falseBin }, parseSchema(schemaDoc.data), token);
  try {
    const b3 = `http://127.0.0.1:${p3}`;
    const loginRes = await fetch(`${b3}/login`, { method: "POST", redirect: "manual", headers: { "content-type": "application/json", origin: b3 }, body: JSON.stringify({ t: token }) });
    expect(loginRes.status).toBe(303);
    const ck = loginRes.headers.get("set-cookie") ?? "";
    await loginRes.text();
    const { lines: seen, restore: restoreStderr } = captureStderr();
    try {
      const first = await fetch(`${b3}/api/sessions`, { headers: { cookie: ck, origin: b3, "x-request-id": "rid-ls-first" } });
      expect(first.status).toBe(502);
      await first.text();
      const second = await fetch(`${b3}/api/sessions`, { headers: { cookie: ck, origin: b3, "x-request-id": "rid-ls-second" } });
      expect(second.status).toBe(502);
      await second.text();
    } finally { restoreStderr(); }
    const fails = seen.flatMap((l) => l.trim().split("\n")).map((l) => { try { return JSON.parse(l) as Record<string, unknown>; } catch { return {} as Record<string, unknown>; } }).filter((o) => o.msg === "sortie command failed" && o.cmd === "ls");
    const firstFails = fails.filter((o) => o.rid === "rid-ls-first");
    const secondFails = fails.filter((o) => o.rid === "rid-ls-second");
    expect(firstFails).toHaveLength(1);
    expect(firstFails[0]?.cached).not.toBe(true);
    expect(secondFails).toHaveLength(1);
    expect(secondFails[0]?.cached).toBe(true);
    // false exits 1 with no error line: parseSortieError defaults kind "error".
    // Pinning it (not truthy) keeps a kind regression — e.g. replay logging `undefined`
    // or the spawn kind — from passing as a successful pivot to the cause.
    expect(secondFails[0]?.kind).toBe("error");
    expect(secondFails[0]?.exitCode).toBe(1);
  } finally {
    await srv.stop(true);
  }
});
test("login outcomes are counted on /metrics and a success logs at info", async () => {
  const { lines: seen, restore: restoreStderr } = captureStderr();
  try {
    const bad = await fetch(`${base}/login`, { method: "POST", redirect: "manual", headers: { "content-type": "application/json", origin: base, "x-request-id": "rid-login-bad-first" }, body: JSON.stringify({ t: "not-the-token" }) });
    expect(bad.status).toBe(401);
    await bad.text();
    const ok = await fetch(`${base}/login`, { method: "POST", redirect: "manual", headers: { "content-type": "application/json", origin: base, "x-request-id": "rid-login-ok" }, body: JSON.stringify({ t: token }) });
    expect(ok.status).toBe(303);
    await ok.text();
  } finally { restoreStderr(); }
  const objs = seen.map((l) => { try { return JSON.parse(l.trim().split("\n").pop() ?? "{}") as Record<string, unknown>; } catch { return {} as Record<string, unknown>; } }).filter((o) => o.msg === "login accepted");
  expect(objs).toHaveLength(1);
  expect(objs[0]?.rid).toBe("rid-login-ok");
  expect(objs[0]?.level).toBe("info");
  const m = await fetch(`${base}/metrics`);
  const text = await m.text();
  expect(text).toContain("sortie_manager_logins_total{outcome=\"ok\"}");
  expect(text).toContain("sortie_manager_logins_total{outcome=\"refused\"}");
  expect(text).toContain("sortie_manager_page_failures_total{label=\"login_refused\"}");
});
test("refusals outside /api (bad Host/Origin on /login and /metrics, ?t= query token) log with rid+route+reason and never the token value", async () => {
  const { lines: seen, restore: restoreStderr } = captureStderr();
  try {
    const cases: [string, RequestInit][] = [
      [`${base}/metrics`, { headers: { host: "evil.example:9999", "x-request-id": "rid-metrics-deny" } }],
      [`${base}/login`, { method: "POST", headers: { host: "evil.example:9999", origin: base, "x-request-id": "rid-login-host" } }],
      [`${base}/login`, { method: "POST", headers: { origin: "http://evil.example", "x-request-id": "rid-login-origin" } }],
      [`${base}/login?t=${token}`, { redirect: "manual", headers: { "x-request-id": "rid-login-query" } }],
    ];
    for (const [u, init] of cases) { const r = await fetch(u, init); await r.text(); }
    const d = await fetch(`${base}/api/sessions`, { headers: { host: "evil.example:9999", "x-request-id": "rid-api-deny" } });
    await d.text();
  } finally { restoreStderr(); }
  const objs = seen.flatMap((l) => l.trim().split("\n")).map((l) => { try { return JSON.parse(l) as Record<string, unknown>; } catch { return {} as Record<string, unknown>; } });
  const denyFor = (rid: string) => objs.find((o) => o.rid === rid);
  expect(denyFor("rid-metrics-deny")?.msg).toBe("request denied");
  expect(denyFor("rid-metrics-deny")?.route).toBe("/metrics");
  expect(denyFor("rid-metrics-deny")?.reason).toBe("bad host");
  expect(denyFor("rid-login-host")?.route).toBe("other");
  expect(denyFor("rid-login-origin")?.reason).toBe("bad origin");
  expect(denyFor("rid-login-query")?.msg).toBe("login refused");
  expect(denyFor("rid-login-query")?.reason).toBe("query token");
  expect(denyFor("rid-api-deny")?.route).toBe("/api/sessions");
  expect(seen.join("")).not.toContain(token);
});
test("login sets an HttpOnly SameSite=Strict cookie only for the right token", async () => {
  // A query token is refused even when correct: it would land in logs, history and Referer.
  expect((await fetch(`${base}/login?t=wrong`, { redirect: "manual" })).status).toBe(401);
  const q = await fetch(`${base}/login?t=${token}`, { redirect: "manual" });
  expect(q.status).toBe(401);
  expect(q.headers.get("set-cookie")).toBeNull();
});

// Refused sign-ins are throttled in a sliding window: past the cap even the right token gets the
// same 401 (a guesser learns nothing, not even that the throttle tripped). Needs its own server
// instance so the burst cannot throttle the shared suite's logins.
test("a burst of refused logins throttles further sign-ins, right token included", async () => {
  const probe2 = startServer({ ...cfg, port: 0 }, parseSchema(schemaDoc.data), token);
  const p2 = probe2.port;
  if (p2 === undefined) throw new Error("login throttle test server has no port");
  await probe2.stop(true);
  const srv = startServer({ ...cfg, port: p2 }, parseSchema(schemaDoc.data), token);
  try {
    const b2 = `http://127.0.0.1:${p2}`;
    const login = (t: string) =>
      fetch(`${b2}/login`, { method: "POST", redirect: "manual", headers: { origin: b2, "content-type": "application/json" }, body: JSON.stringify({ t }) });
    const good = await login(token);
    expect(good.status).toBe(303);
    await good.text();
    for (let i = 0; i < 12; i++) {
      const r = await login(`guess-${i}`);
      expect(r.status).toBe(401);
      await r.text();
    }
    const during = await login(token);
    expect(during.status).toBe(401);
    expect(during.headers.get("set-cookie")).toBeNull();
    await during.text();
  } finally {
    await srv.stop(true);
  }
});

test("a concurrent login burst cannot slip past the throttle between its check and its record", async () => {
  // The throttle check and the failure record must be one synchronous step: if any handler can
  // suspend (reading its body) between reading "below cap" and recording its failure, a burst of
  // concurrent guesses all read below-cap and each is evaluated.
  const probeR = startServer({ ...cfg, port: 0 }, parseSchema(schemaDoc.data), token);
  const pR = probeR.port;
  if (pR === undefined) throw new Error("login race test server has no port");
  await probeR.stop(true);
  const srv = startServer({ ...cfg, port: pR }, parseSchema(schemaDoc.data), token);
  try {
    const bR = `http://127.0.0.1:${pR}`;
    const slowLogin = (t: string, ms: number) => {
      const body = JSON.stringify({ t });
      let cancelled = false;
      const stream = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(new TextEncoder().encode(body.slice(0, 5)));
          setTimeout(() => {
            if (cancelled) return; // the throttled refusal cancels the upload stream
            try {
              c.enqueue(new TextEncoder().encode(body.slice(5)));
              c.close();
            } catch {
              // Already closed by the refusal's cancel: nothing left to send.
            }
          }, ms);
        },
        cancel() {
          cancelled = true;
        },
      });
      return fetch(`${bR}/login`, { method: "POST", redirect: "manual", headers: { origin: bR, "content-type": "application/json" }, body: stream, duplex: "half" } as RequestInit);
    };
    const burst = await Promise.all([
      ...Array.from({ length: 40 }, (_, i) => slowLogin(`guess-${i}`, 60 + i)),
      slowLogin(token, 30),
    ]);
    const statuses = await Promise.all(
      burst.map(async (r) => {
        const s = r.status;
        const cookie = r.headers.get("set-cookie") !== null;
        await r.text();
        return { s, cookie };
      }),
    );
    expect(statuses).toHaveLength(41);
    expect(statuses.map((x) => [x.s, x.cookie])).toEqual(Array(41).fill([401, false]));
  } finally {
    await srv.stop(true);
  }
});

test("fragment login: the bare page posts the fragment token; only that exchange sets the cookie", async () => {
  const page = await fetch(`${base}/login`);
  expect(page.status).toBe(200);
  const html = await page.text();
  // The credential arrives in the fragment and is posted back same-origin; no query token is printed anywhere.
  expect(html).toContain("location.hash");
  expect(html).toContain('"/login"');
  // A wedged login POST fails as a network error naming the retry, not "Signing
  // in…" forever; a refusal keeps the expired-link text, and a failed fragment
  // strip is named instead of leaving the token in the address bar silently.
  expect(html).toContain("AbortController");
  expect(html).toContain("Could not reach sortie-manager to sign in");
  expect(html).toContain("Could not clear the sign-in token from the address bar");
  // The sign-in page carries the app's tokens, not the browser defaults.
  expect(html).toContain("#0b0e16");
  expect(html).toContain('"B612"');
  expect(html).not.toContain(token);
  expect(page.headers.get("referrer-policy")).toBe("no-referrer");
  expect(page.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
  // The login page's relaxed policy still bounds where its inline script may talk and what it
  // may embed: `default-src 'none'` alone would fall back for `connect-src`/`object-src`.
  expect(page.headers.get("content-security-policy")).toContain("connect-src 'self'");
  expect(page.headers.get("content-security-policy")).toContain("object-src 'none'");
  // The tab icon is an inline data: image, which `default-src 'none'` would refuse.
  expect(html).toContain('<link rel="icon" href="data:image/svg+xml,');
  expect(page.headers.get("content-security-policy")).toContain("img-src data:;");
  expect(page.headers.get("permissions-policy")).toContain("camera=()");
  // The fixed page is content-negotiated (Bun's fetch sends no Accept-Encoding by default,
  // so the leg above is identity): an explicit br offer encodes it, the body
  // round-trips to the bare page's HTML, and Vary rides on both.
  const offered = await fetch(`${base}/login`, { headers: { "accept-encoding": "br, zstd, gzip" } });
  expect(offered.status).toBe(200);
  expect(offered.headers.get("content-encoding")).toBe("br");
  expect(offered.headers.get("vary")).toBe("Accept-Encoding");
  expect(offered.headers.get("cache-control")).toBe("no-store");
  // Bun's fetch transparently decodes the br body, so the text round-trip proves the
  // encoding was valid; the wire size is pinned by the direct negotiateJson
  // sizing in tests/assets.test.ts and the curl wire checks in tests/release.test.ts.
  expect(await offered.text()).toBe(html);
  const identity = await fetch(`${base}/login`, { headers: { "accept-encoding": "identity" } });
  expect(identity.headers.get("content-encoding")).toBeNull();
  expect(identity.headers.get("vary")).toBe("Accept-Encoding");
  expect(await identity.text()).toBe(html);
  // Wrong token, missing token, and cross-origin posts all refuse; the cookie is never set.
  const post = (body: unknown, origin?: string) =>
    fetch(`${base}/login`, { method: "POST", redirect: "manual", headers: { "content-type": "application/json", ...(origin ? { origin } : {}) }, body: JSON.stringify(body) });
  expect((await post({ t: "wrong" }, base)).status).toBe(401);
  expect((await post({}, base)).status).toBe(401);
  expect((await post({ t: token }, "http://evil.example")).status).toBe(403);
  expect((await post({ t: token })).status).toBe(403);
  const ok = await post({ t: token }, base);
  expect(ok.status).toBe(303);
  expect(ok.headers.get("set-cookie")).toBe(`sortie_manager_${port}=${token}; HttpOnly; SameSite=Strict; Max-Age=604800; Path=/`);
  expect(ok.headers.get("location")).toBe("/");
});

test("signing in to a second server on this host keeps the browser signed in to the first", async () => {
  const second = startServer(cfg, parseSchema(schemaDoc.data), "second-token");
  try {
    // A browser's jar holds one value per name for a host, whatever the port, and sends all of them to every port.
    const jar = new Map<string, string>();
    const cookie = () => [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
    const servers = [[base, token], [`http://127.0.0.1:${second.port}`, "second-token"]] as const;
    for (const [at, t] of servers) {
      const res = await fetch(`${at}/login`, { method: "POST", redirect: "manual", headers: { origin: at, cookie: cookie() }, body: JSON.stringify({ t }) });
      const [name = "", value = ""] = (res.headers.get("set-cookie") ?? "").split(";")[0]?.split("=") ?? [];
      jar.set(name, value);
    }
    for (const [at] of servers) expect((await fetch(`${at}/api/meta`, { headers: { cookie: cookie() } })).status).toBe(200);
    // The other server's cookie opens nothing, under either name.
    for (const name of ["sortie_manager", `sortie_manager_${port}`]) expect((await fetch(`${base}/api/meta`, { headers: { cookie: `${name}=second-token` } })).status).toBe(401);
  } finally {
    await second.stop(true);
  }
});

test("a malformed login body is a refused sign-in, not a 500", async () => {
  // body() throws LaunchError on oversized/non-JSON input; the login POST must
  // answer the same 401 as a wrong token instead of throwing out of fetch().
  const bad = await fetch(`${base}/login`, { method: "POST", redirect: "manual", headers: { origin: base, "content-type": "application/json" }, body: "not json" });
  expect(bad.status).toBe(401);
  // Over the 512 KiB serve cap Bun refuses before the handler (413): still a
  // refused sign-in, never a 500, and an oversized body can never carry a valid
  // token, so no throttle slot is claimed for it.
  const big = await fetch(`${base}/login`, { method: "POST", redirect: "manual", headers: { origin: base, "content-type": "application/json" }, body: "x".repeat(600_000) });
  expect(big.status).toBe(413);
});

test("a same-name cookie planted before login does not shadow the login cookie", async () => {
  // Another loopback app can plant a `sortie_manager=junk` cookie (cookies are not port-scoped);
  // browsers send equal-path cookies in creation order, so the plant precedes ours. cookieOf
  // takes the last value (the login set), and a wrong last value still fails closed.
  expect((await fetch(`${base}/api/meta`, { headers: { cookie: `sortie_manager=junk; sortie_manager=${token}` } })).status).toBe(200);
  expect((await fetch(`${base}/api/meta`, { headers: { cookie: `sortie_manager=${token}; sortie_manager=junk` } })).status).toBe(401);
});

test("a port-0 server admits the Host bearing its bound port", async () => {
  // The Host/Origin allow-list is built from cfg.port; with port 0 it must be re-scoped to the
  // bound ephemeral port, or every real request to it 421s.
  const eph = startServer(cfg, parseSchema(schemaDoc.data), token);
  try {
    const p = eph.port;
    if (p === undefined) throw new Error("ephemeral server has no port");
    expect(p).not.toBe(0);
    expect((await fetch(`http://127.0.0.1:${p}/api/meta`, { headers: authed })).status).toBe(200);
    expect((await fetch(`http://localhost:${p}/api/meta`, { headers: authed })).status).toBe(200);
    expect((await fetch(`http://127.0.0.1:${p}/api/meta`, { headers: { ...authed, host: `[::1]:${p}` } })).status).toBe(200);
    expect((await fetch(`http://127.0.0.1:${p}/api/meta`, { headers: { ...authed, host: `127.0.0.1:${port}` } })).status).toBe(421);
  } finally {
    await eph.stop(true);
  }
});

test("a case-variant loopback Host and Origin pass the allowlist; every other variant still refuses", async () => {
  // Host names and origin hosts are ASCII case-insensitive (RFC 9110 §4.2): a client that
  // preserves typed case (`LOCALHOST:<port>`) names the same authority a browser lowercases,
  // so `hostAllowed`/`originAllowed` fold case before the allowlist compare. Fold is the only
  // relaxation: a trailing dot, a foreign host or a foreign origin still refuse (421/403).
  expect((await fetch(`${base}/api/meta`, { headers: { ...authed, host: `LOCALHOST:${port}` } })).status).toBe(200);
  expect((await fetch(`${base}/api/meta`, { headers: { ...authed, host: `LocalHost:${port}` } })).status).toBe(200);
  expect((await fetch(`${base}/api/meta`, { headers: { ...authed, host: `localhost.:${port}` } })).status).toBe(421);
  expect((await fetch(`${base}/api/sessions/20261211-122115/release`, { method: "POST", headers: { ...authed, origin: `http://LOCALHOST:${port}` }, body: "{}" })).status).not.toBe(403);
  expect((await fetch(`${base}/api/meta`, { headers: { ...authed, origin: "http://EVIL.example" } })).status).toBe(403);
});

test("the API refuses a missing cookie, a foreign Host and a cross-origin write", async () => {
  expect((await fetch(`${base}/api/sessions`)).status).toBe(401);
  expect((await fetch(`${base}/api/sessions`, { headers: { ...authed, host: "evil.example:80" } })).status).toBe(421);
  const cross = await fetch(`${base}/api/sessions/20261211-122115/release`, { method: "POST", headers: { ...authed, origin: "http://evil.example" }, body: "{}" });
  expect(cross.status).toBe(403);
});

test("a malformed Host gets a header-carrying 421, not Bun's stack-trace page", async () => {
  // Raw socket: fetch will not send a Host Bun parses as a bare-path target, which is the input that used to throw at `new URL(req.url)`.
  const { connect } = await import("node:net");
  const raw = await new Promise<string>((resolve) => {
    const s = connect(port, "127.0.0.1", () => s.write(`GET /api/meta HTTP/1.1\r\nHost: 127.0.0.1:${port}@evil\r\nCookie: sortie_manager=${token}\r\nConnection: close\r\n\r\n`));
    let d = "";
    s.on("data", (c) => (d += c));
    s.on("end", () => resolve(d));
    s.on("error", () => resolve(d));
    setTimeout(() => { s.destroy(); resolve(d); }, 2000);
  });
  expect(raw).toContain("421");
  expect(raw.toLowerCase()).toContain("content-security-policy");
  expect(raw).not.toContain("DevErrorPage");
  // Accounted like every /api reply: the rid echoes and the 421 counts under route="other".
  // Pin the minted rid itself, not mere presence: a broken mint echoing the
  // malformed Host (or any unbounded bytes) into the header must fail here.
  expect(raw.match(/x-request-id: [A-Za-z0-9._-]{1,64}\r\n/)?.[0], "421 rid is a bounded request id").toMatch(/^x-request-id: [A-Za-z0-9._-]{1,64}\r\n$/);
  const metrics = await (await fetch(`${base}/metrics`)).text();
  expect(metrics).toContain(`sortie_manager_http_requests_total{route="other",status="4xx"} `);
});

test("sessions pass sortie's JSON through; meta comes from sortie schema", async () => {
  const r = await fetch(`${base}/api/sessions`, { headers: authed });
  expect(r.status).toBe(200);
  // A GET that negotiated no encoding (identity) still carries Vary, so a
  // shared cache keys the fleet answer per encoding either way.
  expect(r.headers.get("vary")).toBe("Accept-Encoding");
  const sessionsBody = (await r.json()) as { items: { id: string }[] };
  expect(sessionsBody.items[0]?.id).toBe("20261211-122115");
  // `deploy_key` ships in fake-sortie's ls but no web/ reader names it (Item has no such field): the polled wire payload drops it per machine.
  expect(sessionsBody.items[0]).not.toHaveProperty("deploy_key");
  const meta = (await (await fetch(`${base}/api/meta`, { headers: authed })).json()) as { version: string; launch: string; profiles: string[] };
  expect(meta.version).toBe("9.9.9");
  expect(meta.profiles).toEqual(["gauntlet", "shell"]);
  // The absolute profiles dir is a local install fact the page never reads: it stays out of meta.
  expect(meta).not.toHaveProperty("profilesDir");
});

test("sortie's JSON error line becomes the response error; usage maps to 400", async () => {
  const rm = await fetch(`${base}/api/sessions/20261211-122115/release`, { method: "POST", headers: { ...authed, origin: base }, body: "{}" });
  expect(rm.status).toBe(502);
  expect(await rm.json()).toEqual({ error: { kind: "remote", message: "machine did not answer" } });
  const st = await fetch(`${base}/api/sessions/20261211-122115`, { headers: authed });
  expect(st.status).toBe(400);
  expect((await fetch(`${base}/api/sessions/not-an-id`, { headers: authed })).status).toBe(400);
});

test("custom profiles round-trip and refuse a script without #!", async () => {
  const put = (script: string) =>
    fetch(`${base}/api/profiles/demo`, { method: "PUT", headers: { ...authed, origin: base }, body: JSON.stringify({ script }) });
  expect((await put("echo hi\n")).status).toBe(400);
  expect((await put("#!/bin/sh\necho hi\n")).status).toBe(200);
  expect((await put("#!/bin/sh\r\necho hi\r\n")).status).toBe(200);
  const list = (await (await fetch(`${base}/api/profiles`, { headers: authed })).json()) as { custom: { name: string; script: string }[] };
  expect(list.custom.find((c) => c.name === "demo")?.script).toBe("#!/bin/sh\necho hi\n");
  expect((await fetch(`${base}/api/profiles/demo`, { method: "DELETE", headers: { ...authed, origin: base } })).status).toBe(200);
  const putAux = () => fetch(`${base}/api/profiles/aux`, { method: "PUT", headers: { ...authed, origin: base }, body: JSON.stringify({ script: "#!/bin/sh\n" }) });
  expect((await fetch(`${base}/api/profiles/..%2Fx`, { method: "PUT", headers: { ...authed, origin: base }, body: '{"script":"#!"}' })).status).toBe(400);
  expect((await putAux()).status).toBe(400); // Windows reserved device name, with .sh extension included

});

test("session/profile path segments percent-decode once before validation; verbs never decode", async () => {
  // The page percent-encodes the id (encodeURIComponent); url.pathname stays encoded, so
  // without the server-side decode an id outside [A-Za-z0-9._-] (caf%C3%A9) compared encoded
  // against the decoded fleet id and every action 400ed. Decode-once + gate: %2F becomes "/"
  // inside the segment and still fails SESSION_ID, %252F decodes once to a literal %2F and
  // fails too, and a malformed escape keeps the raw segment and fails the same gate.
  for (const raw of ["a%2Fb", "%252F", "%zz", "caf%C3%A9", "a%20b"]) {
    const res = await fetch(`${base}/api/sessions/${raw}/release`, { method: "POST", headers: { ...authed, origin: base }, body: "{}" });
    expect(res.status, raw).toBe(400);
    await res.text();
  }
  // An encoded valid id decodes to the same id and reaches the handler (502 from the fake
  // sortie's failing rm, never the 400 gate).
  const ok = await fetch(`${base}/api/sessions/20261211%2D122115/release`, { method: "POST", headers: { ...authed, origin: base }, body: "{}" });
  expect(ok.status).toBe(502);
  await ok.text();
  // Route verbs stay raw: an encoded verb spelling never matches its handler.
  const verb = await fetch(`${base}/api/sessions/20261211-122115/%72elease`, { method: "POST", headers: { ...authed, origin: base }, body: "{}" });
  expect(verb.status).toBe(404);
  await verb.text();
  // The profile segment decodes the same way: ..%2Fx decodes to ../x and still 400s.
  const prof = await fetch(`${base}/api/profiles/..%2Fx`, { method: "PUT", headers: { ...authed, origin: base }, body: '{"script":"#!"}' });
  expect(prof.status).toBe(400);
  await prof.text();
});

test("a terminal websocket needs a known kind and a valid id", async () => {
  // Without upgrade headers, so the refusal is the answer; a valid terminal would say "websocket upgrade failed".
  const why = async (query: string) => {
    const res = await fetch(`${base}/ws/term?${query}`, { headers: { ...authed, origin: base } });
    return [res.status, ((await res.json()) as { error: { message: string } }).error.message];
  };
  expect(await why("kind=rm&id=20261211-122115")).toEqual([400, "unknown terminal kind"]);
  expect(await why("kind=shell&id=x")).toEqual([400, "invalid session id"]);
  for (const mode of ["", "HEAD", "abc123", "4be81c2;id", "4be81c2 --output=x"]) {
    expect(await why(`kind=show&id=20261211-122115&mode=${encodeURIComponent(mode)}`), mode).toEqual([400, "unknown terminal kind"]);
  }
  expect(await why("kind=show&id=20261211-122115")).toEqual([400, "unknown terminal kind"]);
  expect(await why("kind=shell&id=20261211-122115")).toEqual([400, "websocket upgrade failed"]);
});

test("a non-object terminal frame is logged redacted, never verbatim", async () => {
  const { lines: seen, restore: restoreStderr } = captureStderr();
  const secret = "Bearer TOPSECRETVALUE99";
  // A shell that stays open: the fake's exits at once, and its socket with it, before a late frame lands.
  const wrapper = join(import.meta.dir, "..", ".scratch", "test-open-shell");
  writeFileSync(wrapper, "#!/bin/sh\nexec sleep 60\n", { mode: 0o755 });
  const probeShell = startServer({ ...cfg, sortie: wrapper }, parseSchema(schemaDoc.data), token, new Registry());
  const shellPort = defined(probeShell.port);
  await probeShell.stop(true);
  const srv = startServer({ ...cfg, sortie: wrapper, port: shellPort }, parseSchema(schemaDoc.data), token, new Registry());
  try {
    const ws = new WebSocket(`ws://127.0.0.1:${shellPort}/ws/term?kind=shell&id=20261211-122115`, { headers: { ...authed, origin: `http://127.0.0.1:${shellPort}` } } as unknown as string[]);
    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => resolve();
      ws.onerror = () => reject(new Error("terminal failed to open"));
    });
    ws.send(JSON.stringify(secret));
    await until(() => seen.some((l) => l.includes("terminal input frame is not an object")));
    ws.close();
  } finally {
    restoreStderr();
    srv.stopAll();
    rmSync(wrapper, { force: true });
  }
  // Pin the whole line shape, not only non-containment: a frame logged
  // verbatim (secret intact) or under a different msg both fail here, while
  // the old toBeDefined + not.toContain let a differently-worded or
  // differently-shaped log line pass so long as the secret was absent.
  const frameRow = JSON.parse(defined(seen.find((l) => l.includes("terminal input frame is not an object")))) as Record<string, unknown>;
  expect(frameRow.msg).toBe("terminal input frame is not an object, dropped");
  expect(frameRow.id).toBe("20261211-122115");
  expect(String(frameRow.frame ?? "")).not.toContain("TOPSECRETVALUE99");
  expect(String(frameRow.frame ?? "")).toContain("[redacted]");
});

test("gauntlet totals cover the machines that answered and name the ones that did not", async () => {
  const ok = "20261211-122115";
  const down = "20261211-130000";
  const r = await fetch(`${base}/api/gauntlet?ids=${ok},${down}`, { headers: authed });
  expect(r.status).toBe(200);
  const body = (await r.json()) as { machines: Record<string, { tokens?: number; error?: string }>; fleet: { machines: number; tokens: number; tokPerS: number; live: number | null } };
  expect(body.machines[ok]?.tokens).toBe(1200);
  expect(body.machines[down]?.error).toBe("ssh: connect to host: Connection refused");
  expect([body.fleet.machines, body.fleet.tokens]).toEqual([1, 1200]);
  expect(body.fleet.live).toBeNull(); // One scrape gives no rate interval.
  expect(body.fleet.tokPerS).toBeCloseTo(1200 / 600); // ended a minute before the journal's clock
  expect((await fetch(`${base}/api/gauntlet?ids=${ok},x;reboot`, { headers: authed })).status).toBe(400);
});

test("component updates run over ssh and report each machine's output and outcome", async () => {
  const post = (id: string, b: string, headers: Record<string, string> = { ...authed, origin: base }) =>
    fetch(`${base}/api/sessions/${id}/components`, { method: "POST", headers, body: b });
  const ok = "20261211-122115";
  expect((await post(ok, '{"mode":"check"}', { origin: base })).status).toBe(401);
  expect((await post(ok, '{"mode":"check"}', { ...authed, origin: "http://evil.example" })).status).toBe(403);
  expect((await post(ok, '{"mode":"rm -rf"}')).status).toBe(400);
  expect((await post(ok, "{}")).status).toBe(400);
  expect((await post("x;reboot", '{"mode":"check"}')).status).toBe(400);
  const r = await post(ok, '{"mode":"check"}');
  expect(r.status).toBe(200);
  expect(await r.json()).toEqual({ ok: true, output: "New release: v1.1 (running v1)\nmicroagent v2 is current (latest release: v2)" });
  expect(await (await post("20261211-130000", '{"mode":"update"}')).json()).toEqual({ ok: false, output: "ssh: connect to host: Connection refused" });
});

test("/metrics without the cookie serves only this process's series; with it, the fleet page", async () => {
  expect((await fetch(`${base}/metrics`, { headers: { host: "evil.example:80" } })).status).toBe(421);
  // Cookie-free (Prometheus) principal: no fleet labels, no token counts, no scrape fan-out.
  const anon = await fetch(`${base}/metrics`, { headers: { host: new URL(base).host } });
  expect(anon.status).toBe(200);
  const anonBody = await anon.text();
  expect(anonBody).not.toContain("20261211-122115");
  expect(anonBody).not.toContain("gauntlet_tokens_total");
  expect(anonBody).not.toContain("sortie_manager_scrape_up");
  expect(anonBody).not.toContain("sortie_manager_machine_info");
  expect(anonBody).toContain("sortie_manager_ssh_probes_in_flight");
  expect(anonBody).toContain("sortie_manager_process_uptime_seconds ");
  // Deny side: a valid cookie presented cross-origin or with a cross-site/
  // same-site fetch stamp downgrades to the self series, never fleet.
  for (const headers of [
    { ...authed, origin: "http://evil.example" },
    { ...authed, "sec-fetch-site": "cross-site" },
    { ...authed, "sec-fetch-site": "same-site" },
  ]) {
    const deniedFleet = await fetch(`${base}/metrics`, { headers });
    expect(deniedFleet.status).toBe(200);
    const deniedBody = await deniedFleet.text();
    expect(deniedBody).not.toContain("sortie_manager_machine_info");
    expect(deniedBody).not.toContain("sortie_manager_scrape_up");
    expect(deniedBody).not.toContain("gauntlet_tokens_total");
    expect(deniedBody).toContain("sortie_manager_process_uptime_seconds ");
  }
  const r = await fetch(`${base}/metrics`, { headers: { host: new URL(base).host, ...authed } });
  expect(r.status).toBe(200);
  expect(r.headers.get("content-type")).toStartWith("text/plain; version=0.0.4");
  const body = await r.text();
  expect(body).toMatch(/^# HELP sortie_manager_machine_info \S.*\n# TYPE sortie_manager_machine_info gauge\nsortie_manager_machine_info\{[^}]*machine="20261211-122115"[^}]*\} 1$/m);
  expect(body).toContain('sortie_manager_scrape_up{machine="20261211-122115",repo="o/r"} 1');
  expect(body).toContain('gauntlet_tokens_total{machine="20261211-122115",repo="o/r",gen_ai_agent_name="microagent",gauntlet_review="r",gauntlet_token_type="output"} 1200');
  // The server's own RED and SSH series ride the same page, unlabelled by machine.
  // A scrape cannot contain its own request yet, so scrape a second time.
  const again = await (await fetch(`${base}/metrics`, { headers: { host: new URL(base).host, ...authed } })).text();
  // The registry is process-wide and other test files scrape /metrics too, so counts are at least 1, not exactly 1.
  expect(again).toMatch(/sortie_manager_http_requests_total\{route="\/metrics",status="2xx"\} [1-9]\d*$/m);
  expect(again).toMatch(/sortie_manager_http_request_duration_seconds_bucket\{route="\/metrics",le="\+Inf"\} [1-9]\d*$/m);
  expect(again).toContain("sortie_manager_ssh_probes_in_flight 0");
  expect(again).toContain("sortie_manager_ssh_probes_waiting 0");
});

test("GET /healthz is a cookie-free liveness probe (Host check only, no fan-out) tracked in RED", async () => {
  const ok = await fetch(`${base}/healthz`);
  expect(ok.status).toBe(200);
  expect(await ok.text()).toBe("ok\n");
  // Same hardening as cookie-free /metrics: a browser/proxy must not sniff the text body
  // as HTML, frame it, or leak the probe URL via Referer.
  expect(ok.headers.get("x-content-type-options")).toBe("nosniff");
  expect(ok.headers.get("x-frame-options")).toBe("DENY");
  expect(ok.headers.get("referrer-policy")).toBe("no-referrer");
  // Minted server-side (no inbound id sent): must be a fresh UUID, not any
  // truthy string — a broken mint echoing "" padded or a constant would pass truthy.
  expect(ok.headers.get("x-request-id")).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  const head = await fetch(`${base}/healthz`, { method: "HEAD" });
  expect(head.status).toBe(200);
  expect(await head.text()).toBe("");
  expect((await fetch(`${base}/healthz`, { headers: { host: "evil.example:80" } })).status).toBe(421);
  // Liveness, not readiness: a probe must not trigger sortie/ssh fan-out.
  const m = await (await fetch(`${base}/metrics`)).text();
  expect(m).toMatch(/sortie_manager_http_requests_total\{route="\/healthz",status="2xx"\} [1-9]/);
});

test("launch copies run the validated spec detached N times and report each result", async () => {
  const post = (b: unknown, headers: Record<string, string> = { ...authed, origin: base }) => fetch(`${base}/api/launch`, { method: "POST", headers, body: JSON.stringify(b) });
  const dir = import.meta.dir;
  expect((await post({ spec: { dir }, count: 2 }, { origin: base })).status).toBe(401);
  expect((await post({ spec: { dir }, count: 2 }, { ...authed, origin: "http://evil.example" })).status).toBe(403);
  for (const count of [0, 21, 1.5, "3", undefined]) {
    const r = await post({ spec: { dir }, count });
    expect(r.status).toBe(400);
    expect(((await r.json()) as { error: { message: string } }).error.message).toBe("Machines must be a whole number from 1 to 20");
  }
  const invalid = await post({ spec: { dir, profile: "nope" }, count: 2 });
  expect(invalid.status).toBe(400);
  expect(((await invalid.json()) as { error: { message: string } }).error.message).toStartWith("Profile must be one of");
  expect((await post({ spec: { dir: "relative" }, count: 2 })).status).toBe(400);

  const ok = await post({ spec: { dir, profile: "shell" }, count: 3 });
  expect(ok.status).toBe(200);
  expect(((await ok.json()) as { results: unknown[] }).results).toEqual(Array(3).fill({ ok: true, data: { id: "20261212-000000", cwd: "/fake-cwd", detached: true } }));
  const failed = (await (await post({ spec: { dir, profile: "shell", message: "fail" }, count: 2 })).json()) as { results: unknown[] };
  expect(failed.results).toEqual(Array(2).fill({ ok: false, kind: "internal", message: "backend refused the machine", exitCode: 1 }));
});

test("an NFD retry of an in-flight launch joins it instead of provisioning a second machine", async () => {
  // One logical launch spelled NFC then NFD (a macOS-pasted retry): the dedup hash
  // folds NFC (`launchHash`, src/server.ts), so the second submit joins the running
  // job and replays its result rather than running a second copy. The dir is the
  // test dir itself (exists under either spelling on this host); the message carries
  // the differing spellings, since cwd already canonicalizes through `existing()`.
  const slowDir = join(import.meta.dir, "..", ".scratch", "launch-nfc-slow");
  rmSync(slowDir, { recursive: true, force: true });
  mkdirSync(slowDir, { recursive: true });
  const slowSortie = join(slowDir, "sortie");
  const runCount = join(slowDir, "runs");
  // Count each `run` invocation (the fake answers identically every time, so only
  // the count separates a replayed join from a second provisioning run), and sleep
  // so the retry arrives while the first copy is still in flight. `$3` is the
  // command (`run`) after `-o json`; the argv the server spawns is
  // `sortie -o json run --detach ...` (`launchCopy`/`detachedArgv`).
  writeFileSync(
    slowSortie,
    `#!/bin/sh\nif [ "$3" = run ]; then echo x >> "${runCount}"; sleep 2; fi\nexec "${fake}" "$@"\n`,
    { mode: 0o755 },
  );
  const slowProbe = startServer({ ...cfg, port: 0, sortie: slowSortie }, parseSchema(schemaDoc.data), token);
  const slowPort = slowProbe.port;
  if (slowPort === undefined) throw new Error("slow launch test server has no port");
  await slowProbe.stop(true);
  const slowServer = startServer({ ...cfg, port: slowPort, sortie: slowSortie }, parseSchema(schemaDoc.data), token);
  const slowBase = `http://127.0.0.1:${slowPort}`;
  try {
    const post = (message: string) =>
      fetch(`${slowBase}/api/launch`, {
        method: "POST",
        headers: { ...authed, origin: slowBase, "content-type": "application/json" },
        body: JSON.stringify({ spec: { dir: import.meta.dir, profile: "shell", message }, count: 1 }),
      });
    const first = post("caf\u00e9 task");
    // Let the first claim its hash and start its copy before the retry arrives.
    await new Promise((r) => setTimeout(r, 300));
    const second = await post("cafe\u0301 task");
    expect(second.status).toBe(200);
    const secondBody = (await second.json()) as { results: unknown[] };
    const firstRes = await first;
    expect(firstRes.status).toBe(200);
    const firstBody = (await firstRes.json()) as { results: unknown[] };
    // One run, replayed: both replies carry the identical single result, and the
    // wrapper saw exactly one `run` (a second provisioning would append again).
    expect(secondBody.results).toEqual(firstBody.results);
    expect(firstBody.results).toEqual([{ ok: true, data: { id: "20261212-000000", cwd: "/fake-cwd", detached: true } }]);
    expect(readFileSync(runCount, "utf8")).toBe("x\n");
  } finally {
    await slowServer.stop(true);
    rmSync(slowDir, { recursive: true, force: true });
  }
});

test("desktop socket carries raw bytes both ways and refuses a bad id or a missing cookie", async () => {
  expect((await fetch(`${base}/ws/desktop?id=x`, { headers: { ...authed, origin: base } })).status).toBe(400);
  expect((await fetch(`${base}/ws/desktop?id=20261211-122115`, { headers: { origin: base } })).status).toBe(401);
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/desktop?id=20261211-122115`, { headers: { ...authed, origin: base } } as unknown as string[]);
  ws.binaryType = "arraybuffer";
  const got: number[] = [];
  const done = new Promise<void>((resolve, reject) => {
    ws.onerror = () => reject(new Error("desktop socket failed"));
    ws.onmessage = (e) => {
      got.push(...new Uint8Array(e.data as ArrayBuffer));
      if (got.length === 12) ws.send(new Uint8Array([0, 255, 10, 13]));
      if (got.length >= 16) resolve();
    };
  });
  await done;
  ws.close();
  expect(new TextDecoder().decode(new Uint8Array(got.slice(0, 12)))).toBe("RFB 003.008\n");
  expect(got.slice(12)).toEqual([0, 255, 10, 13]);
});

test("a view-only desktop socket completes the RFB handshake, then drops input; a full socket passes it", async () => {
  // The client's opening bytes, then KeyEvent (type 4) and FramebufferUpdateRequest (type 3).
  // The fake VNC server greets with its version and echoes whatever reaches it.
  const greeting = [...new TextEncoder().encode("RFB 003.008\n")];
  const handshake = [greeting, [1], [1]]; // version, security type None, ClientInit (shared)
  const keyEvent = [4, 1, 0, 0, 0, 0, 0, 0x61];
  const fbReq = [3, 1, 0, 0, 0, 0, 0, 10, 0, 10];
  const reached = (suffix: string, want: number[]) =>
    new Promise<number[]>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/desktop?id=20261211-122115${suffix}`, { headers: { ...authed, origin: base } } as unknown as string[]);
      ws.binaryType = "arraybuffer";
      const got: number[] = [];
      let sent = false;
      const end = () => { clearTimeout(timer); ws.close(); resolve(got.slice(greeting.length)); };
      const timer = setTimeout(end, 25_000); // what arrived names the missing step
      ws.onerror = () => { clearTimeout(timer); reject(new Error("desktop socket failed")); };
      ws.onmessage = (e) => {
        got.push(...new Uint8Array(e.data as ArrayBuffer));
        if (!sent && got.length >= greeting.length) {
          sent = true;
          for (const m of [...handshake, keyEvent, fbReq]) ws.send(new Uint8Array(m));
        }
        if (got.length >= greeting.length + want.length) end();
      };
    });
  const full = [...handshake, keyEvent, fbReq].flat();
  expect(await reached("", full)).toEqual(full);
  // View-only: the KeyEvent is dropped before the pipe, everything else arrives in order.
  const viewed = [...handshake, fbReq].flat();
  expect(await reached("&viewOnly=1", viewed)).toEqual(viewed);
}, 60_000);

test("a preview of a VNC server that wants a password ends with the reason", async () => {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/desktop?id=20261211-122115&viewOnly=1`, { headers: { ...authed, origin: base } } as unknown as string[]);
  ws.binaryType = "arraybuffer";
  const ended = new Promise<string>((resolve) => { ws.onclose = (e) => resolve(`${e.code} ${e.reason}`); });
  ws.onmessage = () => { ws.send(new TextEncoder().encode("RFB 003.008\n")); ws.send(new Uint8Array([2])); ws.onmessage = null; };
  expect(await Promise.race([ended, Bun.sleep(5000).then(() => "still open")])).toBe("1011 the VNC server asks for a password, which this page cannot send");
}, 12000);

test("noVNC modules are served to the session only, and nothing else under that path", async () => {
  const ok = await fetch(`${base}/novnc/core/rfb.js`, { headers: authed });
  expect(ok.status).toBe(200);
  expect(ok.headers.get("content-type")).toStartWith("text/javascript");
  expect(await ok.text()).toContain("export default class RFB");
  expect((await fetch(`${base}/novnc/core/rfb.js`)).status).toBe(401);
  for (const p of ["/novnc/package.json", "/novnc/core/../package.json", "/novnc/core/%2e%2e/package.json", "/novnc/docs/API.md", "/novnc/core/nope.js", `/novnc/core/${"a".repeat(5000)}.js`]) {
    expect((await fetch(`${base}${p}`, { headers: authed })).status).toBe(404);
  }
});

test("a body over the byte limit is refused in bytes, not UTF-16 units", async () => {
  const big = JSON.stringify({ script: `#!\n${"\u00e9".repeat(300000)}` }); // 300k units, 600k bytes
  const r = await fetch(`${base}/api/profiles/demo`, { method: "PUT", headers: { ...authed, origin: base }, body: big });
  // Bun.serve caps the body it buffers at MAX_BODY_BYTES before the handler runs
  // (413), so parseBody's streaming 400 is the second line for a body Bun admits.
  expect(r.status).toBe(413);
  await r.text().catch(() => "");
});

test("a body on a route that never reads it is capped at the serve layer, not buffered whole", async () => {
  // Bun's default maxRequestBodySize is 128 MiB; the fall-through 404 never reads
  // req.body, so without the serve cap a 2 MiB body was accepted whole (404 after
  // the full upload) instead of refusing at the same 512 KiB ceiling.
  const r = await fetch(`${base}/api/nope`, { method: "POST", headers: { ...authed, origin: base }, body: "x".repeat(2 * 1024 * 1024) });
  expect(r.status).toBe(413);
  await r.text().catch(() => "");
});

test("a body that is not valid UTF-8, or carries a BOM, is refused instead of silently mangled", async () => {
  const bad = new Uint8Array([0x7b, 0x22, 0x61, 0x22, 0x3a, 0x22, 0xff, 0x22, 0x7d]);
  const r1 = await fetch(`${base}/api/profiles/demo`, { method: "PUT", headers: { ...authed, origin: base }, body: bad });
  expect(r1.status).toBe(400);
  expect(((await r1.json()) as { error: { message: string } }).error.message).toBe("request body is not valid UTF-8");
  const bom = new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode(JSON.stringify({ script: "#!\n" }))]);
  const r2 = await fetch(`${base}/api/profiles/demo`, { method: "PUT", headers: { ...authed, origin: base }, body: bom });
  expect(r2.status).toBe(400);
  expect(((await r2.json()) as { error: { message: string } }).error.message).toBe("request body is not JSON");
});

test("a profile script with a lone surrogate or NUL is refused, not stored rewritten", async () => {
  for (const script of ["#!\nbad\ud800\n", "#!\na\u0000b\n"]) {
    const r = await fetch(`${base}/api/profiles/demo`, { method: "PUT", headers: { ...authed, origin: base }, body: JSON.stringify({ script }) });
    expect(r.status).toBe(400);
  }
});

test("kill takes one validated pid and reports the machine's refusal", async () => {
  const kill = (b: unknown) => fetch(`${base}/api/sessions/20261211-122115/kill`, { method: "POST", headers: { ...authed, origin: base }, body: JSON.stringify(b) });
  for (const pid of [1, 0, -5, 1.5, "4242", "1; rm -rf /", 4194305, undefined]) expect((await kill({ pid })).status).toBe(400);
  // `started` is the /proc starttime the row was clicked from, re-checked remotely before
  // the signal: a recycled pid (same number, different process) refuses instead of dying.
  for (const started of [-1, 1.5, "6000", Number.MAX_SAFE_INTEGER + 1]) expect((await kill({ pid: 4242, started })).status).toBe(400);
  expect(await (await kill({ pid: 4242, started: 6000 })).json()).toEqual({ ok: true });
  const recycled = await kill({ pid: 4242, started: 7000 });
  expect(recycled.status).toBe(502);
  expect(((await recycled.json()) as { error: { message: string } }).error.message).toBe("kill: (4242) - No such process");
  expect(await (await kill({ pid: 4242 })).json()).toEqual({ ok: true });
  const gone = await kill({ pid: 99 });
  expect(gone.status).toBe(502);
  expect(((await gone.json()) as { error: { message: string } }).error.message).toBe(
    "bash: kill: (99) - No such process",
  );
  // A refusal of sortie itself is JSON on stderr: the page gets its message, not the JSON.
  expect(await (await kill({ pid: 98 })).json()).toMatchObject({ error: { message: "no session matches 98" } });
});

test("every /api and /metrics reply carries x-request-id, minted or echoed", async () => {
  const minted = await fetch(`${base}/api/sessions`, { headers: authed });
  const rid = minted.headers.get("x-request-id");
  expect(rid).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/); // minted ids are UUIDs, not echoed junk
  const echoed = await fetch(`${base}/api/meta`, { headers: { ...authed, "x-request-id": "trace-abc-1" } });
  expect(echoed.headers.get("x-request-id")).toBe("trace-abc-1");
  const metrics = await fetch(`${base}/metrics`, { headers: { host: new URL(base).host, ...authed } });
  expect(metrics.headers.get("x-request-id")).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  // An inbound id outside the bounded charset is replaced, never reflected into the log line.
  const junk = await fetch(`${base}/api/meta`, { headers: { ...authed, "x-request-id": "has spaces/and slashes" } });
  expect(junk.headers.get("x-request-id")).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  // The session token supplied as the rid would be echoed and stored in the log ring
  // (served at /api/logs): it is replaced with a minted id, like the OTLP token.
  const leak = await fetch(`${base}/api/meta`, { headers: { ...authed, "x-request-id": token } });
  expect(leak.headers.get("x-request-id")).not.toBe(token);
  expect(leak.headers.get("x-request-id")).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  // Padding the token does not smuggle it past that scrub (exact-match bypass):
  // `x<token>` would be echoed verbatim and stored raw in the log ring.
  const padded = await fetch(`${base}/api/meta`, { headers: { ...authed, "x-request-id": `x${token}` } });
  expect(padded.headers.get("x-request-id") ?? "").not.toContain(token);
  expect(padded.headers.get("x-request-id")).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  const logs = (await (await fetch(`${base}/api/logs?q=${token}`, { headers: authed })).json()) as { items: { rid: string }[] };
  expect(logs.items.some((i) => i.rid === token)).toBe(false);
});

test("a launch validation error redacts a credential-shaped value in the echoed path", async () => {
  // `existing()` names the caller-supplied dir in its LaunchError; the 400 the
  // page reads must redact like every other remote/error tail, not echo a
  // `Bearer <value>`-shaped substring verbatim.
  const shaped = "Bearer abcdefghijklmnopqrstuvwxyz0123456789abcd";
  const res = await fetch(`${base}/api/launch`, {
    method: "POST",
    headers: { ...authed, origin: base, "content-type": "application/json" },
    body: JSON.stringify({ spec: { dir: `/tmp/${shaped}`, profile: "shell" }, count: 1 }),
  });
  expect(res.status).toBe(400);
  const body = await res.text();
  expect(body).not.toContain(shaped);
  expect(body).toContain("[redacted]");
});

let probeSeq = 0;

test("a failed /api request pivots by rid to its sortie failure line, and counts the sortie call", async () => {
  // One inbox for stderr, installed only for this test and always restored.
  const { lines: seen, restore: restoreStderr } = captureStderr();
  try {
    // Drive the pivot on a /api/gauntlet probe failure (exit_255 journal/scrape):
    // its ssh probe lines must carry the response's x-request-id.
    // A fresh id each run: the journal/scrape answers are TTL-cached per machine, so a
    // repeat id would join the cached promise and log no new probe line.
    // Unique per run without relying on wall-clock modulo: Date.now() % 100
    // cycles every 100 ids, so two runs landing on the same residue joined
    // the TTL-cached probe and logged no new failure line (flaky). A
    // process-unique counter plus the pid keeps runs apart; SESSION_ID
    // admits only MMDDHHMMSS-shaped seconds, so vary the seconds field.
    const probeId = `20261211-13${String((process.pid + (++probeSeq)) % 100).padStart(2, "0")}${String((process.pid * 7 + probeSeq) % 60).padStart(2, "0")}`;
    const r = await fetch(`${base}/api/gauntlet?ids=${probeId}`, { headers: { ...authed, "x-request-id": "rid-pivot-http" } });
    expect(r.status).toBe(200);
    expect(r.headers.get("x-request-id")).toBe("rid-pivot-http");
    const parsed = seen.map((l) => {
      try { return JSON.parse(l.trim().split("\n").pop() ?? "{}") as Record<string, unknown>; } catch { return {} as Record<string, unknown>; }
    });
    const access = parsed.filter((o) => o.msg === "request" && o.rid === "rid-pivot-http");
    const probeFails = parsed.filter((o) => o.msg === "ssh probe failed" && o.rid === "rid-pivot-http");
    expect(access).toHaveLength(1);
    expect(probeFails.map((o) => o.kind).sort()).toEqual(["journal", "scrape"]);
    // The sessions list makes the non-ssh ls call. Count its series before/after a
    // cache-busting rm (which busts the ls cache), so the delta is this request's.
    const lsCount = () => {
      const lines: string[] = [];
      serverRegistry.renderInto(lines);
      return Number(lines.join("\n").match(/sortie_manager_sortie_commands_total\{cmd="ls",outcome="ok"\} (\d+)/)?.[1] ?? "0");
    };
    const before = lsCount();
    const rm = await fetch(`${base}/api/sessions/20261211-122115/release`, { method: "POST", headers: { ...authed, origin: base, "content-type": "application/json" }, body: JSON.stringify({}) });
    expect(rm.status).toBe(502); // the fixture's rm fails remote; the call still counts
    const ls = await fetch(`${base}/api/sessions`, { headers: authed });
    expect(ls.status).toBe(200);
    expect(lsCount()).toBe(before + 1); // exactly one fresh ls call after the cache bust
  } finally {
    restoreStderr();
  }
});

test("ssh probes record their kind: a gauntlet page splits journal from scrape failures", async () => {
  const r = await fetch(`${base}/api/gauntlet?ids=20261211-130000`, { headers: authed });
  expect(r.status).toBe(200);
  const lines: string[] = [];
  serverRegistry.renderInto(lines);
  const text = lines.join("\n");
  expect(text).toContain('sortie_manager_ssh_probes_total{kind="journal",outcome="exit_255"}');
  expect(text).toContain('sortie_manager_ssh_probes_total{kind="scrape",outcome="exit_255"}');
  expect(text).toContain('sortie_manager_ssh_probe_duration_seconds_count{kind="journal"} 1');
  expect(text).toContain('sortie_manager_ssh_probe_duration_seconds_count{kind="scrape"} 1');
});

test("doctor answers a failed-check report instead of an error envelope", async () => {
  const r = await fetch(`${base}/api/doctor?backend=grok&profile=gauntlet`, { headers: authed });
  expect(r.status).toBe(200);
  expect(await r.json()).toEqual({ ok: false, checks: [{ name: "disk", status: "fail", message: "low space" }] });
});

test("doctor report and launch-copy failures mask credential-shaped values like every other remote tail", async () => {
  // A sortie wrapper whose doctor report and launch error both carry a credential flag: the
  // page must see [redacted], never the value (the fromSortie envelope already masked its own).
  const dir = join(import.meta.dir, "..", ".scratch", "doctor-redact-home");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const wrapper = join(dir, "sortie");
  const secret = "--auth-token hunter2supersecret";
  writeFileSync(
    wrapper,
    `#!/bin/sh\nif [ "$3" = doctor ]; then printf '%s\\n' '{"ok":false,"checks":[{"name":"disk","status":"fail","message":"${secret}"}]}'; exit 1; fi\nif [ "$3" = run ]; then printf '%s\\n' '{"error":{"kind":"internal","message":"${secret}"}}' >&2; exit 1; fi\nexec "${fake}" "$@"\n`,
    { mode: 0o755 },
  );
  const docCfg = { ...cfg, port: 0, sortie: wrapper };
  const docProbe = startServer(docCfg, parseSchema(schemaDoc.data), token);
  const docPort = docProbe.port;
  if (docPort === undefined) throw new Error("doctor redact test server has no port");
  await docProbe.stop(true);
  const docServer = startServer({ ...docCfg, port: docPort }, parseSchema(schemaDoc.data), token);
  const docBase = `http://127.0.0.1:${docPort}`;
  try {
    const doc = await fetch(`${docBase}/api/doctor?backend=grok`, { headers: authed });
    expect(doc.status).toBe(200);
    const docBody = (await doc.text()) as string;
    expect(docBody).not.toContain("hunter2supersecret");
    expect(docBody).toContain("--auth-token [redacted]");
    const launch = await fetch(`${docBase}/api/launch`, {
      method: "POST",
      headers: { ...authed, origin: docBase, "content-type": "application/json" },
      body: JSON.stringify({ spec: { dir: import.meta.dir, profile: "shell" }, count: 1 }),
    });
    expect(launch.status).toBe(200);
    const launchBody = (await launch.text()) as string;
    expect(launchBody).not.toContain("hunter2supersecret");
    expect(launchBody).toContain("--auth-token [redacted]");
  } finally {
    await docServer.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("denied /api and bad-Host /metrics replies still carry x-request-id and count in RED", async () => {
  const count4xx = () => {
    const lines: string[] = [];
    serverRegistry.renderInto(lines);
    return lines.join("\n").match(/sortie_manager_http_requests_total\{route="\/api\/sessions",status="4xx"\} (\d+)/)?.[1] ?? "0";
  };
  const before = count4xx();
  const unauthed = await fetch(`${base}/api/sessions`, { headers: { "x-request-id": "trace-denied-1" } });
  expect(unauthed.status).toBe(401);
  expect(unauthed.headers.get("x-request-id")).toBe("trace-denied-1");
  expect(Number(count4xx())).toBe(Number(before) + 1);
  const badHost = await fetch(`${base}/metrics`, { headers: { host: "evil.example:80" } });
  expect(badHost.status).toBe(421);
  expect(badHost.headers.get("x-request-id")).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
});

test("denied page/login/ws failures count in RED under their bounded route, successes stay quiet", async () => {
  const count = (route: string, status: string) => {
    const lines: string[] = [];
    serverRegistry.renderInto(lines);
    return Number(lines.join("\n").match(new RegExp(`sortie_manager_http_requests_total\\{route="${route.replace(/\//g, "\\/")}",status="${status}"\\} (\\d+)`))?.[1] ?? "0");
  };
  const pageBefore = count("other", "4xx");
  expect((await fetch(`${base}/`, { headers: { host: "evil.example:80" } })).status).toBe(421);
  expect(count("other", "4xx")).toBe(pageBefore + 1);
  const loginBefore = count("other", "4xx");
  expect((await fetch(`${base}/login?t=wrong`, { redirect: "manual" })).status).toBe(401);
  expect(count("other", "4xx")).toBe(loginBefore + 1);
  const wsBefore = count("/ws/term", "4xx");
  const h = { ...authed, origin: base, upgrade: "websocket", connection: "Upgrade", "sec-websocket-version": "13", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==" };
  expect((await fetch(`${base}/ws/term?kind=rm&id=20261211-122115`, { headers: h })).status).toBe(101); // let in to be told why, still counted
  expect(count("/ws/term", "4xx")).toBe(wsBefore + 1);
  const okBefore = count("other", "2xx");
  expect((await fetch(`${base}/`, { headers: authed })).status).toBe(200);
  expect(count("other", "2xx")).toBe(okBefore);
});

test("streaming spawns are capped: past the cap a desktop socket is closed, not spawned", async () => {
  const socks: WebSocket[] = [];
  const opened = (ws: WebSocket) =>
    new Promise<void>((resolve, reject) => {
      ws.onopen = () => resolve();
      ws.onerror = () => reject(new Error("desktop socket failed to open"));
    });
  try {
    // The cap is 256 live streaming spawns; 260 sockets must leave at least 4 refused.
    for (let i = 0; i < 260; i++) {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/desktop?id=20261211-122115&v=${i}`, { headers: { ...authed, origin: base } } as unknown as string[]);
      ws.binaryType = "arraybuffer";
      socks.push(ws);
      await opened(ws);
    }
    // Refused sockets are closed by the server at once (1011); accepted ones stay open
    // on the fake's echo pipe. Poll until every socket settled OPEN or CLOSED, then the
    // cap is exact: 260 offered, 256 live, the other 4 closed. A looser `>=4` also
    // passed a cap of 250; counting only CONNECTING missed peers still CLOSING.
    await until(() => socks.filter((w) => w.readyState === WebSocket.CLOSED).length >= 4);
    expect(socks.filter((w) => w.readyState === WebSocket.OPEN)).toHaveLength(256);
    expect(socks.filter((w) => w.readyState === WebSocket.CLOSED)).toHaveLength(4);
  } finally {
    for (const w of socks) try { w.close(); } catch { /* already closed */ }
  }
}, 60_000);

test("stopAll kills live desktop stream processes instead of orphaning them", async () => {
  // Sleep wrapper recording its pid, so the assertion below can check the spawned
  // stream process itself died — the socket closing alone also happens when
  // stopAll stops the listener without killing streamProcs, which is exactly the
  // orphan this test exists to forbid.
  const dir = join(import.meta.dir, "..", ".scratch", "stopall-desktop");
  mkdirSync(dir, { recursive: true });
  const pidFile = join(dir, "child.pid");
  const wrapper = join(dir, "fake-sortie-sleep");
  writeFileSync(wrapper, `#!/bin/sh\nif [ "\${1:-}" = "-o" ]; then shift 2; fi\ncase "\${1:-}" in\n  schema) exec "${fake}" schema;;\nesac\necho $$ > "${pidFile}"\nexec sleep 60\n`, { mode: 0o755 });
  const stopCfg = { ...cfg, sortie: wrapper };
  const probe3 = startServer(stopCfg, parseSchema(schemaDoc.data), token);
  const p3 = probe3.port;
  if (p3 === undefined) throw new Error("stopAll probe has no port");
  await probe3.stop(true);
  const srv = startServer({ ...stopCfg, port: p3 }, parseSchema(schemaDoc.data), token);
  const b3 = `http://127.0.0.1:${p3}`;
  const ws = new WebSocket(`ws://127.0.0.1:${p3}/ws/desktop?id=20261211-122115`, { headers: { ...authed, origin: b3 } } as unknown as string[]);
  ws.binaryType = "arraybuffer";
  try {
    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => resolve();
      ws.onerror = () => reject(new Error("desktop socket failed to open"));
    });
    await new Promise((r) => setTimeout(r, 200));
    // The stream proc must be live before stopAll (else the kill assertion below is vacuous).
    await until(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").endsWith("\n"));
    const pid = Number(readFileSync(pidFile, "utf8").trim());
    expect(Number.isInteger(pid)).toBe(true);
    process.kill(pid, 0); // throws if already dead
    const closed = new Promise<void>((resolve) => { ws.onclose = () => resolve(); });
    srv.stopAll();
    await closed;
    // The named contract: the live stream process is killed, not orphaned to outlive the server.
    await expectReaped(pid);
  } finally {
    try { ws.close(); } catch { /* already closed */ }
    try { srv.stop(true); } catch { /* already stopped */ }
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);

test("stopAll kills a probe still waiting on its machine", async () => {
  const dir = join(import.meta.dir, "..", ".scratch", "probe-stopall");
  mkdirSync(dir, { recursive: true });
  const pidFile = join(dir, "probe.pid");
  const wrapper = join(dir, "fake-sortie-ssh");
  writeFileSync(wrapper, `#!/bin/sh\nif [ "\${1:-}" = ssh ]; then echo $$ > '${pidFile}'; exec sleep 60; fi\nexec '${fake}' "$@"\n`, { mode: 0o755 });
  const probeStop = startServer({ ...cfg, sortie: wrapper }, parseSchema(schemaDoc.data), token, new Registry());
  const stopPort = defined(probeStop.port);
  try {
    // The aborted request is the expected end: its server is going away.
    const pending = fetch(`http://127.0.0.1:${stopPort}/api/sessions/20261211-122115/probe?profile=gauntlet`, { headers: authed }).catch(() => null);
    await until(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").endsWith("\n"));
    const pid = Number(readFileSync(pidFile, "utf8").trim());
    expect(() => process.kill(pid, 0)).not.toThrow();
    probeStop.stopAll();
    await expectReaped(pid);
    await pending;
  } finally {
    const left = existsSync(pidFile) ? Number(readFileSync(pidFile, "utf8")) : 0;
    if (left > 0) { try { process.kill(left, "SIGKILL"); } catch { /* reaped */ } }
    try { probeStop.stop(true); } catch { /* already stopped */ }
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);

test("a missing sortie binary answers spawn errors instead of crashing the server", async () => {
  const probe2 = startServer({ ...cfg, sortie: "/nonexistent/sortie-xyz-123" }, parseSchema(schemaDoc.data), token);
  const ghostPort = probe2.port;
  if (ghostPort === undefined) throw new Error("ghost server has no port");
  await probe2.stop(true);
  const ghostRegistry = new Registry();
  const ghost = startServer({ ...cfg, sortie: "/nonexistent/sortie-xyz-123", port: ghostPort }, parseSchema(schemaDoc.data), token, ghostRegistry);
  try {
    const gbase = `http://127.0.0.1:${ghostPort}`;
    const api = await fetch(`${gbase}/api/sessions`, { headers: authed });
    expect(api.status).toBe(502);
    const spawnErr = ((await api.json()) as { error: { kind: string; message: string } }).error;
    expect(spawnErr.kind).toBe("spawn");
    // The configured binary path is a local install fact: the page sees the bare form.
    expect(spawnErr.message).not.toContain("/nonexistent/sortie-xyz-123");
    // sshProbe spawn errors (probe/gauntlet per-machine tails) take the same bare form:
    // the detail repeats the path via `posix_spawn '<path>'` and stays in errFields logs only.
    const probeErr = ((await (await fetch(`${gbase}/api/sessions/20261211-122115/probe?profile=gauntlet`, { headers: authed })).json()) as { error?: { message: string } }).error;
    expect(probeErr?.message).toBe("cannot run sortie");
    const gauntletBody = await (await fetch(`${gbase}/api/gauntlet?ids=20261211-122115`, { headers: authed })).text();
    expect(gauntletBody).not.toContain("/nonexistent/sortie-xyz-123");
    const lines: string[] = [];
    ghostRegistry.renderInto(lines);
    expect(lines.join("\n")).toContain('route="/api/sessions",status="5xx"');
    const closed = await new Promise<number>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${ghostPort}/ws/term?kind=shell&id=20261211-122115`, { headers: { ...authed, origin: gbase } } as unknown as string[]);
      ws.onclose = (e) => {
        resolve(e.code);
      };
      ws.onerror = () => {
        reject(new Error("terminal socket errored before closing"));
      };
    });
    expect(closed).toBe(1011);
    expect((await fetch(`${gbase}/api/meta`, { headers: authed })).status).toBe(200);
  } finally {
    await ghost.stop(true);
  }
});

test("doctor refuses an unknown backend/profile and a non-directory dir, and passes a valid one through", async () => {
  expect((await fetch(`${base}/api/doctor?backend=nope`, { headers: authed })).status).toBe(400);
  expect((await fetch(`${base}/api/doctor?profile=nope`, { headers: authed })).status).toBe(400);
  // In the words of the launch form, which has the same field.
  for (const [given, says] of [["relative", "Checkout must be an absolute path"], ["/no/such/dir", "Checkout does not exist: /no/such/dir"]]) {
    const refused = await fetch(`${base}/api/doctor?dir=${given}`, { headers: authed });
    expect([refused.status, await refused.json()]).toEqual([400, { error: { kind: "usage", message: says } }]);
  }
  expect((await fetch(`${base}/api/doctor?dir=${join(import.meta.dir, "fixtures", "fake-sortie")}`, { headers: authed })).status).toBe(400); // a file, not a directory
  expect((await fetch(`${base}/api/doctor?dir=%00`, { headers: authed })).status).toBe(400); // NUL makes statSync throw; still a bad dir, not a 500
  const dir = join(import.meta.dir, "..", ".scratch", "doctor-home");
  mkdirSync(dir, { recursive: true });
  const log = join(dir, "calls.log");
  writeFileSync(log, "");
  const wrapper = join(dir, "fake-sortie");
  writeFileSync(wrapper, `#!/bin/sh\necho "$PWD|$@" >> "${log}"\nif [ "$3" = doctor ]; then printf '%s\\n' '{"checks":[]}'; else exec "${fake}" "$@"; fi\n`, { mode: 0o755 });
  const docCfg = { ...cfg, sortie: wrapper, profilesDir: dir };
  const docSchema = await sortieJSON(docCfg, ["schema"]);
  if (!docSchema.ok) throw new Error(docSchema.message);
  const docServer = startServer({ ...docCfg, port: 0 }, parseSchema(docSchema.data), token);
  const docPort = docServer.port;
  if (docPort === undefined) throw new Error("doctor test server has no port");
  await docServer.stop(true);
  const docServer2 = startServer({ ...docCfg, port: docPort }, parseSchema(docSchema.data), token);
  try {
    const docBase = `http://127.0.0.1:${docPort}`;
    const ok = await fetch(`${docBase}/api/doctor?backend=grok&profile=shell&dir=${import.meta.dir}`, { headers: authed });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ checks: [] });
    const lines = readFileSync(log, "utf8").trim().split("\n").filter(Boolean);
    expect(lines.at(-1)).toBe(`${import.meta.dir}|-o json doctor --backend=grok --profile=shell`);
  } finally {
    await docServer2.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("doctor answers a lone-surrogate check name cleaned, not as a raw escape", async () => {
  const dir = join(import.meta.dir, "..", ".scratch", "doctor-lone-home");
  mkdirSync(dir, { recursive: true });
  const wrapper = join(dir, "fake-sortie");
  writeFileSync(wrapper, `#!/bin/sh\nif [ "$3" = doctor ]; then printf '%s\\n' '{"checks":[{"name":"a\\ud800b"}]}'; exit 1; else exec "${fake}" "$@"; fi\n`, { mode: 0o755 });
  const docCfg = { ...cfg, sortie: wrapper, profilesDir: dir };
  const docSchema = await sortieJSON(docCfg, ["schema"]);
  if (!docSchema.ok) throw new Error(docSchema.message);
  const docServer = startServer({ ...docCfg, port: 0 }, parseSchema(docSchema.data), token);
  try {
    const docBase = `http://127.0.0.1:${docServer.port}`;
    const res = await fetch(`${docBase}/api/doctor`, { headers: authed });
    const text = await res.text();
    expect(res.status).toBe(200);
    expect(text).not.toContain("\\ud800");
    expect((JSON.parse(text) as { checks: { name: string }[] }).checks[0]?.name).toBe("a\uFFFDb");
  } finally {
    await docServer.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("doctor redacts credential-shaped text in a failed-check report", async () => {
  // A failed check's message can carry a credential the checker printed; the report is
  // displayed remote text like every other line, so it gets the same redaction.
  const dir = join(import.meta.dir, "..", ".scratch", "doctor-redact-home");
  mkdirSync(dir, { recursive: true });
  const wrapper = join(dir, "fake-sortie");
  writeFileSync(wrapper, `#!/bin/sh\nif [ "$3" = doctor ]; then printf '%s\\n' '{"ok":false,"checks":[{"name":"x","status":"fail","message":"aws_secret_access_key=AKIAIOSFODNN7EXAMPLE token=ghp_1234567890abcdefghijklmnopqrstuv"}]}'; exit 1; else exec "${fake}" "$@"; fi\n`, { mode: 0o755 });
  const docCfg = { ...cfg, sortie: wrapper, profilesDir: dir };
  const docSchema = await sortieJSON(docCfg, ["schema"]);
  if (!docSchema.ok) throw new Error(docSchema.message);
  const docServer = startServer({ ...docCfg, port: 0 }, parseSchema(docSchema.data), token);
  try {
    const docBase = `http://127.0.0.1:${docServer.port}`;
    const res = await fetch(`${docBase}/api/doctor`, { headers: authed });
    const text = await res.text();
    expect(res.status).toBe(200);
    expect(text).not.toContain("AKIAIOSFODNN7EXAMPLE");
    expect(text).not.toContain("ghp_1234567890abcdefghijklmnopqrstuv");
    expect(text).toContain("[redacted]");
    expect((JSON.parse(text) as { checks: { message: string }[] }).checks[0]?.message).toContain("aws_secret_access_key=[redacted]");
  } finally {
    await docServer.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("doctor accepts an NFC dir spelling for an NFD-on-disk directory, like launch", async () => {
  // The on-disk name is NFD bytes (as APFS stores them); the query carries the NFC spelling.
  // On a byte-exact filesystem the NFC spelling alone does not open it, so doctor must try
  // the alternate normalization forms like launchArgv's existing() and run in the form found.
  const dir = join(import.meta.dir, "..", ".scratch", "doctor-nfd-home");
  const nfdDir = join(dir, "cafe\u0301");
  mkdirSync(nfdDir, { recursive: true });
  const log = join(dir, "calls.log");
  writeFileSync(log, "");
  const wrapper = join(dir, "fake-sortie");
  writeFileSync(wrapper, `#!/bin/sh\necho "$PWD|$@" >> "${log}"\nif [ "$3" = doctor ]; then printf '%s\\n' '{"checks":[]}'; else exec "${fake}" "$@"; fi\n`, { mode: 0o755 });
  const docCfg = { ...cfg, sortie: wrapper, profilesDir: dir };
  const docSchema = await sortieJSON(docCfg, ["schema"]);
  if (!docSchema.ok) throw new Error(docSchema.message);
  const docProbe = startServer({ ...docCfg, port: 0 }, parseSchema(docSchema.data), token);
  const docPort = docProbe.port;
  if (docPort === undefined) throw new Error("doctor NFD test server has no port");
  await docProbe.stop(true);
  const docServer = startServer({ ...docCfg, port: docPort }, parseSchema(docSchema.data), token);
  try {
    const docBase = `http://127.0.0.1:${docPort}`;
    const nfcDir = nfdDir.normalize("NFC");
    const ok = await fetch(`${docBase}/api/doctor?dir=${encodeURIComponent(nfcDir)}`, { headers: authed });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ checks: [] });
    const lines = readFileSync(log, "utf8").trim().split("\n").filter(Boolean);
    // The run happens in the on-disk form, whichever normalization the filesystem stores.
    expect(lines.at(-1)).toBe(`${nfdDir}|-o json doctor`);
  } finally {
    await docServer.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("release forwards --force only for force:true", async () => {
  const dir = join(import.meta.dir, "..", ".scratch", "release-home");
  mkdirSync(dir, { recursive: true });
  const log = join(dir, "calls.log");
  writeFileSync(log, "");
  const wrapper = join(dir, "fake-sortie");
  writeFileSync(wrapper, `#!/bin/sh\necho "$@" >> "${log}"\nexec "${fake}" "$@"\n`, { mode: 0o755 });
  const relCfg = { ...cfg, sortie: wrapper, profilesDir: dir };
  const relSchema = await sortieJSON(relCfg, ["schema"]);
  if (!relSchema.ok) throw new Error(relSchema.message);
  const relServer = startServer({ ...relCfg, port: 0 }, parseSchema(relSchema.data), token);
  const relPort = relServer.port;
  if (relPort === undefined) throw new Error("release test server has no port");
  await relServer.stop(true);
  const relServer2 = startServer({ ...relCfg, port: relPort }, parseSchema(relSchema.data), token);
  try {
    const relBase = `http://127.0.0.1:${relPort}`;
    const post = (b: unknown) => fetch(`${relBase}/api/sessions/20261211-122115/release`, { method: "POST", headers: { ...authed, origin: relBase }, body: JSON.stringify(b) });
    expect((await post({})).status).toBe(502);
    expect((await post({ force: true })).status).toBe(502);
    expect((await post({ force: "yes" })).status).toBe(502);
    const lines = readFileSync(log, "utf8").split("\n").filter((l) => l.includes(" rm "));
    expect(lines).toEqual(["-o json rm -- 20261211-122115", "-o json rm --force -- 20261211-122115", "-o json rm -- 20261211-122115"]);
  } finally {
    await relServer2.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a launch websocket carries the validated spec with --detach second, and refuses a bad spec", async () => {
  const dir = join(import.meta.dir, "..", ".scratch", "launch-home");
  mkdirSync(dir, { recursive: true });
  const log = join(dir, "calls.log");
  writeFileSync(log, "");
  const wrapper = join(dir, "fake-sortie");
  writeFileSync(wrapper, `#!/bin/sh\necho "$@" >> "${log}"\nexec "${fake}" "$@"\n`, { mode: 0o755 });
  const lauCfg = { ...cfg, sortie: wrapper, profilesDir: dir };
  const lauSchema = await sortieJSON(lauCfg, ["schema"]);
  if (!lauSchema.ok) throw new Error(lauSchema.message);
  const lauServer = startServer({ ...lauCfg, port: 0 }, parseSchema(lauSchema.data), token);
  const lauPort = lauServer.port;
  if (lauPort === undefined) throw new Error("launch test server has no port");
  await lauServer.stop(true);
  const lauServer2 = startServer({ ...lauCfg, port: lauPort }, parseSchema(lauSchema.data), token);
  try {
    const lauBase = `http://127.0.0.1:${lauPort}`;
    const wsOf = (spec: unknown) => new WebSocket(`ws://127.0.0.1:${lauPort}/ws/launch?spec=${encodeURIComponent(JSON.stringify(spec))}`, { headers: { ...authed, origin: lauBase } } as unknown as string[]);
    // A browser gives a page no answer to a refused socket, so the terminal itself says why and that nothing ran.
    const refused = async (ws: WebSocket) => {
      ws.binaryType = "arraybuffer";
      const said: string[] = [];
      ws.onmessage = (e) => said.push(typeof e.data === "string" ? e.data : new TextDecoder().decode(e.data as ArrayBuffer));
      const { code, reason } = await new Promise<CloseEvent>((resolve) => { ws.onclose = resolve; });
      return { said, code, reason };
    };
    const exit = JSON.stringify({ t: "exit", code: 2 });
    const missing = `Checkout does not exist: /${"é".repeat(80)}`; // over the 123 bytes a close reason holds
    expect(await refused(wsOf({ dir: missing.slice(25), profile: "shell" }))).toEqual({ said: [missing, exit], code: 1008, reason: `Checkout does not exist: /${"é".repeat(48)}` });
    expect(await refused(new WebSocket(`ws://127.0.0.1:${lauPort}/ws/term?kind=rm&id=20261211-122115`, { headers: { ...authed, origin: lauBase } } as unknown as string[]))).toEqual({ said: ["unknown terminal kind", exit], code: 1008, reason: "unknown terminal kind" });
    // Only a signed-in page is told: any other socket stays refused.
    expect((await refused(new WebSocket(`ws://127.0.0.1:${lauPort}/ws/launch?spec=null`, { headers: { origin: lauBase } } as unknown as string[]))).said).toEqual([]);
    // An over-cap spec is refused before parsing (413), like an oversized JSON body. A plain request gets the status.
    const huge = await fetch(`${lauBase}/ws/launch?spec=${"a".repeat(512 * 1024 + 1)}`, { headers: { ...authed, origin: lauBase } });
    expect(huge.status).toBe(413);
    expect(((await huge.json()) as { error: { message: string } }).error.message).toBe("launch spec too large");
    const ws = wsOf({ dir: import.meta.dir, profile: "shell" });
    await new Promise<void>((resolve, reject) => { ws.onopen = () => resolve(); ws.onerror = () => reject(new Error("launch socket failed")); });
    // Wait for the launch frame, not merely 2 s: resolving on a timeout passed
    // even when the server never ran the spec, as long as the log check below
    // happened to race ahead of a slow spawn.
    await new Promise<void>((resolve, reject) => {
      ws.onmessage = (e) => { if (e.data !== JSON.stringify({ t: "started" })) resolve(); };
      ws.onerror = () => reject(new Error("launch socket errored before its frame"));
    });
    ws.close();
    const lines = readFileSync(log, "utf8").split("\n").filter((l) => l.trim().startsWith("run --detach") || l.trim().startsWith("up --detach"));
    expect(lines).toEqual(["run --detach shell"]);
  } finally {
    await lauServer2.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);

test("a long path of hyphens is refused at once, before sign-in", async () => {
  // Any site the user has open can request this. Scanned once per hyphen, it held the server for seconds.
  const started = performance.now();
  expect((await fetch(`${base}/${"a-".repeat(100_000)}`)).status).toBe(401);
  expect(performance.now() - started).toBeLessThan(2000);
}, 60_000);

test("a terminal launch carries the longest message the form accepts, whatever its script", async () => {
  const dir = join(import.meta.dir, "..", ".scratch", "launch-long");
  mkdirSync(dir, { recursive: true });
  const got = join(dir, "message");
  const wrapper = join(dir, "fake-sortie");
  writeFileSync(wrapper, `#!/bin/sh\nfor a in "$@"; do case "$a" in --message=*) printf %s "$a" > '${got}';; esac; done\n`, { mode: 0o755 });
  const probeLong = startServer({ ...cfg, sortie: wrapper }, parseSchema(schemaDoc.data), token, new Registry());
  const longPort = defined(probeLong.port);
  await probeLong.stop(true);
  const srv = startServer({ ...cfg, sortie: wrapper, port: longPort }, parseSchema(schemaDoc.data), token, new Registry());
  try {
    // sortie's 4000 bytes, each three of them nine in the URL.
    const message = "\u5b57".repeat(1333);
    const query = new URLSearchParams({ spec: JSON.stringify({ dir, backend: "grok", profile: "gauntlet", message }) });
    const ws = new WebSocket(`ws://127.0.0.1:${longPort}/ws/launch?${query}`, { headers: { ...authed, origin: `http://127.0.0.1:${longPort}` } } as unknown as string[]);
    const ended = await new Promise<string>((resolve) => {
      ws.onmessage = (e) => { if (typeof e.data === "string" && e.data.includes("exit")) resolve(e.data); };
      ws.onclose = (e) => resolve(`closed ${e.code}`);
    });
    expect(ended).toBe(JSON.stringify({ t: "exit", code: 0 }));
    expect(readFileSync(got, "utf8")).toBe(`--message=${message}`);
  } finally {
    srv.stopAll();
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);

test("on port 80 the names a browser sends without the port are the server's own", () => {
  expect([...loopbackHosts(80)]).toEqual(["127.0.0.1:80", "localhost:80", "[::1]:80", "127.0.0.1", "localhost", "[::1]"]);
  expect([...loopbackHosts(7777)]).toEqual(["127.0.0.1:7777", "localhost:7777", "[::1]:7777"]);
});

test("a visit to the start page that is refused is answered in words, with the status scripts get", async () => {
  let clock = 1_800_000_000_000;
  const srv = startServer({ ...cfg, port: 0, now: () => clock }, parseSchema(schemaDoc.data), token, new Registry());
  const at = `http://127.0.0.1:${srv.port}/`;
  const visit = async (headers: Record<string, string>) => {
    const r = await fetch(at, { headers: { "sec-fetch-mode": "navigate", ...headers } });
    return { status: r.status, type: r.headers.get("content-type"), csp: r.headers.get("content-security-policy")?.includes("frame-ancestors 'none'"), text: await r.text() };
  };
  try {
    const signedOut = await visit({});
    expect(signedOut).toMatchObject({ status: 401, type: "text/html; charset=utf-8", csp: true });
    expect(signedOut.text).toContain("To sign in, open the link that sortie-manager printed at startup.");
    expect(signedOut.text).not.toContain("<script");
    expect(signedOut.text).toContain("<code>sortie manager</code>");
    const linked = await visit({ ...authed, "sec-fetch-site": "cross-site" });
    expect(linked.status).toBe(403);
    expect(linked.text).toContain('<a href="/">Open sortie manager</a>');
    expect((await visit(authed)).status).toBe(200);
    // Scripts keep the JSON.
    expect((await (await fetch(at)).json() as { error: { kind: string } }).error.kind).toBe("auth");
    clock += 7 * 86_400_000;
    const over = (await visit(authed)).text;
    expect(over).toContain("<h1>This session is over</h1>");
    expect(over).toContain("Restart sortie-manager and open the new link it prints.");
    expect(over).toContain("<code>sortie manager</code>");
    const api = await fetch(`${at}api/meta`, { headers: authed });
    expect(api.status).toBe(401);
    expect((await api.json() as { error: { message: string } }).error.message).toBe("sign-ins end after 7 days: restart sortie-manager and open the new link it prints");
  } finally { srv.stopAll(); }
});

test("page assets negotiate encoding, carry a strong ETag with Vary, and revalidate to 304", async () => {
  const doc = await fetch(`${base}/`, { headers: { ...authed, "accept-encoding": "gzip" } });
  expect(doc.status).toBe(200);
  expect(doc.headers.get("content-encoding")).toBe("gzip");
  expect(doc.headers.get("vary")).toContain("Accept-Encoding");
  expect(doc.headers.get("etag")).toStartWith('"');
  const html = await doc.text();
  const entry = /chunk-[A-Za-z0-9_-]+\.js/.exec(html)?.[0];
  if (entry === undefined) throw new Error("document references no entry chunk");
  // Critical-path hints must name fetchable URLs: the entry chunk modulepreloaded beside
  // its script, every font preload a canonical /fonts/ file (the CSS requests those, so
  // the browser reuses the preload instead of waterfalling behind the CSS), and no
  // chunk-*.woff2 (a renamed font chunk matches no route and 404s). Meta preloads in
  // parallel so boot's first await does not wait on the entry chunk (preload, not
  // prefetch: `as="fetch"` is only valid on preload).
  expect(html).toContain(`<link rel="modulepreload" href="/${entry}" fetchpriority="high">`);
  // The render-blocking stylesheet carries the same high priority at serve time
  // (buildPage stamps it before pageHtml rewrites chunk hrefs absolute):
  // default priority let it queue behind the low meta preload on a slow link.
  expect(html).toMatch(/<link rel="stylesheet"[^>]*fetchpriority="high"[^>]*>/);
  expect(html).not.toMatch(/<link[^>]*rel="stylesheet"(?![^>]*fetchpriority="high")[^>]*>/);
  // The lanes chunk (grouped-machines panel) rides beside the entry at low priority:
  // drawTopology lazy-imports it on the first fleet paint, so preloading it here removes
  // that waterfall without competing with the entry/CSS critical path.
  const dec = new TextDecoder();
  const entryBytes = new Uint8Array(await (await fetch(`${base}/${entry}`, { headers: authed })).arrayBuffer());
  const lazyNames = [...new Set([...dec.decode(entryBytes).matchAll(/import\("\.\/(chunk-[A-Za-z0-9_-]+\.js)"\)/g)].map((m) => defined(m[1])))];
  let lanesChunk: string | undefined;
  for (const lazy of lazyNames) {
    const body = dec.decode(new Uint8Array(await (await fetch(`${base}/${lazy}`, { headers: authed })).arrayBuffer()));
    if (body.includes("#map-view")) {
      lanesChunk = lazy;
      break;
    }
  }
  if (!lanesChunk) throw new Error("document entry references no lanes chunk");
  expect(html).toContain(`<link rel="modulepreload" href="/${lanesChunk}" fetchpriority="low">`);
  // The insights chunk (dashboard) rides beside the entry at low priority too:
  // renderDashboard lazy-imports it on the first fleet paint, so preloading it (and
  // its static dependencies, which importing it executes) removes that waterfall
  // without competing with the entry/CSS critical path.
  let insightsChunk: string | undefined;
  for (const lazy of lazyNames) {
    const body = dec.decode(new Uint8Array(await (await fetch(`${base}/${lazy}`, { headers: authed })).arrayBuffer()));
    if (body.includes("Needs attention")) {
      insightsChunk = lazy;
      break;
    }
  }
  if (!insightsChunk) throw new Error("document entry references no insights chunk");
  expect(html).toContain(`<link rel="modulepreload" href="/${insightsChunk}" fetchpriority="low">`);
  // The hint covers the insights chunk's full static closure — from-imports and
  // side-effect imports alike, transitively — because importing it executes
  // them all on the first dashboard paint (profile-views' bulk/resources
  // chunks included); an unhinted dep waterfalls a discovery hop per level.
  const closure = new Set<string>([entry, insightsChunk]);
  const queue = [insightsChunk];
  while (queue.length) {
    const cur = defined(queue.pop());
    const body = dec.decode(new Uint8Array(await (await fetch(`${base}/${cur}`, { headers: authed })).arrayBuffer()));
    for (const dep of new Set([...body.matchAll(/(?:from|import)"\.\/(chunk-[A-Za-z0-9_-]+\.js)"/g)].map((m) => defined(m[1])))) {
      if (!closure.has(dep)) {
        closure.add(dep);
        queue.push(dep);
      }
    }
  }
  for (const dep of closure) {
    if (dep === entry || dep === insightsChunk) continue;
    expect(html).toContain(`<link rel="modulepreload" href="/${dep}" fetchpriority="low">`);
  }
  // The transitive static deps ride too: insights imports profile-views through
  // a shared dep chunk, and paintDashboard lazy-imports it for stopSampling, so
  // that dep's own chunk (the "Render farm" profile card, 5,647 B br) modulepreloads
  // low as well instead of waterfalling behind insights.
  {
    const seen = new Set<string>([insightsChunk]);
    const queue = [insightsChunk];
    let sawProfile = false;
    while (queue.length) {
      const cur = defined(queue.shift());
      const curText = dec.decode(new Uint8Array(await (await fetch(`${base}/${cur}`, { headers: authed })).arrayBuffer()));
      if (curText.includes("Render farm")) sawProfile = true;
      for (const dep of new Set([...curText.matchAll(/from"\.\/(chunk-[A-Za-z0-9_-]+\.js)"/g)].map((m) => defined(m[1])))) {
        if (dep === entry || seen.has(dep)) continue;
        seen.add(dep);
        expect(html).toContain(`<link rel="modulepreload" href="/${dep}" fetchpriority="low">`);
        queue.push(dep);
      }
    }
    expect(sawProfile).toBe(true);
  }
  // The telemetry chunk (mountTelemetry) modulepreloads low beside the entry:
  // it is lazy-imported on first pick, so without the hint it waterfalls behind
  // entry parse + pick on the detail paint.
  let telemetryChunk: string | undefined;
  for (const lazy of lazyNames) {
    const body = dec.decode(new Uint8Array(await (await fetch(`${base}/${lazy}`, { headers: authed })).arrayBuffer()));
    if (body.includes("TelemetryHistory") && body.includes("mountTelemetry")) {
      telemetryChunk = lazy;
      break;
    }
  }
  if (!telemetryChunk) throw new Error("document entry references no telemetry chunk");
  expect(html).toContain(`<link rel="modulepreload" href="/${telemetryChunk}" fetchpriority="low">`);
  // The desktops-wall chunk (web/wall.ts) modulepreloads low beside the entry too:
  // paintDashboard appends it (unawaited) on the first dashboard paint, so the hint
  // keeps the card landing with the dashboard instead of waterfalling behind the entry parse.
  let wallChunk: string | undefined;
  for (const lazy of lazyNames) {
    const body = dec.decode(new Uint8Array(await (await fetch(`${base}/${lazy}`, { headers: authed })).arrayBuffer()));
    if (body.includes("wall-screen")) {
      wallChunk = lazy;
      break;
    }
  }
  if (!wallChunk) throw new Error("document entry references no desktops-wall chunk");
  expect(html).toContain(`<link rel="modulepreload" href="/${wallChunk}" fetchpriority="low">`);
  // The distro-mark chunk (distroIcon, ~9 KB br) is deliberately not preloaded:
  // only a machine pick reads it, the OS name paints without it, and the lazy
  // import on pick names a failure beside the OS text. Preloading it spent
  // those bytes on every load for visits that never pick a machine.
  let distroChunk: string | undefined;
  for (const lazy of lazyNames) {
    const body = dec.decode(new Uint8Array(await (await fetch(`${base}/${lazy}`, { headers: authed })).arrayBuffer()));
    if (body.includes("distroIcon")) {
      distroChunk = lazy;
      break;
    }
  }
  if (!distroChunk) throw new Error("document entry references no distro-mark chunk");
  expect(html).not.toContain(`<link rel="modulepreload" href="/${distroChunk}"`);
  // GET JSON revalidates (private, no-cache + strong ETag -> 304), so the head's
  // fetch preloads are reusable by boot's first fetch instead of discarded under
  // no-store; POST replies keep no-store and never carry the revalidating ETag.
  const meta1 = await fetch(`${base}/api/meta`, { headers: authed });
  expect(meta1.headers.get("cache-control")).toBe("private, no-cache");
  const metaEtag = defined(meta1.headers.get("etag"));
  expect(metaEtag).toStartWith('"');
  await meta1.text();
  const meta2 = await fetch(`${base}/api/meta`, { headers: { ...authed, "if-none-match": metaEtag } });
  expect(meta2.status).toBe(304);
  expect(meta2.headers.get("etag")).toBe(metaEtag);
  // Vary rides the 304 too: the stored 200 it revalidates was negotiated per
  // encoding (compressJson), so a 304 without it would let a shared cache
  // serve one encoding's stored variant to a client that offered another.
  expect(meta2.headers.get("vary")).toBe("Accept-Encoding");
  const perfPost = await fetch(`${base}/api/perf`, { method: "POST", headers: { ...authed, origin: base, "content-type": "application/json" }, body: JSON.stringify({ ttfb: 1, domContentLoaded: 2, load: 3, type: "http" }) });
  expect(perfPost.status).toBe(200);
  expect(perfPost.headers.get("cache-control")).toBe("no-store");
  expect(perfPost.headers.get("etag")).toBeNull();
  await perfPost.text();
  expect(html).toContain('<link rel="preload" href="/api/meta" as="fetch" crossorigin fetchpriority="low">');
  // The first fleet poll preloads beside meta, so the list need not wait for the entry
  // chunk to parse before its request starts; boot reuses it as a bodyless GET.
  expect(html).toContain('<link rel="preload" href="/api/sessions" as="fetch" crossorigin fetchpriority="high">');
  expect(html).not.toMatch(/chunk-[A-Za-z0-9_-]+\.woff2/);
  const preloadFonts = [...html.matchAll(/<link rel="preload" href="([^"]+\.woff2)" as="font"/g)].map((m) => defined(m[1]));
  // Only the above-fold 400 face preloads: the 700 and mono faces are headings/
  // numbers the CSS requests at paint (font-display:swap), so preloading them
  // (32.3 KB) only competed with entry/CSS/fleet poll on a slow link for no gain.
  expect(preloadFonts.length).toBe(1);
  expect(html).toContain('<link rel="preload" href="/fonts/b612-latin-400-normal.woff2" as="font" type="font/woff2" crossorigin fetchpriority="high">');
  expect(html).not.toContain('<link rel="preload" href="/fonts/b612-latin-700-normal.woff2"');
  expect(html).not.toContain('<link rel="preload" href="/fonts/b612-mono-latin-400-normal.woff2"');
  for (const f of preloadFonts) {
    expect(f).toMatch(/^\/fonts\/b612-(?:mono-)?latin-(?:400|700)-normal\.woff2$/);
    const fr = await fetch(`${base}${f}`, { headers: authed });
    expect(fr.status).toBe(200);
    // An upgrade can change a font under its name: the browser asks again after a day, while the page paints with what it has.
    expect(fr.headers.get("cache-control")).toBe("public, max-age=86400, stale-while-revalidate=31536000");
    // Byte-exact against the vendored face, not merely non-empty: a route serving an
    // empty or wrong-face body under a preloaded name passes >0 only if non-empty, and
    // the byte-exact href/src sweep below covers only refs it can see in this document.
    const served = new Uint8Array(await fr.arrayBuffer());
    const face = defined(f.split("/").pop());
    const canonical = readFileSync(join(import.meta.dir, "..", "node_modules", "@fontsource", face.includes("mono") ? "b612-mono" : "b612", "files", face));
    expect(served, f).toEqual(new Uint8Array(canonical));
  }
  const chunk = await fetch(`${base}/${entry}`, { headers: { ...authed, "accept-encoding": "gzip" } });
  expect(chunk.status).toBe(200);
  expect(chunk.headers.get("cache-control")).toContain("immutable");
  const etag = defined(chunk.headers.get("etag"));
  const again = await fetch(`${base}/${entry}`, { headers: { ...authed, "accept-encoding": "gzip", "if-none-match": etag } });
  expect(again.status).toBe(304);
  // Terminal and GPU code stay out of the entry chunk; both load on demand instead.
  const entryText = await chunk.text();
  const lazy = [...new Set([...entryText.matchAll(/chunk-[A-Za-z0-9_-]+\.js/g)].map((m) => m[0]))].filter((n) => n !== entry);
  // The entry must reach lazy code (term/gpu): >0 passed while a single stray
  // chunk reference served, with the rest of the lazy graph unreachable.
  expect(lazy.length).toBeGreaterThanOrEqual(2);
  for (const name of lazy) {
    const r = await fetch(`${base}/${name}`, { headers: authed });
    expect(r.status).toBe(200);
    await r.arrayBuffer();
  }
  expect((await fetch(`${base}/${entry}`)).status).toBe(401);
}, 60_000);


test("perf samples log at debug with the request rid, not info noise", async () => {
  const { lines: seen, restore: restoreStderr } = captureStderr();
  try {
    const good = { ttfb: 12, domContentLoaded: 90, load: 140, transfer: 30000, encoded: 29000, decoded: 80000, type: "http", saveData: false };
    const res = await fetch(`${base}/api/perf`, { method: "POST", headers: { ...authed, origin: base, "content-type": "application/json", "x-request-id": "rid-perf-1" }, body: JSON.stringify(good) });
    expect(res.status).toBe(200);
    await res.text();
  } finally { restoreStderr(); }
  const objs = seen.map((l) => { try { return JSON.parse(l.trim()) as Record<string, unknown>; } catch { return {} as Record<string, unknown>; } }).filter((o) => o.msg === "perf sample");
  expect(objs).toHaveLength(1);
  expect(objs[0]?.level).toBe("debug");
  expect(objs[0]?.rid).toBe("rid-perf-1");
});

test("perf samples are validated, log-only, and refuse unauthenticated or cross-origin posts", async () => {
  const good = { ttfb: 12, domContentLoaded: 90, load: 140, transfer: 30000, encoded: 29000, decoded: 80000, type: "http", saveData: false };
  const ok = await fetch(`${base}/api/perf`, { method: "POST", headers: { ...authed, origin: base, "content-type": "application/json" }, body: JSON.stringify(good) });
  expect(ok.status).toBe(200);
  expect(await ok.json()).toEqual({ ok: true });
  const badSample = await fetch(`${base}/api/perf`, { method: "POST", headers: { ...authed, origin: base, "content-type": "application/json" }, body: JSON.stringify({ ttfb: "soon" }) });
  expect(badSample.status).toBe(400);
  await badSample.arrayBuffer();
  // Timings that go backwards never reached the load: refused, not logged as a fast one.
  const inverted = await fetch(`${base}/api/perf`, { method: "POST", headers: { ...authed, origin: base, "content-type": "application/json" }, body: JSON.stringify({ ...good, ttfb: 500, domContentLoaded: 90, load: 140 }) });
  expect(inverted.status).toBe(400);
  await inverted.arrayBuffer();
  const invertedLoad = await fetch(`${base}/api/perf`, { method: "POST", headers: { ...authed, origin: base, "content-type": "application/json" }, body: JSON.stringify({ ...good, load: 10 }) });
  expect(invertedLoad.status).toBe(400);
  await invertedLoad.arrayBuffer();
  // All-zero passes the order check but never reached the load (the page refuses
  // responseStart 0 / loadEventEnd 0 before sending): refused, not logged as instant.
  const unreached = await fetch(`${base}/api/perf`, { method: "POST", headers: { ...authed, origin: base, "content-type": "application/json" }, body: JSON.stringify({ ...good, ttfb: 0, domContentLoaded: 0, load: 0 }) });
  expect(unreached.status).toBe(400);
  await unreached.arrayBuffer();
  // The `http/1.1` spelling `nextHopProtocol` reports over plain HTTP/1.1 counts
  // verbatim (as do `http/2`/`http/3`), not relabelled and not refused.
  for (const type of ["http/1.1", "http/2", "http/3"]) {
    const spelled = await fetch(`${base}/api/perf`, { method: "POST", headers: { ...authed, origin: base, "content-type": "application/json" }, body: JSON.stringify({ ...good, type }) });
    expect(spelled.status).toBe(200);
    await spelled.arrayBuffer();
  }
  // An unknown protocol is no sample, never relabelled "http" to pass as a verdict.
  const wrongMode = await fetch(`${base}/api/perf`, { method: "POST", headers: { ...authed, origin: base, "content-type": "application/json" }, body: JSON.stringify({ ...good, type: "websocket" }) });
  expect(wrongMode.status).toBe(400);
  await wrongMode.arrayBuffer();
  // Extra fields are dropped by validation, never echoed or retained.
  const extra = await fetch(`${base}/api/perf`, { method: "POST", headers: { ...authed, origin: base, "content-type": "application/json" }, body: JSON.stringify({ ...good, ua: "must-not-leak" }) });
  expect(extra.status).toBe(200);
  expect((await extra.json()) as unknown).toEqual({ ok: true });
});

test("a JSON null body is a refused request, not an internal error, on every body-reading route", async () => {
  const post = (path: string, headers: Record<string, string> = { ...authed, origin: base, "content-type": "application/json" }) =>
    fetch(`${base}${path}`, { method: "POST", headers, body: "null", redirect: "manual" });
  // Each route already answers its missing-field shape with 400 (release runs rm on the
  // fake sortie, which fails 502); a null body names no fields, so it must land there
  // too instead of throwing past the guard.
  for (const [path, want] of [
    ["/api/perf", 400],
    ["/api/sessions/20261211-122115/release", 502],
    ["/api/sessions/20261211-122115/components", 400],
    ["/api/sessions/20261211-122115/kill", 400],
  ] as const) {
    const res = await post(path);
    expect(res.status, path).toBe(want);
    await res.arrayBuffer();
  }
  const profile = await fetch(`${base}/api/profiles/demo`, { method: "PUT", headers: { ...authed, origin: base, "content-type": "application/json" }, body: "null" });
  // ProfileError path: a missing script is a 400, never a 500.
  expect(profile.status).toBe(400);
  await profile.arrayBuffer();
  const login = await post("/login", { "content-type": "application/json", origin: base });
  expect(login.status).toBe(401);
  await login.arrayBuffer();
});

test("every href and src in the built page serves its file, fonts byte-exact", async () => {
  const html = await (await fetch(`${base}/`, { headers: authed })).text();
  const refs = [...html.matchAll(/(?:href|src)="([^"]+)"/g)].map((m) => defined(m[1])).filter((u) => !u.startsWith("data:") && !u.startsWith("#"));
  // Entry script + CSS + 3 preloaded fonts minimum: a page whose stylesheet
  // link dropped out still passed >0 (the font loop below never fetched it).
  expect(refs.length).toBeGreaterThanOrEqual(5);
  expect(refs.some((u) => u.endsWith(".css"))).toBe(true);
  expect(refs).toContain("/fonts/b612-latin-400-normal.woff2");
  for (const u of refs) {
    const r = await fetch(`${base}${u}`, { headers: authed });
    expect(r.status, u).toBe(200);
    const bytes = new Uint8Array(await r.arrayBuffer());
    if (u.endsWith(".woff2")) {
      const name = defined(u.split("/").pop());
      const canonical = readFileSync(join(import.meta.dir, "..", "node_modules", "@fontsource", name.includes("mono") ? "b612-mono" : "b612", "files", name));
      expect(bytes, u).toEqual(canonical);
    }
  }
});

test("hashed font names serve the canonical file and share its identity", async () => {
  // Any hash suffix is accepted for the bundled url(); distinct names must not
  // retain distinct copies (fontBytes is keyed by canonical file, not pathname).
  const a = await fetch(`${base}/fonts/b612-latin-400-normal-abc123.woff2`, { headers: authed });
  const b = await fetch(`${base}/fonts/b612-latin-400-normal-xyz789.woff2`, { headers: authed });
  expect(a.status).toBe(200);
  expect(b.status).toBe(200);
  expect(new Uint8Array(await b.arrayBuffer())).toEqual(new Uint8Array(await a.arrayBuffer()));
});

test("noVNC modules are compressed and revalidate by ETag under the pinned version (unhashed URLs are never immutable)", async () => {
  const r = await fetch(`${base}/novnc/core/rfb.js`, { headers: { ...authed, "accept-encoding": "gzip" } });
  expect(r.status).toBe(200);
  expect(r.headers.get("content-encoding")).toBe("gzip");
  expect(r.headers.get("cache-control")).toBe("public, max-age=0, must-revalidate");
  expect(r.headers.get("etag")).toStartWith('"');
  await r.arrayBuffer();
  const x = await fetch(`${base}/xterm.css`, { headers: authed });
  expect(x.status).toBe(200);
  expect(x.headers.get("cache-control")).toBe("public, max-age=0, must-revalidate");
  await x.arrayBuffer();
});

test("the deny side: every api and ws route refuses a missing cookie, and writes refuse a cross origin", async () => {
  // One shared token authorises everything, so the matrix is binary: no cookie gets nothing
  // on any route, a foreign Origin gets nothing on any acting route. Enumerate the surface here
  // so a new route cannot ship unprotected by default.
  const getRoutes = [
    "/api/meta",
    "/api/sessions",
    "/api/sessions/20261211-122115",
    "/api/sessions/20261211-122115/probe?profile=gauntlet",
    "/api/sessions/20261211-122115/artifacts",
    "/api/sessions/20261211-122115/timeline",
    "/api/gauntlet?ids=20261211-122115",
    "/api/doctor",
    "/api/profiles",
    "/api/logs",
    "/api/history",
    "/api/nomad?job=batch",
    "/api/provisioning",
  ];
  for (const path of getRoutes) {
    expect((await fetch(`${base}${path}`)).status, path).toBe(401);
    expect((await fetch(`${base}${path}`, { headers: { cookie: "sortie_manager=wrong" } })).status, path).toBe(401);
  }
  const writeRoutes: [string, string][] = [
    ["POST", "/api/sessions/20261211-122115/pull"],
    ["POST", "/api/sessions/20261211-122115/release"],
    ["POST", "/api/sessions/20261211-122115/components"],
    ["POST", "/api/sessions/20261211-122115/kill"],
    ["POST", "/api/prune"],
    ["POST", "/api/launch"],
    ["POST", "/api/perf"],
    ["PUT", "/api/profiles/demo"],
    ["DELETE", "/api/profiles/demo"],
    ["POST", "/api/nomad"],
    ["POST", "/api/provisioning"],
    ["DELETE", "/api/provisioning/123e4567-e89b-12d3-a456-426614174000"],
    ["DELETE", "/api/sessions/20261211-122115/paseo"],
  ];
  for (const [method, path] of writeRoutes) {
    expect((await fetch(`${base}${path}`, { method, headers: { origin: base }, body: "{}" })).status, `${method} ${path}`).toBe(401);
    expect((await fetch(`${base}${path}`, { method, headers: { ...authed, origin: "http://evil.example" }, body: "{}" })).status, `${method} ${path}`).toBe(403);
    expect((await fetch(`${base}${path}`, { method, headers: { ...authed, host: "evil.example:80", origin: base }, body: "{}" })).status, `${method} ${path}`).toBe(421);
  }
  const wsHeaders = { upgrade: "websocket", connection: "Upgrade", "sec-websocket-version": "13", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==" };
  const wsRoutes = [
    "/ws/stats?id=20261211-122115",
    "/ws/desktop?id=20261211-122115",
    "/ws/term?kind=shell&id=20261211-122115",
    "/ws/launch?spec=%7B%22dir%22%3A%22%2Ftmp%22%2C%22profile%22%3A%22shell%22%7D",
  ];
  for (const path of wsRoutes) {
    expect((await fetch(`${base}${path}`, { headers: { ...wsHeaders, origin: base } })).status, path).toBe(401);
    expect((await fetch(`${base}${path}`, { headers: { ...authed, ...wsHeaders, origin: "http://evil.example" } })).status, path).toBe(403);
  }
  // Read-only GETs under /api refuse a present foreign Origin and a cross-site fetch
  // stamp, but a non-browser client sending neither (curl, the tests above) passes
  // with the cookie alone — Origin is checked when present, required only on writes.
  for (const path of getRoutes) {
    expect((await fetch(`${base}${path}`, { headers: { ...authed, origin: "http://evil.example" } })).status, path).toBe(403);
    expect((await fetch(`${base}${path}`, { headers: { ...authed, "sec-fetch-site": "cross-site" } })).status, path).toBe(403);
    // Header values are ASCII case-insensitive: a case-variant stamp still refuses.
    expect((await fetch(`${base}${path}`, { headers: { ...authed, "sec-fetch-site": "Cross-Site" } })).status, path).toBe(403);
    // A duplicated stamp arrives comma-joined: every element is judged, so a
    // `same-site, cross-site` pair refuses like the lone spelling.
    expect((await fetch(`${base}${path}`, { headers: { ...authed, "sec-fetch-site": "same-site, cross-site" } })).status, path).toBe(403);
    const status = (await fetch(`${base}${path}`, { headers: { ...authed, origin: base } })).status;
    expect(status, path).not.toBe(401);
    expect(status, path).not.toBe(403);
  }
  // HEAD is read-only like GET: cookie required, a present foreign Origin refused, no handler acts on it.
  expect((await fetch(`${base}/api/sessions/20261211-122115/components`, { method: "HEAD", headers: { ...authed, origin: "http://evil.example" } })).status).toBe(403);
  expect((await fetch(`${base}/api/sessions/20261211-122115/components`, { method: "HEAD" })).status).toBe(401);
  expect((await fetch(`${base}/api/sessions/20261211-122115/components`, { method: "HEAD", headers: authed })).status).toBe(404);
  // Page assets answer HEAD like GET (same headers, no body bytes): a cache or probe
  // asking HEAD for the document gets its encoding/length/ETag instead of the
  // fall-through 404, and never pays the body bytes. Bun does not strip a Response
  // body for HEAD, so the asset and document paths strip it (assetResponse /
  // pageHtml) instead of sending bytes a HEAD client discards: the document,
  // its chunk, and a font.
  const headDoc = await fetch(`${base}/`, { method: "HEAD", headers: { ...authed, "accept-encoding": "gzip" } });
  expect(headDoc.status).toBe(200);
  expect(headDoc.headers.get("content-encoding")).toBe("gzip");
  expect(headDoc.headers.get("etag")).toStartWith('"');
  expect(Number(headDoc.headers.get("content-length"))).toBeGreaterThan(0);
  expect(await headDoc.text()).toBe("");
  // HEAD mirrors GET exactly (same ETag, same Content-Length), not merely a
  // plausible one: a wrong length lets a cache store a truncated document.
  const getDoc = await fetch(`${base}/`, { headers: { ...authed, "accept-encoding": "gzip" } });
  expect(headDoc.headers.get("etag")).toBe(getDoc.headers.get("etag"));
  expect(headDoc.headers.get("content-length")).toBe(getDoc.headers.get("content-length"));
  expect((await getDoc.arrayBuffer()).byteLength).toBeGreaterThan(0);
  for (const path of ["/", "/xterm.css"]) {
    const head = await fetch(`${base}${path}`, { method: "HEAD", headers: authed });
    const get = await fetch(`${base}${path}`, { headers: authed });
    expect(head.status, path).toBe(200);
    expect(await head.text(), path).toBe("");
    expect(head.headers.get("etag"), path).not.toBeNull();
    expect(head.headers.get("etag"), path).toBe(get.headers.get("etag"));
    expect(head.headers.get("content-length"), path).toBe(get.headers.get("content-length"));
    expect((await get.arrayBuffer()).byteLength).toBeGreaterThan(0);
  }
  const chunk = /chunk-[A-Za-z0-9_-]+\.js/.exec((await (await fetch(`${base}/`, { headers: authed })).text()))?.[0];
  // defined(), not toBeTruthy(): a chunk name is a non-empty string, so both
  // pass on the happy path; defined() names the missing-match bug ("page
  // built without a chunk reference") instead of a generic falsy failure.
  expect(chunk, "document references a hashed chunk").toBeDefined();
  expect(chunk).toMatch(/^chunk-[A-Za-z0-9_-]+\.js$/);
  const chunkHead = await fetch(`${base}/${chunk}`, { method: "HEAD", headers: { ...authed, "accept-encoding": "gzip" } });
  const chunkGet = await fetch(`${base}/${chunk}`, { headers: { ...authed, "accept-encoding": "gzip" } });
  expect(chunkHead.status).toBe(200);
  expect(chunkHead.headers.get("content-encoding")).toBe("gzip");
  expect(chunkHead.headers.get("content-length")).toBe(chunkGet.headers.get("content-length"));
  expect(chunkHead.headers.get("etag")).toBe(chunkGet.headers.get("etag"));
  expect((await chunkGet.arrayBuffer()).byteLength).toBeGreaterThan(0);
  expect((await chunkHead.arrayBuffer()).byteLength).toBe(0);
  const fontHead = await fetch(`${base}/fonts/b612-latin-400-normal.woff2`, { method: "HEAD", headers: authed });
  expect(fontHead.status).toBe(200);
  expect(fontHead.headers.get("content-length")).toBe(String(FONT_BYTES));
  expect((await fontHead.arrayBuffer()).byteLength).toBe(0);
  // HEAD on the document without the cookie is refused by the same session gate.
  expect((await fetch(`${base}/`, { method: "HEAD" })).status).toBe(401);
  // Deny by default: a path matching no handler is refused before it is a 404,
  // so a future handler added at the fall-through cannot ship unauthenticated.
  // Read verbs need the cookie (Origin not checked); acting verbs need both.
  const fallRoutes = ["/", "/xterm.css", "/chunk-deadbeef.js", "/fonts/b612-latin-400-normal.woff2", "/novnc/core/rfb.js", "/metrics", "/nope"];
  for (const path of fallRoutes) {
    expect((await fetch(`${base}${path}`, { method: "POST", headers: { origin: base }, body: "{}" })).status, `POST ${path}`).toBe(401);
    expect((await fetch(`${base}${path}`, { method: "POST", headers: { ...authed, origin: "http://evil.example" }, body: "{}" })).status, `POST ${path}`).toBe(403);
    expect((await fetch(`${base}${path}`, { method: "POST", headers: { ...authed, origin: base, host: "evil.example:80" }, body: "{}" })).status, `POST ${path}`).toBe(421);
    expect((await fetch(`${base}${path}`, { method: "POST", headers: { ...authed, origin: base }, body: "{}" })).status, `POST ${path}`).toBe(404);
  }
  expect((await fetch(`${base}/nope`)).status).toBe(401);
  expect((await fetch(`${base}/nope`, { headers: authed })).status).toBe(404);
  // A duplicated cookie header is read last-value-wins (see the planted-cookie test above):
  // a wrong last value never authenticates, and a correct last value does.
  expect((await fetch(`${base}/api/meta`, { headers: { cookie: `sortie_manager=${token}; sortie_manager=wrong` } })).status).toBe(401);
  expect((await fetch(`${base}/api/meta`, { headers: { cookie: `sortie_manager=wrong; sortie_manager=${token}` } })).status).toBe(200);
});

test("metrics negotiates encoding like polled JSON: Vary always, encoding only when offered", async () => {
  const plain = await fetch(`${base}/metrics`, { headers: { ...authed, "accept-encoding": "identity" } });
  expect(plain.headers.get("vary")).toBe("Accept-Encoding");
  expect(plain.headers.get("content-encoding")).toBeNull();
  const body = await plain.text();
  expect(body).toContain("sortie_manager_process_uptime_seconds");
  // The unauthenticated self-metrics reply negotiates too (same text path).
  const self = await fetch(`${base}/metrics`, { headers: { "accept-encoding": "identity" } });
  expect(self.headers.get("vary")).toBe("Accept-Encoding");
  expect(self.headers.get("content-encoding")).toBeNull();
  expect(await self.text()).toContain("sortie_manager_process_uptime_seconds");
  for (const [offer, enc] of [["gzip", "gzip"], ["zstd", "zstd"]] as const) {
    const gz = await fetch(`${base}/metrics`, { headers: { ...authed, "accept-encoding": offer } });
    expect(gz.headers.get("vary")).toBe("Accept-Encoding");
    expect(gz.headers.get("content-encoding")).toBe(enc);
    expect(Number(gz.headers.get("content-length"))).toBeGreaterThan(0);
    const raw = Buffer.from(await gz.arrayBuffer());
    // `fetch` may already have decoded the body transparently; either way the
    // decoded text is the identity page, and a still-encoded body gunzips /
    // zstd-decompresses to that same page (never a truncated or wrong body).
    const text = new TextDecoder().decode(raw);
    if (text.includes("sortie_manager_process_uptime_seconds")) {
      expect(text).toContain("sortie_manager_process_uptime_seconds");
    } else {
      const decoded = enc === "gzip" ? new TextDecoder().decode(Bun.gunzipSync(raw)) : new TextDecoder().decode(Bun.zstdDecompressSync(raw));
      expect(decoded).toContain("sortie_manager_process_uptime_seconds");
      expect(decoded.length).toBeGreaterThan(raw.byteLength);
    }
  }
});

test("document and api responses carry security headers; metrics is sniff-proof but CSP-free", async () => {
  const doc = await fetch(`${base}/`, { headers: authed });
  expect(doc.headers.get("x-content-type-options")).toBe("nosniff");
  expect(doc.headers.get("x-frame-options")).toBe("DENY");
  expect(doc.headers.get("referrer-policy")).toBe("no-referrer");
  // The page alone may use the two features its desktop tab has buttons for; every other
  // feature, and every other reply, stays denied.
  const policy = (res: Response) => (res.headers.get("permissions-policy") ?? "").split(", ").sort();
  const denied = ["accelerometer=()", "camera=()", "clipboard-read=()", "clipboard-write=()", "fullscreen=()", "geolocation=()", "gyroscope=()", "magnetometer=()", "microphone=()", "payment=()", "screen-wake-lock=()", "serial=()", "usb=()"];
  const own = denied.map((f) => f === "fullscreen=()" || f === "clipboard-read=()" ? f.replace("()", "(self)") : f);
  expect(policy(doc)).toEqual(own);
  // A revalidated page keeps its features: browsers take the 304's headers.
  const again = await fetch(`${base}/`, { headers: { ...authed, "if-none-match": doc.headers.get("etag") ?? "" } });
  expect(again.status).toBe(304);
  expect(policy(again)).toEqual(own);
  for (const [path, headers] of [["/login", {}], ["/xterm.css", authed], ["/api/meta", authed], ["/api/nope", authed], ["/", {}]] as const) {
    expect(policy(await fetch(`${base}${path}`, { headers })), path).toEqual(denied);
  }
  const csp = doc.headers.get("content-security-policy") ?? "";
  expect(csp).toContain("default-src 'none'");
  expect(csp).toContain("object-src 'none'");
  expect(csp).toContain("frame-ancestors 'none'");
  expect(csp).toContain("script-src 'self'");
  expect(csp).not.toContain("unsafe-inline");
  expect(csp).not.toContain("unsafe-eval");
  // Sockets stay loopback naming this server's own bound port (never a hardcoded 7777):
  // bare ws:/wss: would let any page code exfiltrate anywhere, and a fixed port would block
  // every socket on a custom port while naming a port this process does not own.
  expect(csp).not.toContain("connect-src 'self' ws: ");
  // The socket allowlist names the bound port (an ephemeral test port), never a wildcard.
  const boundPort = new URL(base).port;
  expect(csp).toContain(`ws://127.0.0.1:${boundPort}`);
  expect(csp).toContain(`ws://localhost:${boundPort}`);
  // CSP host syntax has no IPv6 literal: browsers drop `ws://[::1]` and log an error on every load.
  expect(csp).not.toContain("[");
  // `data:` admits the page's inline tab icon; no remote image host is ever listed.
  expect(await doc.text()).toContain('<link rel="icon" href="data:image/svg+xml,');
  expect(csp).toContain("img-src 'self' blob: data:;");
  // The allowlist names this server's bound port only, never the default 7777
  // this process does not own (nor a wildcard): a page served here has no
  // socket business with another loopback listener.
  if (boundPort !== "7777") expect(csp).not.toContain("ws://127.0.0.1:7777");
  expect(csp).not.toContain("127.0.0.1:*");
  expect(csp).not.toContain("wss:");
  const apiRes = await fetch(`${base}/api/meta`, { headers: authed });
  expect(apiRes.headers.get("x-content-type-options")).toBe("nosniff");
  expect(apiRes.headers.get("content-security-policy") ?? "").toContain("default-src 'none'");
  const metrics = await fetch(`${base}/metrics`);
  expect(metrics.headers.get("x-content-type-options")).toBe("nosniff");
  expect(metrics.headers.get("content-security-policy")).toBeNull();
});

test("idempotent launch replays carry the same security headers as the first response", async () => {
  const headers = { ...authed, origin: base, "idempotency-key": "header-regression-key" };
  const body = JSON.stringify({ spec: { dir: import.meta.dir, profile: "shell" }, count: 1 });
  for (let i = 0; i < 2; i++) {
    const r = await fetch(`${base}/api/launch`, { method: "POST", headers, body });
    expect(r.headers.get("x-content-type-options")).toBe("nosniff");
    expect(r.headers.get("x-frame-options")).toBe("DENY");
    expect(r.headers.get("content-security-policy") ?? "").toContain("default-src 'none'");
    await r.text();
  }
});

test("metrics carries x-frame-options DENY with and without a session", async () => {
  for (const h of [undefined, authed] as const) {
    const r = await fetch(`${base}/metrics`, h ? { headers: h } : undefined);
    expect(r.headers.get("x-frame-options")).toBe("DENY");
    await r.text();
  }
});

test("hashed font variants serve the same bytes for any attacker-chosen suffix", async () => {
  const a = await fetch(`${base}/fonts/b612-latin-400-normal-abc123.woff2`, { headers: authed });
  const b = await fetch(`${base}/fonts/b612-latin-400-normal-xyz999.woff2`, { headers: authed });
  expect(a.status).toBe(200);
  expect(b.status).toBe(200);
  const [ab, bb] = await Promise.all([a.arrayBuffer(), b.arrayBuffer()]);
  // Byte-identical, not same length + shared header: two different font files
  // share the woff2 magic and often a length class, so a hashed-variant route
  // resolving to the wrong face would pass a prefix check.
  expect(new Uint8Array(ab)).toEqual(new Uint8Array(bb));
  // And the shared bytes are the canonical 400 face, not an empty or other-face body
  // two wrong routes could agree on.
  const canonical = readFileSync(join(import.meta.dir, "..", "node_modules", "@fontsource", "b612", "files", "b612-latin-400-normal.woff2"));
  expect(new Uint8Array(ab)).toEqual(new Uint8Array(canonical));
});

test("a terminal socket closed mid-stream does not wedge the server: the close still kills its proc and the slot frees", async () => {
  // The delivery paths on /ws/term and /ws/desktop now guard their sends and
  // terminal writes against a peer that goes away mid-flight. The observable
  // contract: abrupt closes during active streaming leave the server healthy
  // (a fresh request still answers) and no uncaught send/write throw escapes
  // the handlers (Bun would log it as an uncaught error).
  const open = (path: string) =>
    new Promise<WebSocket>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, { headers: { ...authed, origin: base } } as unknown as string[]);
      ws.onopen = () => resolve(ws);
      ws.onerror = () => reject(new Error(`${path} failed to open`));
    });
  const { lines: seen, restore: restoreStderr } = captureStderr();
  try {
    // Desktop: connect, receive the fake VNC greeting, then vanish abruptly.
    const desk = await open("/ws/desktop?id=20261211-122115");
    desk.binaryType = "arraybuffer";
    await new Promise<void>((resolve) => { desk.onmessage = () => resolve(); });
    desk.close();
    // Terminal: type into the shell, then vanish while output may still arrive.
    const term = await open("/ws/term?kind=shell&id=20261211-122115");
    term.send(JSON.stringify({ t: "i", d: "echo hi\n" }));
    // Wait for the terminal's output (echo reply) rather than a fixed 150 ms:
    // on a loaded host the spawn may not have produced output yet, so closing
    // then exercised only the idle path, not mid-stream delivery.
    await new Promise<void>((resolve) => { term.onmessage = () => resolve(); });
    term.close();
    // Poll until both server-side close handlers have released their streaming
    // slots (streams_live back to 0) instead of a fixed 300 ms guess: a slow
    // host could still be in the handler when the uncaught check below ran,
    // letting a late sendBinary/terminal.write throw escape unseen.
    await until(async () => /^sortie_manager_streams_live 0$/m.test(await (await fetch(`${base}/metrics`, { headers: authed })).text()));
    const res = await fetch(`${base}/api/meta`, { headers: authed });
    expect(res.status).toBe(200);
    await res.text();
  } finally {
    restoreStderr();
  }
  const uncaught = seen.filter((l) => /uncaught|sendBinary|terminal\.write/i.test(l));
  expect(uncaught).toEqual([]);
});

test("a keepOnClose terminal left running by a closed tab is reaped after the orphan grace", async () => {
  const dir = join(import.meta.dir, "..", ".scratch", "orphan-term");
  mkdirSync(dir, { recursive: true });
  const pidFile = join(dir, "child.pid");
  const wrapper = join(dir, "fake-sortie-sleep");
  writeFileSync(wrapper, `#!/bin/sh\nif [ "\${1:-}" = "-o" ]; then shift 2; fi\ncase "\${1:-}" in\n  schema) exec "${fake}" schema;;\nesac\necho $$ > "${pidFile}"\nprintf 'ready\\n'\nexec sleep 60\n`, { mode: 0o755 });
  const orphanCfg = { ...cfg, sortie: wrapper, orphanMs: 300 };
  const doc = await sortieJSON(orphanCfg, ["schema"]);
  if (!doc.ok) throw new Error(doc.message);
  const orphanServer = startServer(orphanCfg, parseSchema(doc.data), token);
  const orphanPort = orphanServer.port;
  if (orphanPort === undefined) throw new Error("orphan server has no port");
  await orphanServer.stop(true);
  const srv = startServer({ ...orphanCfg, port: orphanPort }, parseSchema(doc.data), token);
  try {
    const obase = `http://127.0.0.1:${orphanPort}`;
    const ws = new WebSocket(`ws://127.0.0.1:${orphanPort}/ws/term?kind=components&id=20261211-122115&mode=update`, { headers: { ...authed, origin: obase } } as unknown as string[]);
    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => resolve();
      ws.onerror = () => reject(new Error("orphan terminal errored"));
    });
    await until(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").endsWith("\n"));
    const pid = Number(readFileSync(pidFile, "utf8").trim());
    expect(Number.isInteger(pid)).toBe(true);
    ws.close();
    await expectReaped(pid);
  } finally {
    try { srv.stop(true); } catch { /* already stopped */ }
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);

test("a page that fell behind on output still gets its keys through, so Ctrl-C can end the flood", async () => {
  const { connect } = await import("node:net");
  const dir = join(import.meta.dir, "..", ".scratch", "flooded-term");
  mkdirSync(dir, { recursive: true });
  const printed = join(dir, "printed");
  const typed = join(dir, "typed");
  const wrapper = join(dir, "fake-sortie-flood");
  // Past what the kernel holds for one connection, short of the 16 MiB Bun queues.
  writeFileSync(wrapper, `#!/bin/sh\nhead -c 12000000 /dev/zero | tr '\\0' x\n: > '${printed}'\nread -r line\necho "$line" > '${typed}'\n`, { mode: 0o755 });
  const probeFlood = startServer({ ...cfg, sortie: wrapper }, parseSchema(schemaDoc.data), token, new Registry());
  const floodPort = defined(probeFlood.port);
  await probeFlood.stop(true);
  const srv = startServer({ ...cfg, sortie: wrapper, port: floodPort }, parseSchema(schemaDoc.data), token, new Registry());
  const sock = connect(floodPort, "127.0.0.1");
  try {
    await new Promise<void>((resolve, reject) => { sock.once("connect", () => resolve()); sock.once("error", reject); });
    sock.pause(); // reads nothing from here on
    sock.write(`GET /ws/term?kind=shell&id=20261211-122115 HTTP/1.1\r\nHost: 127.0.0.1:${floodPort}\r\nOrigin: http://127.0.0.1:${floodPort}\r\nCookie: ${authed.cookie}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${btoa("sixteen-byte-key")}\r\n\r\n`);
    await until(() => existsSync(printed));
    const keys = new TextEncoder().encode(JSON.stringify({ t: "i", d: "stop\r" }));
    sock.write(new Uint8Array([0x81, 0x80 | keys.length, 0, 0, 0, 0, ...keys])); // one text frame, zero mask
    await until(() => existsSync(typed));
  } finally {
    sock.destroy();
    srv.stopAll();
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);

test("a page that closes mid-paste leaves one input warning, not one per queued frame", async () => {
  const dir = join(import.meta.dir, "..", ".scratch", "paste-close");
  mkdirSync(dir, { recursive: true });
  const wrapper = join(dir, "fake-sortie-deaf");
  writeFileSync(wrapper, "#!/bin/sh\necho ready\nexec sleep 60\n", { mode: 0o755 });
  const probePaste = startServer({ ...cfg, sortie: wrapper }, parseSchema(schemaDoc.data), token, new Registry());
  const pastePort = defined(probePaste.port);
  await probePaste.stop(true);
  const srv = startServer({ ...cfg, sortie: wrapper, port: pastePort }, parseSchema(schemaDoc.data), token, new Registry());
  const spawn = Bun.spawn;
  const { lines, restore } = captureStderr();
  const warnings = async (path: string, frame: string | Uint8Array<ArrayBuffer>, warning: string, ended: string) => {
    lines.length = 0;
    const ws = new WebSocket(`ws://127.0.0.1:${pastePort}${path}`, { headers: { ...authed, origin: `http://127.0.0.1:${pastePort}` } } as unknown as string[]);
    await new Promise<void>((resolve, reject) => { ws.onmessage = () => resolve(); ws.onerror = () => reject(new Error(`${path} failed`)); });
    for (let i = 0; i < 32; i++) ws.send(frame);
    ws.close();
    await until(() => lines.some((l) => l.includes(ended)));
    await new Promise((r) => setTimeout(r, 100));
    return lines.filter((l) => l.includes(warning)).length;
  };
  try {
    expect(await warnings("/ws/desktop?id=20261211-122115", new Uint8Array(65_536), "desktop input write failed", "desktop stream ended")).toBe(1);
    // A host without a PTY gives the terminal the same kind of pipe.
    Bun.spawn = ((argv: string[], opts: { terminal?: unknown }) => {
      if (opts.terminal) throw new Error("Failed to open PTY");
      return spawn(argv, opts as Parameters<typeof spawn>[1]);
    }) as typeof Bun.spawn;
    expect(await warnings("/ws/term?kind=shell&id=20261211-122115", JSON.stringify({ t: "i", d: "x".repeat(65_536) }), "terminal input write failed", "terminal stream ended")).toBe(1);
  } finally {
    Bun.spawn = spawn;
    restore();
    srv.stopAll();
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);

test("a terminal or desktop the server ended counts as ended, and one that died still as an error", async () => {
  const dir = join(import.meta.dir, "..", ".scratch", "ended-streams");
  mkdirSync(dir, { recursive: true });
  const wrapper = join(dir, "fake-sortie-ends");
  // The second machine's client dies of the same signal the server uses.
  writeFileSync(wrapper, "#!/bin/sh\ncase \"$*\" in *20261211-000002*) kill -9 $$ ;; esac\necho ready\nexec sleep 60\n", { mode: 0o755 });
  const registry = new Registry();
  const srv = startServer({ ...cfg, port: 0, sortie: wrapper }, parseSchema(schemaDoc.data), token, registry);
  const { lines, restore } = captureStderr();
  const open = async (path: string) => {
    const ws = new WebSocket(`ws://127.0.0.1:${srv.port}${path}`, { headers: { ...authed, origin: `http://127.0.0.1:${srv.port}` } } as unknown as string[]);
    await new Promise<void>((resolve) => { ws.onmessage = () => resolve(); ws.onclose = () => resolve(); });
    return ws;
  };
  const ends = () => lines.flatMap((l) => l.trim().split("\n")).map((l) => JSON.parse(l) as Record<string, unknown>).filter((l) => l.kind === "terminal" || l.kind === "desktop");
  try {
    for (const [i, [kind, path]] of ([["terminal", "/ws/term?kind=logs&id="], ["desktop", "/ws/desktop?id="]] as const).entries()) {
      (await open(`${path}20261211-000001`)).close();
      await until(() => ends().length === 3 * i + 1);
      await open(`${path}20261211-000002`);
      await until(() => ends().length === 3 * i + 2);
      const last = await open(`${path}20261211-000001`);
      if (kind === "desktop") srv.stopAll();
      else last.close();
      await until(() => ends().length === 3 * i + 3);
      expect(ends().slice(3 * i).map((l) => [l.kind, l.level, l.outcome, l.exitCode])).toEqual([[kind, "info", "ended", 137], [kind, "warn", "error", 137], [kind, "info", "ended", 137]]);
      const text: string[] = [];
      registry.renderInto(text);
      expect(text).toContain(`sortie_manager_streams_total{kind="${kind}",outcome="ended"} 2`);
      expect(text).toContain(`sortie_manager_streams_total{kind="${kind}",outcome="error"} 1`);
    }
  } finally {
    restore();
    srv.stopAll();
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);

test("a terminal closes after its exit code once the page has sent something, but its slot and launch key are free at once", async () => {
  // Firefox drops every frame it gets together with the close while it is still opening the socket.
  const dir = join(import.meta.dir, "..", ".scratch", "exit-grace");
  mkdirSync(dir, { recursive: true });
  const wrapper = join(dir, "fake-sortie-quick");
  writeFileSync(wrapper, "#!/bin/sh\nprintf said\ncase $* in *attach*) read -r x ;; esac\nexit 3\n", { mode: 0o755 });
  const clock = fakeTimers();
  const registry = new Registry();
  const srv = startServer({ ...cfg, port: 0, sortie: wrapper, timers: clock, now: clock.now }, parseSchema(schemaDoc.data), token, registry);
  const open = (path: string) => {
    const ws = new WebSocket(`ws://127.0.0.1:${srv.port}${path}`, { headers: { ...authed, origin: `http://127.0.0.1:${srv.port}` } } as unknown as string[]);
    ws.binaryType = "arraybuffer";
    const got: string[] = [];
    ws.onmessage = (e) => got.push(typeof e.data === "string" ? e.data : new TextDecoder().decode(e.data as ArrayBuffer));
    ws.onclose = (e) => got.push(`closed ${e.code} ${e.reason}`);
    return { ws, got };
  };
  const exit = (code: number) => JSON.stringify({ t: "exit", code });
  const launch = `/ws/launch?${new URLSearchParams({ spec: JSON.stringify({ dir, profile: "shell" }), idem: "exit-grace" })}`;
  const { lines, restore } = captureStderr();
  try {
    const first = open(launch);
    await until(() => first.got.includes(exit(3)));
    const live: string[] = [];
    registry.renderInto(live);
    expect(live).toContain("sortie_manager_streams_live 0");
    const again = open(launch);
    await until(() => again.got.includes(exit(3)));
    again.ws.close();
    await until(() => again.got.length === 4);
    const refused = open("/ws/term?kind=rm&id=20261211-122115");
    await until(() => refused.got.includes(exit(2)));
    clock.advance(1_999);
    await Bun.sleep(50);
    expect([first.ws.readyState, refused.ws.readyState]).toEqual([WebSocket.OPEN, WebSocket.OPEN]);
    first.ws.send(JSON.stringify({ t: "r", c: 80, r: 24 }));
    await until(() => first.got.length === 4);
    // Input before the exit counts too: that socket closes with no time passing.
    const typed = open("/ws/term?kind=attach&id=20261211-122115");
    await until(() => typed.got.includes("said"));
    typed.ws.send(JSON.stringify({ t: "i", d: "x\n" }));
    await until(() => typed.got.includes("closed 1000 process exited"));
    expect(typed.got).toContain(exit(3));
    expect(refused.ws.readyState).toBe(WebSocket.OPEN);
    clock.advance(1);
    await until(() => refused.got.length === 3);
    // A launch says that it runs, which a refused one never does: the form of the page stays open until then.
    expect(first.got).toEqual([JSON.stringify({ t: "started" }), "said", exit(3), "closed 1000 process exited"]);
    expect(refused.got).toEqual(["unknown terminal kind", exit(2), "closed 1008 unknown terminal kind"]);
    // Shutdown does not wait for the close.
    const last = open(launch);
    await until(() => last.got.includes(exit(3)));
    srv.stopAll();
    await until(() => last.got.length === 4);
  } finally {
    restore();
    srv.stopAll();
    rmSync(dir, { recursive: true, force: true });
  }
  expect(lines.filter((l) => /"level":"(warn|error)"/.test(l)).map((l) => (JSON.parse(l) as Record<string, unknown>).msg)).toEqual(["terminal exited nonzero", "terminal exited nonzero", "request", "terminal exited nonzero", "terminal exited nonzero"]); // the refused one
}, 15_000);

test("an update killed by a signal is not killed again ten minutes after its tab closed", async () => {
  const dir = join(import.meta.dir, "..", ".scratch", "signal-death");
  mkdirSync(dir, { recursive: true });
  const wrapper = join(dir, "fake-sortie-killed");
  writeFileSync(wrapper, "#!/bin/sh\nkill -9 $$\n", { mode: 0o755 });
  const clock = fakeTimers();
  const srv = startServer({ ...cfg, port: 0, sortie: wrapper, timers: clock, now: clock.now }, parseSchema(schemaDoc.data), token, new Registry());
  const { kill } = process;
  const signalled: number[] = [];
  try {
    const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/ws/term?kind=components&id=20261211-122115&mode=update`, { headers: { ...authed, origin: `http://127.0.0.1:${srv.port}` } } as unknown as string[]);
    const closed = new Promise((resolve) => { ws.onclose = resolve; });
    await new Promise((resolve) => { ws.onmessage = resolve; }); // its exit code
    clock.advance(2_000);
    await closed;
    await new Promise((r) => setTimeout(r, 100));
    // By then the system may have given the pid to another process.
    process.kill = (pid) => { signalled.push(pid); return true; };
    clock.advance(10 * 60_000);
  } finally {
    process.kill = kill;
    srv.stopAll();
    rmSync(dir, { recursive: true, force: true });
  }
  expect(signalled).toEqual([]);
});

test("a launch may take as long as sortie allows it, and its key refuses a retry after it", async () => {
  // sortie ends a launch after an hour and needs up to two minutes to remove the machine. Killed sooner, it leaves it behind.
  const dir = join(import.meta.dir, "..", ".scratch", "launch-bound");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const pids = join(dir, "pids");
  const wrapper = join(dir, "fake-sortie-slow");
  // Each launch runs in its own directory and ends well once that holds `done`.
  writeFileSync(wrapper, `#!/bin/sh\necho $$ >> "${pids}"\nwhile [ ! -e done ]; do sleep 0.05; done\n`, { mode: 0o755 });
  const clock = fakeTimers();
  const slowCfg = { ...cfg, sortie: wrapper, timers: clock, now: clock.now };
  const probeSlow = startServer(slowCfg, parseSchema(schemaDoc.data), token);
  const slowPort = defined(probeSlow.port);
  await probeSlow.stop(true);
  const srv = startServer({ ...slowCfg, port: slowPort }, parseSchema(schemaDoc.data), token);
  const at = `http://127.0.0.1:${slowPort}`;
  const spec = (name: string) => {
    mkdirSync(join(dir, name), { recursive: true });
    return { backend: "ssh", host: "box", profile: "shell", dir: join(dir, name) };
  };
  const launch = (name: string, idem: string) => new Promise<WebSocket | null>((resolve) => {
    const ws = new WebSocket(`${at.replace("http", "ws")}/ws/launch?idem=${idem}&spec=${encodeURIComponent(JSON.stringify(spec(name)))}`, { headers: { ...authed, origin: at } } as unknown as string[]);
    ws.onopen = () => resolve(ws);
    ws.onerror = () => resolve(null);
  });
  const started = () => (existsSync(pids) ? readFileSync(pids, "utf8").split("\n").filter(Boolean).map(Number) : []);
  const alive = () => started().filter((pid) => { try { process.kill(pid, 0); return true; } catch { return false; } });
  const { lines, restore } = captureStderr();
  try {
    const armed = clock.timers.length;
    const tab = defined(await launch("in-a-tab", "key-of-the-slow-launch") ?? undefined);
    await until(() => started().length === 1);
    const queued = await fetch(`${at}/api/provisioning`, { method: "POST", headers: { ...authed, origin: at }, body: JSON.stringify({ count: 1, spec: spec("queued") }) });
    expect(queued.status).toBe(202);
    await until(() => started().length === 2);
    tab.close();
    await until(() => clock.timers.length > armed + 3);
    for (let minute = 0; minute < 12; minute += 2) clock.advance(2 * 60_000);
    const other = defined(await launch("another", "key-of-another-launch") ?? undefined); // drops the keys that have expired
    await until(() => started().length === 3);
    other.close();
    for (let minute = 12; minute < 62; minute += 2) clock.advance(2 * 60_000);
    await Bun.sleep(100);
    expect(alive()).toHaveLength(3);
    writeFileSync(join(dir, "in-a-tab", "done"), "");
    await until(() => lines.some((l) => l.includes('"terminal stream ended"') && l.includes('"exitCode":0')));
    const retry = defined(await launch("in-a-tab", "key-of-the-slow-launch") ?? undefined);
    let code = 0;
    retry.onclose = (e) => { code = e.code; };
    await until(() => code !== 0 || started().length > 3);
    expect({ code, started: started().length }, "the retry starts no second machine").toEqual({ code: 1008, started: 3 });
    for (let minute = 62; minute < 80; minute += 2) clock.advance(2 * 60_000);
    await until(() => alive().length === 0); // a sortie that hangs still ends
  } finally {
    restore();
    srv.stopAll();
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);

test("a component update keeps running past a closed tab, and keeps its claim, until the ten-minute bound", async () => {
  const dir = join(import.meta.dir, "..", ".scratch", "orphan-bound");
  mkdirSync(dir, { recursive: true });
  const pidFile = join(dir, "child.pid");
  const wrapper = join(dir, "fake-sortie-sleep");
  writeFileSync(wrapper, `#!/bin/sh\necho $$ > "${pidFile}"\nexec sleep 60\n`, { mode: 0o755 });
  const clock = fakeTimers();
  const boundCfg = { ...cfg, sortie: wrapper, timers: clock, now: clock.now };
  const probeBound = startServer(boundCfg, parseSchema(schemaDoc.data), token);
  const boundPort = defined(probeBound.port);
  await probeBound.stop(true);
  const srv = startServer({ ...boundCfg, port: boundPort }, parseSchema(schemaDoc.data), token);
  const update = () => new Promise<WebSocket | null>((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${boundPort}/ws/term?kind=components&id=20261211-122115&mode=update`, { headers: { ...authed, origin: `http://127.0.0.1:${boundPort}` } } as unknown as string[]);
    ws.onopen = () => resolve(ws);
    ws.onerror = () => resolve(null);
  });
  try {
    const ws = await update();
    expect(ws).not.toBeNull();
    await until(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").endsWith("\n"));
    const pid = Number(readFileSync(pidFile, "utf8").trim());
    // Two-minute steps, so the claim's heartbeat fires on its own schedule. Closing two
    // minutes after a beat puts the bound past the claim's own ten-minute life.
    for (let i = 0; i < 3; i++) clock.advance(2 * 60_000);
    const armed = clock.timers.length;
    defined(ws ?? undefined).close();
    await until(() => clock.timers.length > armed);
    for (let i = 0; i < 4; i++) clock.advance(2 * 60_000);
    await new Promise((r) => setTimeout(r, 100));
    expect(() => process.kill(pid, 0), "alive eight minutes after the tab closed").not.toThrow();
    clock.advance(2 * 60_000 - 1);
    const second = defined(await update());
    second.close();
    const code = await new Promise<number>((resolve) => { second.onclose = (e) => resolve(e.code); });
    expect(code, "its claim still refuses a second update").toBe(1008);
    const { lines, restore } = captureStderr();
    try {
      clock.advance(1);
      await expectReaped(pid);
      await until(() => lines.some((l) => l.includes('"terminal stream ended"')));
    } finally {
      restore();
    }
    expect(lines.filter((l) => l.includes('"level":"warn"')).map((l) => (JSON.parse(l) as Record<string, unknown>).msg)).toEqual(["terminal client stopped at its time limit"]);
  } finally {
    srv.stopAll();
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);

test("a failed release gives an open stats socket its stream back", async () => {
  const dir = join(import.meta.dir, "..", ".scratch", "stats-failed-release");
  mkdirSync(dir, { recursive: true });
  const pidFile = join(dir, "collector.pid");
  const gate = join(dir, "rm.hold");
  const wrapper = join(dir, "fake-sortie-collector");
  writeFileSync(wrapper, `#!/bin/sh
if [ "\${1:-}" = ssh ]; then echo $$ >> '${pidFile}'; exec sleep 60; fi
if [ "\${3:-}" = rm ]; then while [ -e '${gate}' ]; do sleep 0.02; done; fi
exec '${fake}' "$@"
`, { mode: 0o755 });
  const id = "20261211-122115";
  const relCfg = { ...cfg, sortie: wrapper };
  const probeRel = startServer(relCfg, parseSchema(schemaDoc.data), token, new Registry());
  const relPort = defined(probeRel.port);
  await probeRel.stop(true);
  const srv = startServer({ ...relCfg, port: relPort }, parseSchema(schemaDoc.data), token, new Registry());
  const obase = `http://127.0.0.1:${relPort}`;
  const pids = () => existsSync(pidFile) ? readFileSync(pidFile, "utf8").split("\n").filter(Boolean).map(Number) : []; // an empty file is no pid, never 0
  const spawned = async (n: number) => {
    await until(() => pids().length >= n);
    expect(pids().length, "telemetry streams spawned").toBe(n);
    return defined(pids()[n - 1]);
  };
  const openStats = () => new Promise<{ ws: WebSocket; closed: Promise<void> }>((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${relPort}/ws/stats?id=${id}`, { headers: { ...authed, origin: obase } } as unknown as string[]);
    const closed = new Promise<void>((r) => { ws.onclose = () => r(); });
    ws.onopen = () => resolve({ ws, closed });
    ws.onerror = () => reject(new Error("stats socket errored"));
  });
  const release = async () => {
    const res = await fetch(`${obase}/api/sessions/${id}/release`, { method: "POST", headers: { ...authed, origin: obase }, body: "{}" });
    await res.text();
    return res.status;
  };
  try {
    const first = await openStats();
    const before = await spawned(1);
    expect(await release()).toBe(502);
    await expectReaped(before);
    const revived = await spawned(2);
    // A second socket joins that stream instead of starting its own beside it.
    const second = await openStats();
    writeFileSync(gate, "held\n");
    const held = release();
    await expectReaped(revived);
    // Opened while `rm` runs: this one starts a new stream, so the two older sockets are
    // closed when the release fails, and the page offers to reopen them.
    const third = await openStats();
    const successor = await spawned(3);
    rmSync(gate);
    expect(await held).toBe(502);
    await Promise.all([first.closed, second.closed]);
    expect(() => process.kill(successor, 0)).not.toThrow();
    expect(third.ws.readyState).toBe(WebSocket.OPEN);
    third.ws.close();
    await expectReaped(successor);
  } finally {
    srv.stopAll();
    for (const pid of pids()) { try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ } }
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);

test("a stats socket closed after a failed release leaves the history watcher's stream running", async () => {
  // A stats socket and the history watcher share one collector; a release stops
  // its proc C0, its rm fails, and the collector restarts as C1; the socket then
  // closes. The contract: C1 keeps streaming for the history watcher (live gauge
  // stays 1, C1's proc alive). The test above covers a socket pinned to a
  // collector that another one replaced.
  const dir = join(import.meta.dir, "..", ".scratch", "stats-close-release");
  mkdirSync(dir, { recursive: true });
  const pidFile = join(dir, "collector.pid");
  const wrapper = join(dir, "fake-sortie-collector");
  writeFileSync(wrapper, `#!/bin/sh
if [ "\${1:-}" = ssh ]; then echo $$ >> '${pidFile}'; exec sleep 60; fi
exec '${fake}' "$@"
`, { mode: 0o755 });
  const id = "20261211-122115";
  const statsCfg = {
    ...cfg,
    sortie: wrapper,
    history: { file: join(dir, "history.sqlite"), watch: [id], routes: new Set<"history">(["history"]) },
  };
  const statsServer = startServer(statsCfg, parseSchema(schemaDoc.data), token, new Registry());
  const statsPort = statsServer.port;
  const obase = `http://127.0.0.1:${statsPort}`;
  const pids = () => existsSync(pidFile) ? readFileSync(pidFile, "utf8").trim().split("\n").filter(Boolean).map(Number) : [];
  const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const liveNow = async () => {
    const body = await (await fetch(`${obase}/metrics`)).text();
    return Number(body.match(/^sortie_manager_streams_live ([0-9]+)$/m)?.[1] ?? -1);
  };
  const openStats = () => new Promise<WebSocket>((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${statsPort}/ws/stats?id=${id}`, { headers: { ...authed, origin: obase } } as unknown as string[]);
    ws.onopen = () => resolve(ws);
    ws.onerror = () => reject(new Error("stats socket errored"));
  });
  let first: WebSocket | undefined;
  let second: WebSocket | undefined;
  try {
    await until(() => pids().length >= 1);
    expect(await liveNow(), "one live stream after history start").toBe(1);
    first = await openStats();
    const rel = await fetch(`${obase}/api/sessions/${id}/release`, { method: "POST", headers: { ...authed, origin: obase }, body: "{}" });
    expect(rel.status, "fake rm fails, so the stream comes back").toBe(502);
    await rel.text();
    await until(() => {
      const procPids = pids();
      const last = procPids[procPids.length - 1];
      return procPids.length >= 2 && last !== undefined && alive(last);
    });
    const procPids = pids();
    const pid0 = procPids[0] as number;
    const pid1 = procPids[procPids.length - 1] as number;
    await expectReaped(pid0);
    expect(alive(pid1), "successor proc running").toBe(true);
    expect(await liveNow(), "exactly one live stream (the successor)").toBe(1);
    first.close();
    first = undefined;
    await new Promise((r) => setTimeout(r, 300));
    expect(alive(pid1), "closing the replaced socket leaves the successor proc alone").toBe(true);
    expect(await liveNow(), "successor slot still held after replaced socket close").toBe(1);
    second = await openStats();
    second.close();
    second = undefined;
    // The history watcher is also subscribed to C1, so closing our socket
    // detaches it without stopping C1; stopAll (finally) reaps C1.
    await new Promise((r) => setTimeout(r, 300));
    expect(alive(pid1), "successor still running under the history watcher").toBe(true);
    expect(await liveNow(), "successor slot still held by history watcher").toBe(1);
  } finally {
    first?.close();
    second?.close();
    for (const pid of pids()) { try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ } }
    try { statsServer.stop(true); statsServer.stopAll(); } catch { /* already stopped */ }
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000); // a new history file is slow where many programs write to the disk

test("Nomad limits submissions and log reads to the authenticated catalog", async () => {
  const id = crypto.randomUUID();
  const job = { ID: "batch", Meta: { private: "hidden" } };
  const calls: string[] = [];
  let submitted: unknown;
  const agent = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      calls.push(`${req.method} ${path}`);
      if (req.method === "POST") submitted = await req.json();
      if (path.endsWith("/allocations")) return Response.json([{ ID: id, ClientStatus: "running", NodeID: id, TaskStates: { worker: {} } }]);
      if (path.endsWith("/evaluations")) return Response.json([]);
      if (path.includes("/fs/logs/")) return new Response("TOKEN=hidden\n");
      if (path.endsWith("/stats")) return Response.json({ ResourceUsage: { CpuStats: { Percent: 5 }, MemoryStats: { RSS: 99 } }, other: "hidden" });
      return Response.json({ EvalID: id });
    },
  });
  const options = { ...cfg, nomad: { port: defined(agent.port), jobs: [job] } };
  const probe = startServer(options, parseSchema(schemaDoc.data), token);
  const port = defined(probe.port);
  await probe.stop(true);
  const app = startServer({ ...options, port }, parseSchema(schemaDoc.data), token);
  try {
    const origin = `http://127.0.0.1:${port}`;
    const url = `${origin}/api/nomad`;
    const post = (action: string, name: string, from = origin) => fetch(url, {
      method: "POST", headers: { ...authed, origin: from, "content-type": "application/json" },
      body: JSON.stringify({ action, job: name, Job: { ID: "injected" } }),
    });
    expect((await fetch(`${url}?job=batch`)).ok).toBe(false);
    expect((await post("run", "batch", "https://example.org")).ok).toBe(false);
    expect((await post("run", "unknown")).status).toBe(400);
    expect(calls).toEqual([]);
    expect(await (await post("run", "batch")).json()).toEqual({ evaluation: id });
    expect(submitted).toEqual({ Job: job });
    // Keyed Nomad submit: a sequential retry replays the evaluation without a second
    // POST to Nomad, concurrent duplicates join the one run, and key reuse with a
    // different action conflicts without running.
    const keyed = (key: string, action: string) => fetch(url, {
      method: "POST", headers: { ...authed, origin, "content-type": "application/json", "idempotency-key": key },
      body: JSON.stringify({ action, job: "batch" }),
    });
    expect(await (await keyed("nomad-run-1", "run")).json()).toEqual({ evaluation: id });
    const afterKeyed = calls.length;
    expect(await (await keyed("nomad-run-1", "run")).json()).toEqual({ evaluation: id });
    expect(calls.length).toBe(afterKeyed);
    const [c1, c2] = await Promise.all([keyed("nomad-conc-1", "run"), keyed("nomad-conc-1", "run")]);
    expect(await c1.json()).toEqual({ evaluation: id });
    expect(await c2.json()).toEqual({ evaluation: id });
    expect(calls.filter((c) => c === "POST /v1/jobs")).toHaveLength(3);
    expect((await keyed("nomad-run-1", "stop")).status).toBe(409);
    expect(calls.filter((c) => c.startsWith("DELETE"))).toHaveLength(0);
    const response = await fetch(`${url}?job=batch`, { headers: authed });
    expect(await response.json()).toEqual({
      total: 1, allocations: [{ id, node: id, session: null, state: "running", reason: "", tasks: ["worker"], cpu: 5, rss: 99 }],
      scheduling: { reason: "", failures: [] },
    });
    const log = `${url}?job=batch&allocation=${id}&stream=stdout&task=`;
    expect((await fetch(`${log}worker`)).ok).toBe(false);
    expect((await fetch(`${log}foreign`, { headers: authed })).status).toBe(404);
    expect(await (await fetch(`${log}worker`, { headers: authed })).json()).toEqual({ text: "TOKEN=[redacted]\n", truncated: false });
    expect((await post("stop", "batch")).status).toBe(202);
    // A duplicate run/stop (double-click, lost response retried) must reach Nomad once:
    // unkeyed duplicates coalesce while in flight, a keyed retry replays the accepted
    // evaluation, and the same key with a different action conflicts. A later deliberate
    // submit runs again (coalesce frees on settle; only the key ledger replays).
    const before = calls.length;
    const keyedAction = (action: string, key?: string) => fetch(url, {
      method: "POST", headers: { ...authed, origin, "content-type": "application/json", ...(key ? { "idempotency-key": key } : {}) },
      body: JSON.stringify({ action, job: "batch" }),
    });
    const [d1, d2] = await Promise.all([keyedAction("run"), keyedAction("run")]);
    expect(d1.status).toBe(202);
    expect(d2.status).toBe(202);
    expect(await d1.text()).toBe(await d2.text());
    expect(calls.slice(before)).toEqual(["POST /v1/jobs"]);
    const k1 = await keyedAction("run", "nomad-op-1");
    expect(k1.status).toBe(202);
    const k2 = await keyedAction("run", "nomad-op-1");
    expect(k2.status).toBe(202);
    expect(await k2.clone().text()).toBe(await k1.text());
    expect(calls.filter((c) => c === "POST /v1/jobs")).toHaveLength(5);
    expect((await keyedAction("stop", "nomad-op-1")).status).toBe(409);
    expect(calls.filter((c) => c === "POST /v1/jobs")).toHaveLength(5);
    expect(calls.filter((c) => c === "DELETE /v1/job/batch")).toHaveLength(1);
    expect(calls.sort()).toEqual([
      "POST /v1/jobs", "POST /v1/jobs", "POST /v1/jobs", "POST /v1/jobs", "POST /v1/jobs", "GET /v1/job/batch/allocations", "GET /v1/job/batch/evaluations",
      `GET /v1/client/allocation/${id}/stats`, "GET /v1/job/batch/allocations",
      "GET /v1/job/batch/allocations", `GET /v1/client/fs/logs/${id}`, "DELETE /v1/job/batch",
    ].sort());
  } finally {
    await app.stop(true);
    await agent.stop(true);
  }
});

const parseLog = (lines: string[]) => lines.map((l) => { try { return JSON.parse(l.trim()) as Record<string, unknown>; } catch { return {}; } });

test("managed Nomad start failure is logged with kind/exitCode/message, page keeps the bare 502", async () => {
  const agent = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      if (path.endsWith("/allocations")) return Response.json([]);
      if (path.endsWith("/evaluations")) return Response.json([]);
      return Response.json({ EvalID: "x" });
    },
  });
  const job = { ID: "batch" };
  const options = { ...cfg, nomad: { port: defined(agent.port), managed: true, jobs: [job] } };
  const probe = startServer(options, parseSchema(schemaDoc.data), token);
  const port = defined(probe.port);
  await probe.stop(true);
  const app = startServer({ ...options, port }, parseSchema(schemaDoc.data), token);
  const { lines: seen, restore: restoreStderr } = captureStderr();
  try {
    const origin = `http://127.0.0.1:${port}`;
    const res = await fetch(`${origin}/api/nomad`, {
      method: "POST", headers: { ...authed, origin, "content-type": "application/json", "x-request-id": "rid-nomad-start" },
      body: JSON.stringify({ action: "run", job: "batch" }),
    });
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: { kind: "usage", message: "Cannot start managed Nomad. Check sortie nomad start and SORTIE_NOMAD_IP." } });
  } finally {
    restoreStderr();
    await app.stop(true);
    await agent.stop(true);
  }
  const hits = parseLog(seen).filter((o) => o.msg === "managed nomad start failed");
  expect(hits).toHaveLength(1);
  expect(hits[0]).toMatchObject({ rid: "rid-nomad-start", job: "batch", action: "run", cmd: "nomad start", kind: "internal", exitCode: 1 });
  expect(String(hits[0]?.error)).toContain("nomad server did not start");
});

test("managed Nomad start coalesces concurrent submits into one start spawn", async () => {
  // Two run submits for different jobs racing one sleeping managed server must
  // share a single `sortie nomad start`, not spawn it twice. The wrapper holds
  // the start behind a gate file while counting invocations, like the launch
  // gate in tests/idempotency.test.ts.
  const { rmSync, readFileSync, writeFileSync, chmodSync } = await import("node:fs");
  const countFile = join(import.meta.dir, "..", ".scratch", "test-nomad-start-count");
  const gateFile = join(import.meta.dir, "..", ".scratch", "test-nomad-start-gate");
  const wrapper = join(import.meta.dir, "..", ".scratch", "counting-nomad-sortie");
  const fake = join(import.meta.dir, "fixtures", "fake-sortie");
  chmodSync(fake, 0o755);
  await Bun.write(wrapper, [
    "#!/usr/bin/env bash",
    "set -euo pipefail",
    'if [[ $1 == -o && $2 == json ]]; then shift 2; fi',
    'if [[ $1 == nomad && $2 == start ]]; then',
    `  echo start >> "${countFile}"`,
    `  while [[ -e "${gateFile}" ]]; do sleep 0.05; done`,
    `  printf '%s\\n' '{"ok":true,"data":{}}'; exit 0`,
    "fi",
    `exec "${fake}" -o json "$@"`,
    "",
  ].join("\n"));
  chmodSync(wrapper, 0o755);
  const agent = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      if (path.endsWith("/allocations")) return Response.json([]);
      if (path.endsWith("/evaluations")) return Response.json([]);
      const body = (await req.clone().json().catch(() => ({}))) as { Job?: { ID?: string } };
      return Response.json({ EvalID: "9b1b2c3d-4e5f-4a6b-8c7d-1e2f3a4b5c6d", Job: body.Job?.ID ?? null });
    },
  });
  const jobs = [{ ID: "batch-a" }, { ID: "batch-b" }];
  const options = { ...cfg, sortie: wrapper, nomad: { port: defined(agent.port), managed: true, jobs } };
  const probe = startServer(options, parseSchema(schemaDoc.data), token);
  const port = defined(probe.port);
  await probe.stop(true);
  const app = startServer({ ...options, port }, parseSchema(schemaDoc.data), token);
  const starts = () => { try { return readFileSync(countFile, "utf8").split("\n").filter(Boolean).length; } catch { return 0; } };
  rmSync(countFile, { force: true });
  writeFileSync(gateFile, "held\n");
  try {
    const origin = `http://127.0.0.1:${port}`;
    const submit = (job: string) => fetch(`${origin}/api/nomad`, {
      method: "POST", headers: { ...authed, origin, "content-type": "application/json" },
      body: JSON.stringify({ action: "run", job }),
    });
    const first = submit("batch-a");
    await until(() => starts() >= 1);
    expect(starts()).toBe(1);
    const second = submit("batch-b");
    await new Promise((r) => setTimeout(r, 250));
    expect(starts()).toBe(1);
    rmSync(gateFile, { force: true });
    const [a, b] = await Promise.all([first, second]);
    expect(a.status).toBe(202);
    expect(b.status).toBe(202);
  } finally {
    rmSync(gateFile, { force: true });
    await app.stop(true);
    await agent.stop(true);
    rmSync(countFile, { force: true });
    rmSync(wrapper, { force: true });
  }
});

test("a running Paseo probe answering unparseably is logged, answer stays null version", async () => {
  const { lines: seen, restore: restoreStderr } = captureStderr();
  try {
    const res = await fetch(`${base}/api/sessions/20261211-122116/paseo`, { headers: { ...authed, "x-request-id": "rid-paseo-1" } });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ version: null, localPort: null, agents: null });
  } finally {
    restoreStderr();
  }
  const hits = parseLog(seen).filter((o) => o.msg === "paseo probe unparseable");
  expect(hits).toHaveLength(1);
  expect(hits[0]).toMatchObject({ rid: "rid-paseo-1", id: "20261211-122116", exitCode: 0, detail: "unparseable probe output" });
  expect(String(hits[0]?.stdoutTail)).toContain("not-a-paseo-build");
});

test("a compressor fault serves identity and the compression catch logs route and cause", async () => {
  // negotiateJson absorbs a per-encoding codec failure and returns identity without
  // throwing (assets.ts), so compressJson's catch covers clone/read/new-Response
  // faults: pin that the catch logs with route + errFields and still answers identity.
  const server = readFileSync("src/server.ts", "utf8");
  expect(server).toContain('logLine("warn", "response compression failed, serving identity"');
  expect(server).toContain("route, ...errFields(e)");
  const { negotiateJson } = await import("../src/assets.ts");
  const orig = globalThis.CompressionStream;
  globalThis.CompressionStream = class { constructor() { throw new Error("codec wedged"); } } as never;
  const { lines, restore } = captureStderr();
  try {
    const req = new Request("http://x/api/sessions", { headers: { "accept-encoding": "br" } });
    const body = new TextEncoder().encode(JSON.stringify({ data: "x".repeat(2048) }));
    const seeded = Date.parse("2027-01-01T00:00:00.000Z");
    const out = await negotiateJson(req, body, () => seeded);
    expect(out.encoding).toBeNull();
    expect(out.body).toBe(body);
    // The failure line stamps the server's wall clock, not the real one, so a seeded run replays byte-for-byte.
    const hits = parseLog(lines).filter((o) => o.msg === "response compression failed, falling back");
    expect(hits).toHaveLength(1);
    expect(hits[0]?.ts).toBe("2027-01-01T00:00:00.000Z");
    // Production wiring: every negotiateJson/assetResponse call in server.ts passes the wall clock.
    expect(server).toContain("negotiateJson(req, bytes, ts)");
    expect(server).toContain("negotiateJson(req, encoder.encode(text), ts)");
    expect(server).toContain("negotiateJson(req, loginBytes, ts, true)");
    expect(server).toContain('assetResponse(assetCache, req, defined(pageHtmlBytes), "text/html; charset=utf-8", "no-cache", 9, "document", ts)');
    expect(server).toContain('assetResponseBase(cache, req, bytes, contentType, cacheControl, level, key, ts)');
  } finally {
    restore();
    globalThis.CompressionStream = orig;
  }
});

test("login page compression failure logs route and cause before serving identity", () => {
  const server = readFileSync("src/server.ts", "utf8");
  expect(server).toContain('logLine("warn", "login page compression failed, serving identity"');
  expect(server).toContain('route: "/login", ...errFields(e)');
});

test("GET /api/doctor forwards validated host/provider and accepts sortie 0.28 check_failed reports", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sortie-doctor-028-"));
  const sortie = join(dir, "sortie");
  writeFileSync(sortie, `#!/usr/bin/env bun
const args = process.argv.slice(2);
console.log(JSON.stringify({ ok: false, checks: [{ name: "args", status: "fail", message: args.join(" ") }] }));
process.stderr.write(JSON.stringify({ error: { kind: "check_failed", message: "a doctor check failed" } }) + "\\n");
process.exit(1);
`, { mode: 0o700 });
  const srv = startServer(
    { port: 0, sortie, intervalS: 2, profilesDir: dir },
    { version: "0.28.1", profiles: ["gauntlet"], backends: ["grok", "ssh", "provider"] },
    "test-token",
  );
  const base = `http://127.0.0.1:${srv.port}`;
  const hdrs = { cookie: "sortie_manager=test-token" };
  try {
    const sshRes = await fetch(`${base}/api/doctor?backend=ssh&host=me@box:22&profile=gauntlet`, { headers: hdrs });
    expect(sshRes.status).toBe(200);
    expect(await sshRes.json()).toEqual({ ok: false, checks: [{ name: "args", status: "fail", message: "-o json doctor --backend=ssh --host=me@box:22 --profile=gauntlet" }] });
    const provRes = await fetch(`${base}/api/doctor?backend=provider&provider=hetzner-1`, { headers: hdrs });
    expect(provRes.status).toBe(200);
    expect(await provRes.json()).toEqual({ ok: false, checks: [{ name: "args", status: "fail", message: "-o json doctor --backend=provider --provider=hetzner-1" }] });
    expect((await fetch(`${base}/api/doctor?backend=grok&host=me@box`, { headers: hdrs })).status).toBe(400);
    expect((await fetch(`${base}/api/doctor?backend=provider&provider=Bad_Name`, { headers: hdrs })).status).toBe(400);
  } finally {
    srv.stopAll();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("remote text is redacted before it is cut, so a tail never starts just past a credential's name", async () => {
  const dir = join(import.meta.dir, "..", ".scratch", "redact-cut");
  mkdirSync(dir, { recursive: true });
  const secret = "hunter2secret";
  // A tail of exactly `n` characters that starts right after a flag's name.
  const after = (n: number) => ` ${secret} `.padEnd(n, "done ").slice(0, n - 1).concat(".");
  // Both cuts these call sites use: the last 1000 characters start past one name, the last 500 past another.
  const line = `starting ${"wait ".repeat(4000)}--token${after(1000 - 507)} --token${after(500)}`;
  expect(line.slice(-1000).startsWith(`${` ${secret}`}`) || line.slice(-1000).startsWith(secret)).toBe(true);
  expect(line.slice(-500).startsWith(` ${secret}`)).toBe(true);
  const files = { out: join(dir, "out"), err: join(dir, "err"), code: join(dir, "code"), fail: join(dir, "fail") };
  const say = (out: string, err: string, code: number) => { writeFileSync(files.out, out); writeFileSync(files.err, err); writeFileSync(files.code, String(code)); };
  const wrapper = join(dir, "fake-sortie-loud");
  writeFileSync(wrapper, `#!/bin/sh
case "\${3:-}" in schema) exec '${fake}' "$@";; esac
if [ "\${1:-}" = ssh ] || [ -e '${files.fail}' ]; then cat '${files.out}'; cat '${files.err}' >&2; exit "$(cat '${files.code}')"; fi
exec '${fake}' "$@"
`, { mode: 0o755 });
  const jsonError = (kind: string) => `${JSON.stringify({ error: { kind, message: line } })}\n`;
  const cutCfg = { ...cfg, sortie: wrapper, nomad: { port: 9, managed: true, jobs: [{ ID: "batch" }] } };
  const probeCut = startServer(cutCfg, parseSchema(schemaDoc.data), token, new Registry());
  const cutPort = defined(probeCut.port);
  await probeCut.stop(true);
  const srv = startServer({ ...cutCfg, port: cutPort }, parseSchema(schemaDoc.data), token, new Registry());
  const obase = `http://127.0.0.1:${cutPort}`;
  const { lines: seen, restore: restoreStderr } = captureStderr();
  const ask = async (path: string, body?: unknown) => (await fetch(`${obase}${path}`, { headers: { ...authed, origin: obase }, ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }) })).text();
  const shell = "20261211-122115";
  const paseo = "20261211-122116";
  const answers: string[] = [];
  try {
    say("", `${line}\n`, 1);
    answers.push(await ask(`/api/sessions/${shell}/probe?profile=gauntlet`));
    // The window the redactor reads is itself a cut: a name just outside it, with the rest redacted away.
    say("", `--token ${secret} --key ${"k".repeat(500 + REDACT_MARGIN - secret.length - 8)}\n`, 1);
    answers.push(await ask(`/api/sessions/${shell}/probe?profile=gauntlet`));
    say(`${line}\n`, `${line}\n`, 1);
    answers.push(await ask(`/api/sessions/${paseo}/paseo`));
    say(`${line}\n`, "", 0);
    await ask(`/api/sessions/${paseo}/paseo`, { localPort: 5999 });
    say(`1.2.3-bun.1-${"a".repeat(64)} 4000\n${line}\n`, "", 0);
    answers.push(await ask(`/api/sessions/${paseo}/paseo`));
    // The desktop's close reason is the head of a stderr tail kept at 2048 characters.
    say("", `starting --token ${secret} ${"done ".repeat(500)}`.slice(0, 2048 + "starting --token".length), 1);
    answers.push(await new Promise<string>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${cutPort}/ws/desktop?id=${shell}`, { headers: { ...authed, origin: obase } } as unknown as string[]);
      ws.onclose = (e) => resolve(e.reason);
    }));
    say("", `${line}\n`, 1);
    answers.push(await new Promise<string>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${cutPort}/ws/desktop?id=${shell}`, { headers: { ...authed, origin: obase } } as unknown as string[]);
      ws.onclose = (e) => resolve(e.reason);
    }));
    writeFileSync(files.fail, "");
    say("", jsonError("remote"), 1);
    await ask(`/api/sessions/${shell}/pull`, {}); // drops the cached list
    await ask("/metrics");
    await ask("/api/sessions");
    await ask("/api/nomad", { action: "run", job: "batch" });
    say(`${line}\n`, jsonError("check_failed"), 1);
    await ask("/api/doctor");
  } finally {
    restoreStderr();
    srv.stopAll();
    rmSync(dir, { recursive: true, force: true });
  }
  const logged = parseLog(seen);
  const leaks = answers.flatMap((a, i) => a.includes(secret) ? [`answer ${i}`] : []);
  for (const msg of ["ssh probe failed", "paseo probe unparseable", "paseo agents unparseable", "paseo tunnel probe unparseable", "desktop stream ended", "fleet metrics inventory failed", "managed nomad start failed", "doctor report unparseable", "sortie command failed"]) {
    // A fresh `sortie command failed` line is src/sortie.ts's own; only the cached replay is logged here.
    const rows = JSON.stringify(logged.filter((o) => o.msg === msg && (msg !== "sortie command failed" || o.cached === true)));
    expect(rows, `${msg} keeps its tail`).toContain("done done");
    if (rows.includes(secret)) leaks.push(msg);
  }
  expect(leaks).toEqual([]);
}, 60_000);

test("a failed journal or kill answers with a bounded last line, not the whole of it", async () => {
  const dir = join(import.meta.dir, "..", ".scratch", "long-line");
  mkdirSync(dir, { recursive: true });
  const errFile = join(dir, "err");
  writeFileSync(errFile, `${"wait ".repeat(20_000)}gave up\n`);
  const wrapper = join(dir, "fake-sortie-long");
  writeFileSync(wrapper, `#!/bin/sh\nif [ "\${1:-}" = ssh ]; then cat '${errFile}' >&2; exit 1; fi\nexec '${fake}' "$@"\n`, { mode: 0o755 });
  const longCfg = { ...cfg, sortie: wrapper };
  const probeLong = startServer(longCfg, parseSchema(schemaDoc.data), token, new Registry());
  const longPort = defined(probeLong.port);
  await probeLong.stop(true);
  const srv = startServer({ ...longCfg, port: longPort }, parseSchema(schemaDoc.data), token, new Registry());
  const obase = `http://127.0.0.1:${longPort}`;
  const id = "20261211-122115";
  try {
    const stats = await (await fetch(`${obase}/api/gauntlet?ids=${id}`, { headers: authed })).json() as { machines: Record<string, { error: string }> };
    const journal = defined(stats.machines[id]).error;
    expect(journal).toEndWith("gave up");
    expect(journal.length).toBeLessThanOrEqual(1000);
    const kill = await (await fetch(`${obase}/api/sessions/${id}/kill`, { method: "POST", headers: { ...authed, origin: obase }, body: JSON.stringify({ pid: 4242 }) })).text();
    expect(kill).toContain("gave up");
    expect(kill.length).toBeLessThanOrEqual(1100);
  } finally {
    srv.stopAll();
    rmSync(dir, { recursive: true, force: true });
  }
});
