import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { copyCount, detachedArgv, launchCopies } from "../src/copies.ts";
import { bounded } from "../src/concurrency.ts";
import { sortieJSON } from "../src/sortie.ts";
import { enterRequest, runInRequest } from "../src/requestctx.ts";
import { Registry } from "../src/registry.ts";

test("bounded runs every copy in order and never more than the limit at once", async () => {
  // The driver holds each copy open and releases it by hand, so the interleaving
  // is stepped rather than left to real timers.
  const release: (() => void)[] = [];
  let running = 0;
  let peak = 0;
  const started: number[] = [];
  const done = bounded(10, 3, async (i) => {
    started.push(i);
    peak = Math.max(peak, ++running);
    await new Promise<void>((go) => release.push(go));
    running--;
    return i * 2;
  });
  // Let workers fill the three slots, then release one at a time.
  const tick = () => new Promise<void>((r) => setTimeout(r, 0));
  await tick();
  expect(started).toEqual([0, 1, 2]);
  for (let n = 0; n < 10; n++) {
    release[n]?.();
    await tick();
  }
  expect(await done).toEqual([0, 2, 4, 6, 8, 10, 12, 14, 16, 18]);
  expect(started).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  expect(peak).toBe(3);
});

test("bounded with fewer copies than the limit starts only those", async () => {
  let calls = 0;
  expect(await bounded(1, 4, async () => ++calls)).toEqual([1]);
});

test("detachedArgv inserts --detach after the command (argv[0]) and never mutates its input", () => {
  const orig = ["run", "--backend=ssh", "shell"];
  expect(detachedArgv(orig)).toEqual(["run", "--detach", "--backend=ssh", "shell"]);
  expect(orig).toEqual(["run", "--backend=ssh", "shell"]);
  expect(detachedArgv(["up"])).toEqual(["up", "--detach"]);
  // An empty argv has no command to detach: a bare `--detach` would spawn no run/up.
  expect(() => detachedArgv([])).toThrow("launch argv must name a command");
});

test("copyCount takes only integers from 1 to 20", () => {
  expect(copyCount(1)).toBe(1);
  expect(copyCount(20)).toBe(20);
  for (const bad of [0, 21, -1, 1.5, Number.NaN, "3", undefined, null]) {
    expect(() => copyCount(bad)).toThrow("count must be an integer from 1 to 20");
  }
});

test("launchCopies enforces the copy-count rule itself, before any spawn", () => {
  const cfg = { port: 0, sortie: "sortie", intervalS: 2, profilesDir: "" };
  for (const bad of [0, 21, -1, 1.5, Number.NaN]) {
    expect(() => launchCopies(cfg, ["run", "shell"], ".", bad), String(bad)).toThrow("count must be an integer from 1 to 20");
  }
});

test("launchCopies passes --detach as the second argv element (after run/up) to every copy", async () => {
  const dir = join(import.meta.dir, "..", ".scratch", "copies-argv");
  mkdirSync(dir, { recursive: true });
  const log = join(dir, "calls.log");
  writeFileSync(log, "");
  const wrapper = join(dir, "fake-sortie");
  writeFileSync(wrapper, `#!/bin/sh\necho "$@" >> "${log}"\nexec "${join(import.meta.dir, "fixtures", "fake-sortie")}" "$@"\n`, { mode: 0o755 });
  const cfg = { port: 0, sortie: wrapper, intervalS: 2, profilesDir: "" };
  const results = await launchCopies(cfg, ["run", "--backend=ssh", "shell", "--labels", "a=b"], ".", 3);
  expect(results).toEqual(Array(3).fill({ ok: true, data: { id: "20261212-000000", cwd: "/fake-cwd", detached: true } }));
  const lines = readFileSync(log, "utf8").split("\n").filter(Boolean);
  expect(lines).toEqual(Array(3).fill("-o json run --detach --backend=ssh shell --labels a=b"));
});

test("launchCopies logs each failed copy once with its index, kind and stderr, and logs nothing on success", async () => {
  const dir = join(import.meta.dir, "..", ".scratch", "copies-log");
  mkdirSync(dir, { recursive: true });
  const failing = join(dir, "fail-sortie");
  writeFileSync(failing, "#!/bin/sh\nprintf 'backend refused\\n' >&2\nexit 1\n", { mode: 0o755 });
  const seen: string[] = [];
  const orig = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: unknown) => {
    seen.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  try {
    const bad = await launchCopies({ port: 0, sortie: failing, intervalS: 2, profilesDir: "" }, ["run", "shell"], ".", 2);
    expect(bad).toEqual([
      { ok: false, kind: "error", message: "backend refused", exitCode: 1 },
      { ok: false, kind: "error", message: "backend refused", exitCode: 1 },
    ]);
    const lines = seen.map((l) => JSON.parse(l.trim().split("\n").pop() ?? "{}") as Record<string, unknown>).filter((o) => o.msg === "launch copy failed");
    expect(lines).toHaveLength(2);
    expect(lines.map((l) => l.copy).sort()).toEqual([0, 1]);
    expect(lines[0]?.kind).toBe("error");
    expect(lines[0]?.exitCode).toBe(1);
    expect(lines[0]?.rid).toBeUndefined();
    expect(String(lines[0]?.error)).toContain("backend refused");
    // A frozen injected clock logs a 0 ms duration, not elapsed wall time.
    seen.length = 0;
    await launchCopies({ port: 0, sortie: failing, intervalS: 2, profilesDir: "", now: () => 42 }, ["run", "shell"], ".", 1);
    const frozenLines = seen.map((l) => JSON.parse(l.trim().split("\n").pop() ?? "{}") as Record<string, unknown>).filter((o) => o.msg === "launch copy failed");
    expect(frozenLines).toHaveLength(1);
    expect(frozenLines[0]?.durationMs).toBe(0);
    seen.length = 0;
    const good = await launchCopies({ port: 0, sortie: join(import.meta.dir, "fixtures", "fake-sortie"), intervalS: 2, profilesDir: "" }, ["run", "shell"], ".", 2);
    expect(good).toHaveLength(2);
    expect(good.every((r) => r.ok)).toBe(true);
    const quiet = seen.map((l) => JSON.parse(l.trim().split("\n").pop() ?? "{}") as Record<string, unknown>).filter((o) => o.msg === "launch copy failed");
    expect(quiet).toHaveLength(0);
  } finally {
    process.stderr.write = orig;
  }
});

