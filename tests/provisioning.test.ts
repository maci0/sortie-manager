import { defined } from "../defined.ts";
import { expect, test } from "bun:test";
import { launchCopy } from "../src/copies.ts";
import { Provisioning } from "../src/provisioning.ts";
import { loadConfig } from "../src/config.ts";
import { startServer } from "../src/server.ts";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { captureStderr } from "./fixtures/capture-stderr.ts";
import { fakeTimers } from "./fixtures/fake-timers.ts";
import { until } from "./fixtures/until.ts";

test("provisioning refuses a slot cap or queue wait that is no positive integer", () => {
  // `active >= NaN` never holds, so a NaN cap would admit any number of terminals, and a NaN
  // or zero wait would cancel queued copies at once.
  for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
    expect(() => new Provisioning(bad), String(bad)).toThrow("provisioning parallel must be a positive integer");
  }
  for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
    expect(() => new Provisioning(1, bad), String(bad)).toThrow("provisioning wait must be a positive integer");
  }
  // Past 32 bits the timer would fire after 1 ms and cancel the queue. The ceiling itself
  // is valid, one ms more is not.
  expect(() => new Provisioning(1, 2_147_483_648), "a wait past the timer ceiling").toThrow("provisioning wait must be a positive integer");
  expect(new Provisioning(1, 2_147_483_647)).toBeInstanceOf(Provisioning);
  // As the server makes it: a cap of 4 and the default wait.
  const queue = new Provisioning(4);
  const slots = [queue.terminalSlot(), queue.terminalSlot(), queue.terminalSlot(), queue.terminalSlot()];
  expect(slots.every((s) => s !== null)).toBe(true);
  expect(queue.terminalSlot()).toBeNull();
  for (const s of slots) s?.();
});

test("claimHash refuses a second claim until the first is released", () => {
  const queue = new Provisioning(2);
  const claim = defined(queue.claimHash("spec"));
  expect(queue.claimHash("spec")).toBeNull();
  expect(queue.claimHash("spec", true)).toBeNull();
  expect(queue.claimHash("other")).not.toBeNull();
  claim();
  claim();
  expect(queue.claimHash("spec")).not.toBeNull();
});

test("claimHash joins a job in flight for HTTP and refuses for a terminal", async () => {
  const queue = new Provisioning(1);
  const gate = Promise.withResolvers<void>();
  const job = queue.submit("spec", undefined, 1, async () => {
    await gate.promise;
    return { ok: true as const, data: { id: "20261212-140000" } };
  });
  if (job.kind !== "ok") throw new Error(job.kind);
  expect(queue.claimHash("spec")).toBeNull();
  const join = defined(queue.claimHash("spec", true));
  join();
  gate.resolve();
  await job.done;
});

test("queue shares slots with terminals, deduplicates, and cancels only queued copies", async () => {
  const queue = new Provisioning(2);
  const terminal = defined(queue.terminalSlot());
  const gate = Promise.withResolvers<void>();
  const ran: number[] = [];
  const run = async (i: number) => {
    ran.push(i);
    await gate.promise;
    return { ok: true as const, data: { id: "20261212-140000" } };
  };
  const job = queue.submit("spec", "retry-key", 3, run);
  if (job.kind !== "ok") throw new Error(job.kind);
  expect(queue.submit("spec", "retry-key", 3, run)).toEqual({ ...job, replay: true });
  expect(queue.submit("different", "retry-key", 3, run)).toEqual({ kind: "mismatch" });
  expect(queue.terminalSlot()).toBeNull();
  expect(queue.list()[0]?.copies.map((c) => c.state)).toEqual(["running", "queued", "queued"]);
  queue.cancel(job.id);
  terminal();
  // The close and the exit of a terminal can both release its slot. The second
  // one must not push `active` below zero, or more than the cap are admitted.
  terminal();
  const again = queue.terminalSlot();
  expect(again).not.toBeNull();
  expect(queue.terminalSlot()).toBeNull();
  again?.();
  gate.resolve();
  expect((await job.done).map((copy) => copy.ok)).toEqual([true, false, false]);
  expect(ran).toEqual([0]);
  expect(queue.list()[0]?.copies[0]).toEqual({ state: "started", session: "20261212-140000" });
  expect(queue.submit("spec", "retry-key", 3, run)).toEqual({ ...job, replay: true });
});

