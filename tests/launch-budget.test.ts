import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config.ts";
import { launchArgv } from "../src/launch.ts";
import { LocalLaunchBudget } from "../src/launch-budget.ts";
import { parseSchema, type Schema } from "../src/sortie.ts";
import { startServer } from "../src/server.ts";
import { captureStderr } from "./fixtures/capture-stderr.ts";
import { defined } from "../defined.ts";
import { until } from "./fixtures/until.ts";

const schema: Schema = { version: "test", workloadTTL: true, profiles: ["shell", "bench"], backends: ["ssh"] };
const spec = { dir: import.meta.dir, profile: "bench" };

test("budget settings are opt-in and bounded integers", () => {
  expect(loadConfig({}).launchLimits).toBeUndefined();
  expect(loadConfig({ SORTIE_MANAGER_MAX_MACHINES: "2", SORTIE_MANAGER_MAX_TTL_SECONDS: "120" }).launchLimits)
    .toEqual({ maxMachines: 2, maxTtlSeconds: 120 });
  expect(() => loadConfig({ SORTIE_MANAGER_MAX_MACHINES: "0" })).toThrow("SORTIE_MANAGER_MAX_MACHINES");
  expect(() => loadConfig({ SORTIE_MANAGER_MAX_TTL_SECONDS: "1h" })).toThrow("SORTIE_MANAGER_MAX_TTL_SECONDS");
});

test("TTL requires schema support and a detached runnable profile with safe cleanup", () => {
  const raw = { version: "test", commands: [
    { name: "run", args: [{ name: "--backend", enum: ["ssh"] }, { name: "--ttl" }] },
    { name: "doctor", args: [{ name: "--profile", enum: ["bench"] }] },
  ] };
  expect(parseSchema(raw).workloadTTL).toBe(true);
  expect(launchArgv(spec, schema).argv).toEqual(["run", "bench"]);
  expect(launchArgv(spec, schema, { ttlLimit: 120 }).argv).toEqual(["run", "--ttl=120s", "bench"]);
  expect(launchArgv({ ...spec, ttlSeconds: 30 }, schema, { ttlLimit: 120 }).argv).toEqual(["run", "--ttl=30s", "bench"]);
  expect(() => launchArgv({ ...spec, ttlSeconds: 121 }, schema, { ttlLimit: 120 })).toThrow("1 to 120");
  expect(() => launchArgv({ ...spec, ttlSeconds: null }, schema, { ttlLimit: 120 })).toThrow("whole number");
  expect(() => launchArgv({ ...spec, keep: true }, schema, { ttlLimit: 120 })).toThrow("keeping");
  expect(() => launchArgv({ ...spec, profile: "shell" }, schema, { ttlLimit: 120 })).toThrow("shell");
  expect(() => launchArgv(spec, { ...schema, workloadTTL: false }, { ttlLimit: 120 })).toThrow("run --ttl");
  expect(() => launchArgv(spec, schema, { ttlLimit: 120, terminal: true })).toThrow("through the queue");
});

test("launch budget failure stamps the injected wall clock, so a seeded run replays it byte-for-byte", async () => {
  const fixed = Date.parse("2026-12-11T13:40:00Z");
  const budget = new LocalLaunchBudget(() => fixed);
  const { lines: seen, restore: restoreStderr } = captureStderr();
  try {
    expect(await budget.reserve(1, 2, async () => { throw new Error("info exploded"); })).toMatchObject({ status: 503 });
  } finally { restoreStderr(); }
  const objs = seen.flatMap((l) => l.trim().split("\n")).map((l) => { try { return JSON.parse(l) as Record<string, unknown>; } catch { return {} as Record<string, unknown>; } });
  const failed = objs.find((o) => o.msg === "launch budget count failed");
  expect(failed?.ts).toBe("2026-12-11T13:40:00.000Z");
});

test("a ttlLimit beyond the global ceiling cannot widen the workload lifetime", () => {
  // The domain ceiling is MAX_TTL_SECONDS (30d); a configured limit above it (or NaN) clamps
  // to it instead of letting ttlSeconds — or the default TTL — outrun the documented maximum.
  expect(() => launchArgv({ ...spec, ttlSeconds: 2_592_001 }, schema, { ttlLimit: 999_999_999 })).toThrow("1 to 2592000");
  expect(launchArgv({ ...spec, ttlSeconds: 30 }, schema, { ttlLimit: NaN }).argv).toEqual(["run", "--ttl=30s", "bench"]);
  expect(launchArgv(spec, schema, { ttlLimit: 999_999_999 }).argv).toEqual(["run", "--ttl=2592000s", "bench"]);
});

