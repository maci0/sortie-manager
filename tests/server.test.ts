import { afterAll, expect, test } from "bun:test";
import { chmodSync } from "node:fs";
import { join } from "node:path";
import { startServer } from "../src/server.ts";
import { parseSchema, sortieJSON } from "../src/sortie.ts";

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
const server = startServer({ ...cfg, port }, parseSchema(schemaDoc.data), token);
afterAll(() => server.stop(true));

const base = `http://127.0.0.1:${port}`;
const authed = { cookie: `sortie_manager=${token}` };

test("login sets an HttpOnly SameSite=Strict cookie only for the right token", async () => {
  expect((await fetch(`${base}/login?t=wrong`, { redirect: "manual" })).status).toBe(401);
  const ok = await fetch(`${base}/login?t=${token}`, { redirect: "manual" });
  expect(ok.status).toBe(303);
  expect(ok.headers.get("set-cookie")).toBe(`sortie_manager=${token}; HttpOnly; SameSite=Strict; Path=/`);
});

test("the API refuses a missing cookie, a foreign Host and a cross-origin write", async () => {
  expect((await fetch(`${base}/api/sessions`)).status).toBe(401);
  expect((await fetch(`${base}/api/sessions`, { headers: { ...authed, host: "evil.example:80" } })).status).toBe(421);
  const cross = await fetch(`${base}/api/sessions/20261211-122115/release`, { method: "POST", headers: { ...authed, origin: "http://evil.example" }, body: "{}" });
  expect(cross.status).toBe(403);
});

test("sessions pass sortie's JSON through; meta comes from sortie schema", async () => {
  const r = await fetch(`${base}/api/sessions`, { headers: authed });
  expect(r.status).toBe(200);
  expect(((await r.json()) as { items: { id: string }[] }).items[0]?.id).toBe("20261211-122115");
  const meta = (await (await fetch(`${base}/api/meta`, { headers: authed })).json()) as { version: string; launch: string; profiles: string[] };
  expect(meta.version).toBe("9.9.9");
  expect(meta.launch).toBe("run");
  expect(meta.profiles).toEqual(["gauntlet", "shell"]);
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

test("a terminal websocket needs a known kind and a valid id", async () => {
  const h = { ...authed, origin: base, upgrade: "websocket", connection: "Upgrade", "sec-websocket-version": "13", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==" };
  expect((await fetch(`${base}/ws/term?kind=rm&id=20261211-122115`, { headers: h })).status).toBe(400);
  expect((await fetch(`${base}/ws/term?kind=shell&id=x`, { headers: h })).status).toBe(400);
  for (const mode of ["", "HEAD", "abc123", "4be81c2;id", "4be81c2 --output=x"]) {
    expect((await fetch(`${base}/ws/term?kind=show&id=20261211-122115&mode=${encodeURIComponent(mode)}`, { headers: h })).status).toBe(400);
  }
  expect((await fetch(`${base}/ws/term?kind=show&id=20261211-122115`, { headers: h })).status).toBe(400);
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

test("/metrics relays each running gauntlet's page with machine and repo labels, without the cookie", async () => {
  expect((await fetch(`${base}/metrics`, { headers: { host: "evil.example:80" } })).status).toBe(421);
  const r = await fetch(`${base}/metrics`, { headers: { host: new URL(base).host } });
  expect(r.status).toBe(200);
  expect(r.headers.get("content-type")).toStartWith("text/plain; version=0.0.4");
  const body = await r.text();
  expect(body).toContain('sortie_manager_scrape_up{machine="20261211-122115",repo="o/r"} 1');
  expect(body).toContain('gauntlet_tokens_total{machine="20261211-122115",repo="o/r",gen_ai_agent_name="microagent",gauntlet_review="r",gauntlet_token_type="output"} 1200');
});

test("launch copies run the validated spec detached N times and report each result", async () => {
  const post = (b: unknown, headers: Record<string, string> = { ...authed, origin: base }) => fetch(`${base}/api/launch`, { method: "POST", headers, body: JSON.stringify(b) });
  const dir = import.meta.dir;
  expect((await post({ spec: { dir }, count: 2 }, { origin: base })).status).toBe(401);
  expect((await post({ spec: { dir }, count: 2 }, { ...authed, origin: "http://evil.example" })).status).toBe(403);
  for (const count of [0, 21, 1.5, "3", undefined]) {
    const r = await post({ spec: { dir }, count });
    expect(r.status).toBe(400);
    expect(((await r.json()) as { error: { message: string } }).error.message).toBe("count must be an integer from 1 to 20");
  }
  const invalid = await post({ spec: { dir, profile: "nope" }, count: 2 });
  expect(invalid.status).toBe(400);
  expect(((await invalid.json()) as { error: { message: string } }).error.message).toStartWith("profile must be one of");
  expect((await post({ spec: { dir: "relative" }, count: 2 })).status).toBe(400);

  const ok = await post({ spec: { dir, profile: "shell" }, count: 3 });
  expect(ok.status).toBe(200);
  expect(((await ok.json()) as { results: unknown[] }).results).toEqual(Array(3).fill({ ok: true, data: { id: "20261212-000000", cwd: dir, detached: true } }));
  const failed = (await (await post({ spec: { dir, profile: "shell", message: "fail" }, count: 2 })).json()) as { results: unknown[] };
  expect(failed.results).toEqual(Array(2).fill({ ok: false, kind: "internal", message: "backend refused the machine", exitCode: 1 }));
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
}, 5000);

test("noVNC modules are served to the session only, and nothing else under that path", async () => {
  const ok = await fetch(`${base}/novnc/core/rfb.js`, { headers: authed });
  expect(ok.status).toBe(200);
  expect(ok.headers.get("content-type")).toStartWith("text/javascript");
  expect(await ok.text()).toContain("export default class RFB");
  expect((await fetch(`${base}/novnc/core/rfb.js`)).status).toBe(401);
  for (const p of ["/novnc/package.json", "/novnc/core/../package.json", "/novnc/core/%2e%2e/package.json", "/novnc/docs/API.md", "/novnc/core/nope.js"]) {
    expect((await fetch(`${base}${p}`, { headers: authed })).status).toBe(404);
  }
});

test("a body over the byte limit is refused in bytes, not UTF-16 units", async () => {
  const big = JSON.stringify({ script: "#!\n" + "\u00e9".repeat(300000) }); // 300k units, 600k bytes
  const r = await fetch(`${base}/api/profiles/demo`, { method: "PUT", headers: { ...authed, origin: base }, body: big });
  expect(r.status).toBe(400);
  expect(((await r.json()) as { error: { message: string } }).error.message).toBe("request body too large");
});

test("kill takes one validated pid and reports the machine's refusal", async () => {
  const kill = (b: unknown) => fetch(`${base}/api/sessions/20261211-122115/kill`, { method: "POST", headers: { ...authed, origin: base }, body: JSON.stringify(b) });
  for (const pid of [1, 0, -5, 1.5, "4242", "1; rm -rf /", 4194305, undefined]) expect((await kill({ pid })).status).toBe(400);
  expect(await (await kill({ pid: 4242 })).json()).toEqual({ ok: true });
  const gone = await kill({ pid: 99 });
  expect(gone.status).toBe(502);
  expect(((await gone.json()) as { error: { message: string } }).error.message).toBe("bash: kill: (99) - No such process");
});