test("a cancel says how many copies it cancelled, and every copy reports its end once", async () => {
  const queue = new Provisioning(2);
  const gate = Promise.withResolvers<void>();
  let ended = 0;
  const job = queue.submit("spec", undefined, 4, async (i) => {
    await gate.promise;
    if (i) throw new Error("no machine");
    return { ok: true as const, data: { id: "20261212-140000" } };
  }, true, () => { ended++; });
  if (job.kind !== "ok") throw new Error(job.kind);
  expect(queue.cancel(job.id)).toBe(2);
  expect(ended).toBe(2);
  expect(queue.cancel(job.id)).toBe(0); // the other two run
  gate.resolve();
  await job.done;
  expect(ended).toBe(4);
  expect(queue.cancel(job.id)).toBe(0);
  expect(queue.cancel("no-such-job")).toBeNull();
  queue.stop();
});

test("a duplicate with or without a key joins the launch in flight, whichever came first", async () => {
  // A second tab or curl can send the same spec without the page's key, and must not
  // start a second fleet. In the other order the job takes the key, so a later retry
  // with it replays the settled job. After it settled, a repeat without a key is a new
  // launch.
  const queue = new Provisioning(1);
  const gate = Promise.withResolvers<void>();
  let runs = 0;
  const run = async () => {
    runs++;
    await gate.promise;
    return { ok: true as const, data: { id: "20261212-140000" } };
  };
  const keyedFirst = queue.submit("spec", "page-key", 1, run);
  if (keyedFirst.kind !== "ok") throw new Error(keyedFirst.kind);
  expect(queue.submit("spec", undefined, 1, run)).toEqual({ ...keyedFirst, replay: true, joined: true });
  const different = queue.submit("different", undefined, 1, run);
  if (different.kind !== "ok") throw new Error(different.kind);
  expect(different.id).not.toBe(keyedFirst.id);
  gate.resolve();
  await keyedFirst.done;
  expect(runs).toBe(1);
  queue.stop();

  const reverse = new Provisioning(1);
  const gate2 = Promise.withResolvers<void>();
  let runs2 = 0;
  const run2 = async () => {
    runs2++;
    await gate2.promise;
    return { ok: true as const, data: { id: "20261212-140001" } };
  };
  const unkeyedFirst = reverse.submit("spec", undefined, 1, run2);
  if (unkeyedFirst.kind !== "ok") throw new Error(unkeyedFirst.kind);
  expect(reverse.submit("spec", "page-key", 1, run2)).toEqual({ ...unkeyedFirst, replay: true, joined: true });
  gate2.resolve();
  await unkeyedFirst.done;
  expect(runs2).toBe(1);
  // The key replays within the retention; without a key the launch runs again.
  expect(reverse.submit("spec", "page-key", 1, run2)).toMatchObject({ kind: "ok", id: unkeyedFirst.id, replay: true });
  const deliberate = reverse.submit("spec", undefined, 1, run2);
  if (deliberate.kind !== "ok") throw new Error(deliberate.kind);
  expect(deliberate.id).not.toBe(unkeyedFirst.id);
  await deliberate.done;
  expect(runs2).toBe(2);
  reverse.stop();
});

test("a launch submitted again after its waiting copies were cancelled starts its own copies", async () => {
  const queue = new Provisioning(1);
  const gate = Promise.withResolvers<void>();
  let runs = 0;
  const run = async () => {
    runs++;
    await gate.promise;
    return { ok: true as const, data: { id: "20261212-140000" } };
  };
  const first = queue.submit("spec", "first", 2, run);
  if (first.kind !== "ok") throw new Error(first.kind);
  queue.cancel(first.id);
  // A retry of the cancelled submission gets that submission.
  expect(queue.submit("spec", "first", 2, run)).toEqual({ ...first, replay: true });
  const again = queue.submit("spec", "again", 2, run);
  if (again.kind !== "ok") throw new Error(again.kind);
  expect(again.id).not.toBe(first.id);
  // With nothing cancelled, a duplicate joins the new submission.
  expect(queue.submit("spec", undefined, 2, run)).toEqual({ ...again, replay: true, joined: true });
  gate.resolve();
  expect((await first.done).map((copy) => copy.ok)).toEqual([true, false]);
  expect((await again.done).map((copy) => copy.ok)).toEqual([true, true]);
  expect(runs).toBe(3);
});