test("machine admission serializes counts, holds reservations and fails closed", async () => {
  const budget = new LocalLaunchBudget();
  const gate = Promise.withResolvers<number>();
  const first = budget.reserve(1, 2, () => gate.promise);
  const second = budget.reserve(1, 2, async () => 1);
  gate.resolve(1);
  const one = await first;
  expect("release" in one).toBe(true);
  expect(await second).toMatchObject({ status: 429 });
  if ("release" in one) one.release();
  expect(await budget.reserve(1, 2, async () => null)).toMatchObject({ status: 503 });
  const { lines: seen, restore: restoreStderr } = captureStderr();
  try {
    const blind = await budget.reserve(1, 2, async () => { throw new Error("info exploded"); });
    expect(blind).toMatchObject({ status: 503 });
    if ("log" in blind) blind.log();
  } finally { restoreStderr(); }
  const objs = seen.flatMap((l) => l.trim().split("\n")).map((l) => { try { return JSON.parse(l) as Record<string, unknown>; } catch { return {} as Record<string, unknown>; } });
  const failed = objs.find((o) => o.msg === "launch budget count failed");
  expect(failed?.level).toBe("warn");
  expect(String(failed?.error)).toContain("info exploded");
  // The throwing probe also refuses the launch: the refusal line names why (unreadable
  // count) so the 503 pivots to the budget, not only to the probe error above.
  const refused = objs.find((o) => o.msg === "launch budget refused");
  expect(refused?.level).toBe("warn");
  expect(refused?.reason).toBe("count unreadable");
  expect(refused?.count).toBe(1);
  expect(refused?.max).toBe(2);
  const held = await budget.reserve(1, 2, async () => 1);
  expect(held).toHaveProperty("release");
  if ("release" in held) held.release();
  // A non-count cannot mint headroom: 0, negative and fractional claims are refused at a
  // full store (and a negative claim released would credit machines that were never taken).
  for (const count of [0, -100, 0.5, 1.5, NaN]) {
    expect(await budget.reserve(count, 2, async () => 2)).toMatchObject({ status: 429 });
  }
  const claimed = await budget.reserve(1, 2, async () => 1);
  expect(claimed).toHaveProperty("release");
  if ("release" in claimed) claimed.release();
  // A non-count current fails closed like a null read: a negative or NaN count would otherwise
  // pass `current + reserved + count > max` at a full store and admit past the cap.
  for (const current of [-1, 0.5, NaN, Infinity, 2 ** 53] as const) {
    expect(await budget.reserve(1, 2, async () => current)).toMatchObject({ status: 503 });
  }
  // The probe's declared type admits only `number | null`; one that resolves `undefined`
  // (a coercing probe) is a non-count too, never headroom.
  expect(await budget.reserve(1, 2, async () => undefined as unknown as number)).toMatchObject({ status: 503 });
  const after = await budget.reserve(1, 2, async () => 1);
  expect(after).toHaveProperty("release");
  if ("release" in after) after.release();
});

test("reserved machines are given back one by one, never more than were taken", async () => {
  const budget = new LocalLaunchBudget();
  const three = await budget.reserve(3, 3, async () => 0);
  if (!("release" in three)) throw new Error(three.message);
  three.release(1);
  expect(await budget.reserve(1, 3, async () => 1)).toMatchObject({ status: 429 }); // one saved, two on their way
  three.release(1);
  three.release();
  three.release(1);
  three.release();
  expect(await budget.reserve(1, 3, async () => 3)).toMatchObject({ status: 429 });
  expect(await budget.reserve(3, 3, async () => 0)).toHaveProperty("release");
});