test("a missing sortie binary is a per-call result, not a throw, so every copy still reports", async () => {
  const cfg = { port: 0, sortie: "/nonexistent-sortie-manager", intervalS: 2, profilesDir: "" };
  const one = await sortieJSON(cfg, ["ls"]);
  expect(one).toEqual({ ok: false, kind: "spawn", message: expect.stringContaining("/nonexistent-sortie-manager"), exitCode: -1 });
  const results = await launchCopies(cfg, ["run", "shell"], ".", 3);
  expect(results).toEqual(Array(3).fill({ ok: false, kind: "spawn", message: expect.stringContaining("/nonexistent-sortie-manager"), exitCode: -1 }));
});

test("bounded waits for running copies and starts no new ones after a failure", async () => {
  // Copy 0 fails at once; copies 1 and 2 are held open. The batch must not settle
  // (and the held copies must not be abandoned mid-launch) until they finish, and
  // copies 3+ must never start: the caller still gets copy 0's error.
  const release: (() => void)[] = [];
  const started: number[] = [];
  let finished = 0;
  const done = bounded(6, 3, async (i) => {
    started.push(i);
    if (i === 0) throw new Error("copy 0 blew up");
    await new Promise<void>((go) => release.push(go));
    finished++;
    return i;
  });
  let settled = false;
  void done.then(
    () => (settled = true),
    () => (settled = true),
  );
  const tick = () => new Promise<void>((r) => setTimeout(r, 0));
  await tick();
  await tick();
  expect(started).toEqual([0, 1, 2]);
  expect(settled).toBe(false); // running copies are still held open
  for (const go of release) go();
  await expect(done).rejects.toThrow("copy 0 blew up");
  expect(finished).toBe(2); // both running copies settled before the batch rejected
  expect(started).toEqual([0, 1, 2]); // no copy started after the failure
});

test("bounded starts no new copy after the first failure and throws it", async () => {
  const started: number[] = [];
  await expect(
    bounded(6, 2, async (i) => {
      started.push(i);
      await new Promise((r) => setTimeout(r, i === 0 ? 1 : 30));
      if (i === 0) throw new Error("boom0");
      return i;
    }),
  ).rejects.toThrow("boom0");
  // Copy 1 was already in flight when copy 0 failed; copies 2..5 must never start.
  // The batch waits for copy 1 to settle before rejecting, but starts nothing new.
  expect(started).toEqual([0, 1]);
});

test("bounded refuses a count or parallelism that could never settle", async () => {
  for (const pair of [[3, 0], [3, Number.POSITIVE_INFINITY], [2.5, 2], [-1, 2], [3, 1.5]] as const) {
    await expect(bounded(pair[0], pair[1], async () => 1)).rejects.toThrow("must be a");
  }
  expect(await bounded(0, 4, async () => 1)).toEqual([]);
});

test("launchCopies stamps the caller's rid on every failed-copy line", async () => {
  // Create the failing binary here. Depending on an earlier test’s fail-sortie let `-t
  // "stamps"` pass on clean trees because a missing binary also fails every copy.
  const dir = join(import.meta.dir, "..", ".scratch", "copies-rid-log");
  mkdirSync(dir, { recursive: true });
  const failing = join(dir, "fail-sortie");
  writeFileSync(failing, "#!/bin/sh\nprintf 'backend refused\\n' >&2\nexit 1\n", { mode: 0o755 });
  const seen: string[] = [];
  const orig = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: unknown) => {
    seen.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  try {
    const results = await runInRequest("rid-copy-1", null, async () => launchCopies({ port: 0, sortie: failing, intervalS: 2, profilesDir: "" }, ["run", "shell"], ".", 2));
    expect(results).toEqual(Array(2).fill({ ok: false, kind: "error", message: "backend refused", exitCode: 1 }));
    const lines = seen.map((l) => JSON.parse(l.trim().split("\n").pop() ?? "{}") as Record<string, unknown>).filter((o) => o.msg === "launch copy failed");
    expect(lines).toHaveLength(2);
    expect(lines.map((l) => l.rid)).toEqual(["rid-copy-1", "rid-copy-1"]);
    expect(lines.map((l) => l.copy).sort()).toEqual([0, 1]);
    expect(lines.map((l) => [l.kind, l.exitCode, l.cmd])).toEqual(Array(2).fill(["error", 1, "run"]));
    expect(lines.map((l) => String(l.error).includes("backend refused"))).toEqual([true, true]);
    // Counting comes from the ALS-bound registry, not a passed-in sink.
    const reg = new Registry();
    await runInRequest("rid-count", reg, async () => {
      await launchCopies({ port: 0, sortie: failing, intervalS: 2, profilesDir: "" }, ["run", "shell"], ".", 2);
    });
    enterRequest("", null);
    const mlines: string[] = [];
    reg.renderInto(mlines);
    expect(mlines.join("\n")).toContain('sortie_manager_sortie_commands_total{cmd="run",outcome="error"} 2');
  } finally {
    process.stderr.write = orig;
  }
});