test("releasing a terminal slot twice frees one slot", () => {
  const queue = new Provisioning(1);
  const slot = defined(queue.terminalSlot());
  // The open, the close and the exit of a terminal's socket can each release the slot.
  slot();
  slot();
  expect(queue.terminalSlot()).not.toBeNull();
  queue.stop();
});

test("pending copies expire, the queue has a hard cap, and shutdown signals the running copy", async () => {
  const queue = new Provisioning(1, 15);
  const gate = Promise.withResolvers<void>();
  const active = queue.submit("active", undefined, 1, async (_, signal) => {
    await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
    gate.resolve();
    return { ok: false, kind: "cancelled", message: "stopped", exitCode: -1 };
  });
  const queued = Array.from({ length: 4 }, (_, i) => queue.submit(String(i), undefined, 20, async () => {
    throw new Error("queued copy should never run");
  }));
  expect(queue.submit("overflow", undefined, 1, async () => ({ ok: true, data: {} }))).toEqual({ kind: "full" });
  for (const job of queued) {
    if (job.kind !== "ok") throw new Error(job.kind);
    expect((await job.done)[0]).toMatchObject({ ok: false, kind: "cancelled", message: "Provisioning queue wait limit reached" });
  }
  queue.stop();
  await gate.promise;
  if (active.kind !== "ok") throw new Error(active.kind);
  expect((await active.done)[0]).toMatchObject({ ok: false, kind: "cancelled" });
});

test("a queue-full submit via the HTTP route logs provisioning refused", async () => {
  // Submitted through HTTP, because the server writes the line;
  // Provisioning.submit only returns {kind:"full"}.
  const { lines: seen, restore: restoreStderr } = captureStderr();
  const dir = mkdtempSync(join(tmpdir(), "sortie-provfull-"));
  const sortie = join(dir, "sortie");
  writeFileSync(sortie, "#!/bin/sh\nsleep 30\n", { mode: 0o700 });
  const cfg = { ...loadConfig({}), port: 0, sortie, profilesDir: dir };
  const schema = { version: "test", workloadTTL: false, profiles: ["bench"], backends: ["ssh"] };
  const server = startServer(cfg, schema, "test-token");
  const base = `http://127.0.0.1:${server.port}`;
  const headers = { origin: base, cookie: "sortie_manager=test-token", "content-type": "application/json" };
  try {
    // Equal specs join one job, so each submit differs. 4 run under `sleep 30`,
    // 80 copies wait, and the next one is refused with 429.
    let refused = false;
    for (let i = 0; i < 90 && !refused; i++) {
      const spec = { dir, profile: "bench", message: `m${i}` };
      const res = await fetch(`${base}/api/provisioning`, { method: "POST", headers, body: JSON.stringify({ count: 1, spec }) });
      await res.text();
      if (res.status === 429) refused = true;
    }
    expect(refused).toBe(true);
  } finally {
    server.stopAll();
    restoreStderr();
    rmSync(dir, { recursive: true, force: true });
  }
  const objs = seen.flatMap((l) => l.trim().split("\n")).map((l) => { try { return JSON.parse(l) as Record<string, unknown>; } catch { return {} as Record<string, unknown>; } });
  const lines = objs.filter((o) => o.msg === "provisioning refused");
  expect(lines.length).toBeGreaterThanOrEqual(1);
  expect(lines[0]).toMatchObject({ level: "warn", reason: "queue full" });
});

test("two keys that join one job both replay it after it settled", async () => {
  // Two tabs have a key each for the same launch. With only the first key
  // remembered, a retry of the second tab would start a second fleet.
  const queue = new Provisioning(1);
  let runs = 0;
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const run = async () => { runs++; await gate; return { ok: true as const, data: { id: "20261212-140000" } }; };
  const first = queue.submit("spec", "tab-a", 1, run);
  const second = queue.submit("spec", "tab-b", 1, run);
  expect(first.kind).toBe("ok");
  if (first.kind !== "ok" || second.kind !== "ok") throw new Error("submit refused");
  expect(second.id).toBe(first.id);
  release();
  await first.done;
  const retry = queue.submit("spec", "tab-b", 1, run);
  expect(retry.kind).toBe("ok");
  if (retry.kind === "ok") { expect(retry.id).toBe(first.id); await retry.done; }
  expect(runs).toBe(1);
  queue.stop();
});