/** A server on a `sortie` of its own: `info` answers the lines of `sessions`, and one waiting launch adds a line for each file `one`. */
function budgetServer(maxMachines: number, info = `printf '{"sessions":%s}\\n' "$(wc -l < "$d/sessions")"`) {
  const dir = mkdtempSync(join(tmpdir(), "sortie-budget-"));
  const sortie = join(dir, "sortie");
  writeFileSync(join(dir, "sessions"), "");
  writeFileSync(sortie, `#!/bin/sh
d='${dir}'
if [ "$3" = info ]; then
  ${info}
  exit
fi
while ! mv "$d/one" "$d/taken" 2>/dev/null; do sleep 0.02; done
echo x >> "$d/sessions"
printf '{"id":"20261211-1221%s"}\\n' "$(wc -l < "$d/sessions" | awk '{ printf "%02d", $1 }')"
`, { mode: 0o700 });
  const server = startServer({ ...loadConfig({}), launchLimits: { maxMachines }, port: 0, sortie, profilesDir: dir }, schema, "test-token");
  const base = `http://127.0.0.1:${server.port}`;
  const headers = { origin: base, cookie: "sortie_manager=test-token" };
  return {
    dir,
    launch: (count: number, extra: object = {}) => fetch(`${base}/api/provisioning`, { method: "POST", headers, body: JSON.stringify({ count, spec: { ...spec, dir, ...extra } }) }),
    states: async () => ((await (await fetch(`${base}/api/provisioning`, { headers })).json()) as { jobs: { copies: { state: string }[] }[] }).jobs.map((j) => j.copies.map((c) => c.state)),
    server,
    end: () => { server.stopAll(); rmSync(dir, { recursive: true, force: true }); },
  };
}

test("a started copy counts once, as a saved session, while the rest of its launch still runs", async () => {
  const { dir, launch, states, end } = budgetServer(3);
  try {
    expect((await launch(2)).status).toBe(202);
    writeFileSync(join(dir, "one"), "");
    await until(async () => (await states())[0]?.includes("started") ?? false);
    expect((await states())[0]).toContain("running");
    // One saved, one on its way: room for a third.
    expect((await launch(1)).status).toBe(202);
    expect((await launch(1, { ttlSeconds: 60 })).status).toBe(429);
  } finally { end(); }
});

test("the same launch sent twice while the machines are counted joins one job", async () => {
  const { dir, launch, states, end } = budgetServer(5, `while ! [ -e "$d/count" ]; do sleep 0.02; done; echo '{"sessions":0}'`);
  try {
    const both = [launch(1), launch(1)];
    await Bun.sleep(50); // both requests are in: the first is counting, the second waits
    writeFileSync(join(dir, "count"), "");
    const [first, second] = await Promise.all(both);
    expect([first?.status, second?.status]).toEqual([202, 202]);
    const jobs = await Promise.all([first?.json(), second?.json()]) as { id: string; joined?: boolean }[];
    expect(jobs[0]?.id).toBe(defined(jobs[1]).id);
    expect(jobs.filter((j) => j.joined)).toHaveLength(1);
    expect(await states()).toHaveLength(1);
  } finally { end(); }
});

test("a launch sent again with its key logs no budget refusal, a new one does", async () => {
  const { dir, server, end } = budgetServer(1);
  const base = `http://127.0.0.1:${server.port}`;
  const send = (key: string) => fetch(`${base}/api/provisioning`, { method: "POST", headers: { origin: base, cookie: "sortie_manager=test-token", "idempotency-key": key }, body: JSON.stringify({ count: 1, spec: { ...spec, dir } }) });
  const saved = () => readFileSync(join(dir, "sessions"), "utf8").length;
  const { lines: seen, restore } = captureStderr();
  try {
    writeFileSync(join(dir, "one"), "");
    const first = await send("launch-1");
    await until(() => saved() > 0);
    const again = await send("launch-1");
    expect([first.status, again.status]).toEqual([202, 202]);
    expect(await again.json()).toMatchObject({ id: ((await first.json()) as { id: string }).id });
    expect(seen.join("")).not.toContain("launch budget refused");
    expect((await send("launch-2")).status).toBe(429);
    expect(seen.join("").match(/launch budget refused/g)).toHaveLength(1);
  } finally { restore(); end(); }
});

test("a terminal launch sent again after its machine started is told so, also when the budget is spent", async () => {
  const { dir, server, end } = budgetServer(1);
  const base = `127.0.0.1:${server.port}`;
  const open = (key: string) => {
    const query = new URLSearchParams({ spec: JSON.stringify({ ...spec, dir }), idem: key });
    const ws = new WebSocket(`ws://${base}/ws/launch?${query}`, { headers: { cookie: "sortie_manager=test-token", origin: `http://${base}` } } as unknown as string[]);
    const frames: string[] = [];
    ws.onmessage = (e) => { if (typeof e.data === "string") frames.push(e.data); };
    return new Promise<{ code: number; reason: string; frames: string[] }>((resolve) => { ws.onclose = (e) => resolve({ code: e.code, reason: e.reason, frames }); });
  };
  try {
    writeFileSync(join(dir, "one"), "");
    expect((await open("launch-1")).frames).toEqual([JSON.stringify({ t: "started" }), JSON.stringify({ t: "exit", code: 0 })]);
    // An exit frame would tell the page that nothing ran: it would drop the key and start a second machine.
    const again = { code: 1008, reason: "launch already in progress or completed under this idempotency-key", frames: [] };
    expect(await open("launch-1")).toEqual(again);
    writeFileSync(join(dir, "sessions"), "");
    expect(await open("launch-1")).toEqual(again);
    // Another launch that the budget refuses keeps no claim.
    writeFileSync(join(dir, "sessions"), "x\n");
    expect((await open("launch-2")).frames).toEqual([JSON.stringify({ t: "exit", code: 2 })]);
    writeFileSync(join(dir, "sessions"), "");
    writeFileSync(join(dir, "one"), "");
    expect((await open("launch-2")).frames).toEqual([JSON.stringify({ t: "started" }), JSON.stringify({ t: "exit", code: 0 })]);
  } finally { end(); }
});

test("stopping the server ends a sortie call that only reads", async () => {
  const { dir, launch, server, end } = budgetServer(5, `echo $$ > "$d/pid"; exec sleep 60`);
  const { restore } = captureStderr();
  try {
    const pending = launch(1).catch(() => null);
    const pidFile = join(dir, "pid");
    await until(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").endsWith("\n"));
    const pid = Number(readFileSync(pidFile, "utf8"));
    const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
    expect(alive()).toBe(true);
    server.stopAll();
    await until(() => !alive());
    await pending;
  } finally { restore(); end(); }
});

test("a full launch budget refusal logs once with counts", async () => {
  const budget = new LocalLaunchBudget();
  const { lines: seen, restore: restoreStderr } = captureStderr();
  try {
    const full = await budget.reserve(1, 1, async () => 1);
    expect(full).toMatchObject({ status: 429 });
    if ("log" in full) full.log();
  } finally { restoreStderr(); }
  const objs = seen.flatMap((l) => l.trim().split("\n")).map((l) => { try { return JSON.parse(l) as Record<string, unknown>; } catch { return {} as Record<string, unknown>; } });
  const refused = objs.filter((o) => o.msg === "launch budget refused");
  expect(refused).toHaveLength(1);
  expect(refused[0]).toMatchObject({ level: "warn", reason: "full", count: 1, max: 1, current: 1 });
});

test("a failing budget info probe logs sortie command failed once, not twice", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sortie-infofail-"));
  const sortie = join(dir, "sortie");
  writeFileSync(sortie, "#!/bin/sh\nprintf '%s\\n' '{\"error\":{\"kind\":\"error\",\"message\":\"info down\"}}' >&2; exit 1\n", { mode: 0o700 });
  const cfg = { ...loadConfig({}), launchLimits: { maxMachines: 2, maxTtlSeconds: 120 }, port: 0, sortie, profilesDir: dir };
  const server = startServer(cfg, schema, "test-token");
  const base = `http://127.0.0.1:${server.port}`;
  const headers = { origin: base, cookie: "sortie_manager=test-token" };
  const { lines: seen, restore: restoreStderr } = captureStderr();
  try {
    const res = await fetch(`${base}/api/launch`, { method: "POST", headers: { ...headers, "idempotency-key": "info-fail-1" }, body: JSON.stringify({ count: 1, spec: { ...spec, dir } }) });
    expect(res.status).toBe(503);
    await res.text();
  } finally {
    restoreStderr();
    server.stopAll();
    rmSync(dir, { recursive: true, force: true });
  }
  const objs = seen.flatMap((l) => l.trim().split("\n")).map((l) => { try { return JSON.parse(l) as Record<string, unknown>; } catch { return {} as Record<string, unknown>; } });
  // `logFailure` on the info call logs once; the caller-side duplicate read as two failures.
  expect(objs.filter((o) => o.msg === "sortie command failed" && o.cmd === "info")).toHaveLength(1);
  expect(objs.filter((o) => o.msg === "launch budget refused").length).toBeGreaterThanOrEqual(1);
});