test("an expired provisioning process returns a timeout", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sortie-provision-timeout-"));
  const sortie = join(dir, "sortie");
  writeFileSync(sortie, '#!/bin/sh\nexec sleep 45\n', { mode: 0o700 });
  try {
    const result = await launchCopy({ sortie }, ["run", "shell"], dir, 0, {
      signal: new AbortController().signal, timeoutMs: 25,
    });
    expect(result).toMatchObject({ ok: false, message: expect.stringContaining("timed out after 25 ms") });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("provisioning HTTP routes authenticate, replay submissions and cancel a batch", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sortie-provision-"));
  const sortie = join(dir, "sortie");
  writeFileSync(sortie, '#!/bin/sh\nexec sleep 45\n', { mode: 0o700 });
  const cfg = { ...loadConfig({}), port: 0, sortie };
  const server = startServer(cfg, { version: "test", profiles: ["shell"], backends: ["ssh"] }, "test-token");
  const origin = `http://127.0.0.1:${server.port}`;
  const url = `${origin}/api/provisioning`;
  const headers = { origin, cookie: "sortie_manager=test-token", "idempotency-key": "provisioning-test" };
  const post = () => fetch(url, { method: "POST", headers, body: JSON.stringify({ spec: { dir, profile: "shell" }, count: 5 }) });
  try {
    expect((await fetch(url)).status).toBe(401);
    const response = await post();
    expect(response.status).toBe(202);
    const { id } = await response.json() as { id: string };
    expect(await (await post()).json()).toEqual({ id });
    const second = await fetch(url, { method: "POST", headers: { ...headers, "idempotency-key": "second-submit" }, body: JSON.stringify({ spec: { dir, profile: "shell" }, count: 5 }) });
    expect(await second.json()).toEqual({ id, joined: true }); // no retry, and nothing was added for it
    expect((await fetch(`${url}/${id}`, { method: "DELETE", headers: { ...headers, origin: "http://example.invalid" } })).status).toBe(403);
    expect((await fetch(`${url}/${id}`, { method: "DELETE", headers })).status).toBe(200);
    const { jobs } = await (await fetch(url, { headers })).json() as { jobs: { from: string; copies: { state: string }[] }[] };
    expect(jobs[0]?.copies.map((copy) => copy.state)).toEqual(["running", "running", "running", "running", "cancelled"]);
    expect(jobs[0]?.from).toBe(basename(dir)); // the folder names the batch; the path stays here
    expect(JSON.stringify(jobs)).not.toContain(dir);
  } finally {
    server.stopAll();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("stopping the manager lets sortie roll its launches back", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sortie-rollback-"));
  const sortie = join(dir, "sortie");
  const log = join(dir, "log");
  // sortie removes the machine it asked for when a signal ends the launch. After SIGKILL the machine would stay.
  writeFileSync(sortie, `#!/bin/sh
[ "$1" = -o ] && who=queue || who=terminal
trap 'echo "$who: rolled back" >> "${log}"; exit 130' TERM
echo "$who: requested" >> "${log}"
i=0; while [ $i -lt 300 ]; do sleep 0.1; i=$((i + 1)); done
`, { mode: 0o700 });
  const server = startServer({ ...loadConfig({}), port: 0, sortie }, { version: "test", profiles: ["shell", "bench"], backends: ["ssh"] }, "test-token");
  const origin = `http://127.0.0.1:${server.port}`;
  const headers = { origin, cookie: "sortie_manager=test-token" };
  const logged = (word: string) => (existsSync(log) ? readFileSync(log, "utf8") : "").split("\n").filter((l) => l.endsWith(word)).sort();
  try {
    expect((await fetch(`${origin}/api/provisioning`, { method: "POST", headers, body: JSON.stringify({ spec: { dir, profile: "shell" }, count: 1 }) })).status).toBe(202);
    const ws = new WebSocket(`${origin.replace("http", "ws")}/ws/launch?spec=${encodeURIComponent(JSON.stringify({ dir, profile: "bench" }))}`, { headers } as never);
    await until(() => logged("requested").length === 2);
    server.stopAll();
    await until(() => logged("rolled back").length === 2);
    expect(logged("rolled back")).toEqual(["queue: rolled back", "terminal: rolled back"]);
    ws.close();
  } finally {
    server.stopAll();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a queued launch that sortie warned about says so in the queue and the log", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sortie-provwarn-"));
  const sortie = join(dir, "sortie");
  const warning = "no deploy key (acme/ledger: 404 Not Found); the machine clones and pushes with whatever GitHub access it has (on Grok: a token that expires an hour after boot)";
  writeFileSync(sortie, `#!/bin/sh\necho 'warning: ${warning}' >&2\necho '{"id":"20261224-010101"}'\n`, { mode: 0o700 });
  const { lines: seen, restore } = captureStderr();
  const server = startServer({ ...loadConfig({}), port: 0, sortie }, { version: "test", profiles: ["shell"], backends: ["ssh"] }, "test-token");
  const origin = `http://127.0.0.1:${server.port}`;
  const headers = { origin, cookie: "sortie_manager=test-token" };
  try {
    const launched = await fetch(`${origin}/api/launch`, { method: "POST", headers, body: JSON.stringify({ spec: { dir, profile: "shell" }, count: 1 }) });
    expect(await launched.json()).toEqual({ results: [{ ok: true, data: { id: "20261224-010101" }, warnings: [warning] }] });
    const { jobs } = await (await fetch(`${origin}/api/provisioning`, { headers })).json() as { jobs: { copies: unknown[] }[] };
    expect(jobs[0]?.copies).toEqual([{ state: "started", session: "20261224-010101", message: `20261224-010101: ${warning}`, warnings: [warning] }]);
    expect(seen.map((l) => JSON.parse(l) as Record<string, unknown>).find((o) => o.msg === "sortie launch warning")).toMatchObject({ level: "warn", copy: 0, warning });
  } finally {
    restore();
    server.stopAll();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a thrown provisioning worker error keeps its cause in the copy message and the log", async () => {
  const queue = new Provisioning(1);
  const { lines: seen, restore: restoreStderr } = captureStderr();
  try {
    const job = queue.submit("spec-cause", undefined, 2, async (i) => {
      if (i === 0) throw new Error("backend credentials rotated");
      return { ok: true as const, data: { id: "20261212-140000" } };
    });
    if (job.kind !== "ok") throw new Error(job.kind);
    const results = await job.done;
    expect(results[0]).toMatchObject({ ok: false, kind: "internal", message: "Provisioning worker failed: backend credentials rotated" });
    expect(results[1]?.ok).toBe(true);
    const lines = seen.map((l) => { try { return JSON.parse(l.trim()) as Record<string, unknown>; } catch { return {}; } }).filter((o) => o.msg === "provisioning copy failed");
    expect(lines).toHaveLength(1);
    expect(lines[0]?.job).toBe(job.id);
    expect(lines[0]?.copy).toBe(0);
    expect(String(lines[0]?.error)).toContain("backend credentials rotated");
  } finally {
    restoreStderr();
    queue.stop();
  }
});

test("a worker that throws a value without a string form still settles its copy and frees the slot", async () => {
  // errMessage must not throw inside the catch: with a throwing toString the
  // slot was never given back and the copy stayed running.
  const queue = new Provisioning(1);
  try {
    const hostile = { toString() { throw new Error("hostile"); } };
    const job = queue.submit("spec-hostile", undefined, 1, async () => {
      throw hostile;
    });
    if (job.kind !== "ok") throw new Error(job.kind);
    const results = await job.done;
    expect(results[0]).toMatchObject({ ok: false, kind: "internal", message: "Provisioning worker failed: unnameable error" });
    expect(queue.list().find((j) => j.id === job.id)?.copies[0]?.state).toBe("failed");
    const release = queue.terminalSlot();
    expect(release).not.toBeNull();
    release?.();
  } finally {
    queue.stop();
  }
});

test("a failed copy is logged with the injected wall clock, not the retention clock", async () => {
  // `now` is monotonic and measures the retention, `ts` stamps the log lines.
  const fixed = Date.parse("2026-12-11T13:40:00Z");
  const queue = new Provisioning(1, undefined, () => 0, () => "job-1", () => fixed);
  const { lines: seen, restore: restoreStderr } = captureStderr();
  try {
    const job = queue.submit("spec-ts", undefined, 1, async () => { throw new Error("boom"); });
    if (job.kind !== "ok") throw new Error(job.kind);
    await job.done;
    const lines = seen.map((l) => { try { return JSON.parse(l.trim()) as Record<string, unknown>; } catch { return {}; } }).filter((o) => o.msg === "provisioning copy failed");
    expect(lines).toHaveLength(1);
    expect(lines[0]?.ts).toBe("2026-12-11T13:40:00.000Z");
  } finally {
    restoreStderr();
    queue.stop();
  }
});

test("job lists and their retention follow the injected clock and id source", async () => {
  // The same run twice, without `performance.now()` and `crypto.randomUUID()`.
  async function runOnce() {
    let t = 0;
    let n = 0;
    const queue = new Provisioning(1, undefined, () => t, () => `job-${++n}`);
    const job = queue.submit("spec", "key-1", 1, async () => ({ ok: true as const, data: { id: "20261212-140000" } }));
    if (job.kind !== "ok") throw new Error(job.kind);
    expect(job.id).toBe("job-1");
    const listed = JSON.stringify(queue.list());
    await job.done;
    // Within RETAIN_MS the same submit replays.
    t = 29 * 60_000;
    expect(queue.submit("spec", "key-1", 1, async () => ({ ok: true as const, data: {} }))).toMatchObject({ kind: "ok", id: "job-1", replay: true });
    // After RETAIN_MS the settled job is gone, and a new job takes the next id.
    t = 31 * 60_000;
    const fresh = queue.submit("spec", "key-1", 1, async () => ({ ok: true as const, data: { id: "20261212-140001" } }));
    if (fresh.kind !== "ok") throw new Error(fresh.kind);
    expect(fresh.id).toBe("job-2");
    await fresh.done;
    queue.stop();
    return listed;
  }
  expect(await runOnce()).toBe(await runOnce());
});

test("a copy that returns a failure is logged once with kind and exit code", async () => {
  const queue = new Provisioning(1);
  const { lines: seen, restore: restoreStderr } = captureStderr();
  try {
    const job = queue.submit("spec-returned-failure", undefined, 1, async () => ({ ok: false as const, kind: "timeout", message: "sortie run timed out", exitCode: -1 }));
    if (job.kind !== "ok") throw new Error(job.kind);
    expect((await job.done)[0]?.ok).toBe(false);
    const lines = seen.map((l) => { try { return JSON.parse(l.trim()) as Record<string, unknown>; } catch { return {}; } }).filter((o) => o.msg === "provisioning copy failed");
    expect(lines).toHaveLength(1);
    expect(lines[0]?.job).toBe(job.id);
    expect(lines[0]?.copy).toBe(0);
    expect(lines[0]?.kind).toBe("timeout");
    expect(lines[0]?.exitCode).toBe(-1);
  } finally {
    restoreStderr();
    queue.stop();
  }
});

test("the queue wait runs on the injected timers", async () => {
  // The default wait is ten minutes. With a slot taken, the queued copy is
  // cancelled only when the simulated time passes waitMs.
  const fake = fakeTimers();
  const { advance } = fake;
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((r) => (releaseFirst = r));
  const queue = new Provisioning(1, 5_000, fake.now, () => "job-q", fake.now, fake);
  try {
    // The first job takes the only slot.
    const first = queue.submit("spec-first", "k-first", 1, async () => { await firstGate; return { ok: true as const, data: { id: "20261212-140000" } }; });
    if (first.kind !== "ok") throw new Error(first.kind);
    const second = queue.submit("spec-second", "k-second", 1, async () => ({ ok: true as const, data: { id: "20261212-140001" } }));
    if (second.kind !== "ok") throw new Error(second.kind);
    advance(4_999);
    await Promise.resolve();
    advance(2);
    const results = await second.done;
    expect(results[0]?.ok).toBe(false);
    if (results[0] && !results[0].ok) expect(results[0].message).toContain("queue wait limit");
    releaseFirst();
    await first.done;
  } finally {
    queue.stop();
  }
});

test("Provisioning.submit checks the key against all jobs before it joins one by its spec", async () => {
  let releaseB!: () => void;
  const gateB = new Promise<void>((r) => (releaseB = r));
  const queue = new Provisioning(2);
  try {
    const jobB = queue.submit("hash-B", "key-B", 1, async () => {
      await gateB;
      return { ok: true as const, data: { id: "20261212-140000" } };
    });
    const jobA = queue.submit("hash-A", "key-A", 1, async () => ({ ok: true as const, data: { id: "20261212-140001" } }));
    if (jobB.kind !== "ok" || jobA.kind !== "ok") throw new Error("unexpected reject");
    await jobA.done;
    // key-A belongs to hash-A, which comes after hash-B in the map: with hash-B it must mismatch.
    expect(queue.submit("hash-B", "key-A", 1, async () => ({ ok: true as const, data: {} }))).toEqual({ kind: "mismatch" });
    releaseB();
    await jobB.done;
  } finally {
    queue.stop();
  }
});