test("a session count that leaves records out blocks a launch under the machine budget", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sortie-infopart-"));
  const sortie = join(dir, "sortie");
  // sortie 0.33.1 and later: exit 0, the readable records counted, the others named on stderr.
  writeFileSync(sortie, "#!/bin/sh\necho 'warning: session 20261211-122115: written by a newer sortie' >&2\nprintf '%s\\n' '{\"sessions\":1}'\n", { mode: 0o700 });
  const server = startServer({ ...loadConfig({}), launchLimits: { maxMachines: 2 }, port: 0, sortie, profilesDir: dir }, schema, "test-token");
  const base = `http://127.0.0.1:${server.port}`;
  const { lines, restore } = captureStderr();
  try {
    const res = await fetch(`${base}/api/launch`, { method: "POST", headers: { origin: base, cookie: "sortie_manager=test-token" }, body: JSON.stringify({ count: 1, spec: { ...spec, dir } }) });
    expect(res.status).toBe(503);
    expect(await res.text()).toContain("Cannot read the local sortie session count");
  } finally {
    restore();
    server.stopAll();
    rmSync(dir, { recursive: true, force: true });
  }
  expect(lines.join("")).toContain("session 20261211-122115: written by a newer sortie");
});

test("an invalid sortie history response logs warn with the session id", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sortie-badhistory-"));
  const sortie = join(dir, "sortie");
  writeFileSync(sortie, "#!/bin/sh\nprintf '%s\\n' '{}'\n", { mode: 0o700 });
  const cfg = { ...loadConfig({}), port: 0, sortie, profilesDir: dir };
  const server = startServer(cfg, schema, "test-token");
  const base = `http://127.0.0.1:${server.port}`;
  const headers = { origin: base, cookie: "sortie_manager=test-token" };
  const { lines: seen, restore: restoreStderr } = captureStderr();
  try {
    const res = await fetch(`${base}/api/sessions/20261211-122115/timeline`, { headers });
    expect(res.status).toBe(502);
    await res.text();
  } finally {
    restoreStderr();
    server.stopAll();
    rmSync(dir, { recursive: true, force: true });
  }
  const objs = seen.flatMap((l) => l.trim().split("\n")).map((l) => { try { return JSON.parse(l) as Record<string, unknown>; } catch { return {} as Record<string, unknown>; } });
  const lines = objs.filter((o) => o.msg === "invalid sortie history response");
  expect(lines).toHaveLength(1);
  expect(lines[0]).toMatchObject({ level: "warn", id: "20261211-122115" });
});

test("REST tags launches with TTL and enforces one machine budget across both launch routes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sortie-budget-"));
  const sortie = join(dir, "sortie");
  writeFileSync(sortie, `#!/bin/sh
if [ "$3" = info ]; then
  printf '%s\\n' '{"sessions":1}'
  exit
fi
for arg do
  case "$arg" in --ttl=*) printf '%s\\n' "$arg" >> "${dir}/ttl";; esac
done
exec sleep 30
`, { mode: 0o700 });
  const cfg = { ...loadConfig({}), launchLimits: { maxMachines: 2, maxTtlSeconds: 120 }, port: 0, sortie, profilesDir: dir };
  const server = startServer(cfg, schema, "test-token");
  const base = `http://127.0.0.1:${server.port}`;
  const headers = { origin: base, cookie: "sortie_manager=test-token" };
  const post = (path: string, key: string, extra: object = {}) => fetch(`${base}/api/${path}`, {
    method: "POST", headers: { ...headers, "idempotency-key": key },
    body: JSON.stringify({ count: 1, spec: { ...spec, dir, ...extra } }),
  });
  try {
    expect(await (await fetch(`${base}/api/meta`, { headers })).json()).toMatchObject({ workloadTTL: true, launchLimits: cfg.launchLimits });
    expect((await post("launch", "bad-ttl-value", { ttlSeconds: 121 })).status).toBe(400);
    expect((await fetch(`${base}/ws/launch?spec=${encodeURIComponent(JSON.stringify({ ...spec, dir }))}`, { headers })).status).toBe(400);
    const first = await post("provisioning", "accepted-job", { ttlSeconds: 60 });
    expect(first.status).toBe(202);
    const job = await first.json();
    expect(await (await post("provisioning", "accepted-job", { ttlSeconds: 60 })).json()).toEqual(job);
    expect((await post("launch", "over-budget")).status).toBe(429);
    const ttl = join(dir, "ttl"); // the answer comes before the launch has written it
    await until(() => existsSync(ttl) && readFileSync(ttl, "utf8").endsWith("\n"));
    expect(readFileSync(ttl, "utf8")).toBe("--ttl=60s\n");
  } finally {
    server.stopAll();
    rmSync(dir, { recursive: true, force: true });
  }
});
