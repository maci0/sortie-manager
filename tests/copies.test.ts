import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { copyCount, detachedArgv, launchCopy } from "../src/copies.ts";
// The production fan-out is Provisioning (src/provisioning.ts, server.ts);
// these tests drive launchCopy directly as that queue does.
const launchCopies = async (cfg: Parameters<typeof launchCopy>[0], argv: string[], cwd: string, count: number) => bounded(count, 4, (i) => launchCopy(cfg, argv, cwd, i));
import { bounded } from "../src/concurrency.ts";
import { sortieJSON } from "../src/sortie.ts";
import { enterRequest, runInRequest } from "../src/requestctx.ts";
import { Registry } from "../src/registry.ts";
import { captureStderr } from "./fixtures/capture-stderr.ts";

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
    expect(() => copyCount(bad)).toThrow("Machines must be a whole number from 1 to 20");
  }
});

test("launchCopies passes --detach as the second argv element (after run/up) to every copy", async () => {
  const dir = join(import.meta.dir, "..", ".scratch", "copies-argv");
  mkdirSync(dir, { recursive: true });
  const log = join(dir, "calls.log");
  writeFileSync(log, "");
  const wrapper = join(dir, "fake-sortie");
  writeFileSync(wrapper, `#!/bin/sh\necho "$@" >> "${log}"\nexec "${join(import.meta.dir, "fixtures", "fake-sortie")}" "$@"\n`, { mode: 0o755 });
  const cfg = { sortie: wrapper };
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
  const { lines: seen, restore: restoreStderr } = captureStderr();
  try {
    const bad = await launchCopies({ sortie: failing }, ["run", "shell"], ".", 2);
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
    await launchCopies({ sortie: failing, now: () => 42 }, ["run", "shell"], ".", 1);
    const frozenLines = seen.map((l) => JSON.parse(l.trim().split("\n").pop() ?? "{}") as Record<string, unknown>).filter((o) => o.msg === "launch copy failed");
    expect(frozenLines).toHaveLength(1);
    expect(frozenLines[0]?.durationMs).toBe(0);
    seen.length = 0;
    const good = await launchCopies({ sortie: join(import.meta.dir, "fixtures", "fake-sortie") }, ["run", "shell"], ".", 2);
    expect(good).toHaveLength(2);
    expect(good.every((r) => r.ok)).toBe(true);
    const quiet = seen.map((l) => JSON.parse(l.trim().split("\n").pop() ?? "{}") as Record<string, unknown>).filter((o) => o.msg === "launch copy failed");
    expect(quiet).toHaveLength(0);
  } finally {
    restoreStderr();
  }
});

test("a missing sortie binary is a per-call result, not a throw, so every copy still reports", async () => {
  const cfg = { sortie: "/nonexistent-sortie-manager" };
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
  const { lines: seen, restore: restoreStderr } = captureStderr();
  try {
    const results = await runInRequest("rid-copy-1", null, async () => launchCopies({ sortie: failing }, ["run", "shell"], ".", 2));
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
      await launchCopies({ sortie: failing }, ["run", "shell"], ".", 2);
    });
    enterRequest("", null);
    const mlines: string[] = [];
    reg.renderInto(mlines);
    expect(mlines.join("\n")).toContain('sortie_manager_sortie_commands_total{cmd="run",outcome="error"} 2');
  } finally {
    restoreStderr();
  }
});

test("a failed copy's log line masks a credential whose name its cut drops", async () => {
  const dir = join(import.meta.dir, "..", ".scratch", "copies-cut");
  mkdirSync(dir, { recursive: true });
  const { lines, restore } = captureStderr();
  try {
    // The name sits just ahead of the logged 1000 characters, then on the line before the logged one.
    for (const [i, message] of [`ssh --token hunter2secret-value ${"y".repeat(980)}`, `ssh --token\nhunter2secret-value yyyy`].entries()) {
      const sortie = join(dir, `sortie-${i}`);
      writeFileSync(`${sortie}.txt`, JSON.stringify({ error: { kind: "remote", message } }));
      writeFileSync(sortie, '#!/bin/sh\ncat "$0.txt" >&2; exit 1\n', { mode: 0o755 });
      expect((await launchCopy({ sortie }, ["run", "shell"], dir, i)).ok).toBe(false);
    }
  } finally {
    restore();
  }
  expect(lines).toHaveLength(2);
  for (const line of lines) {
    expect(line).toContain("yyyy");
    expect(line).not.toContain("secret-value");
  }
});

test("a failed launch keeps sortie's reason after a long provider log", async () => {
  const dir = join(import.meta.dir, "..", ".scratch", "copies-provider-log");
  mkdirSync(dir, { recursive: true });
  const sortie = join(dir, "sortie");
  // sortie relays up to 256 KiB of a provider's log, a prefix on each line, before its error object.
  const log = `==> provider-lab: ${"p".repeat(80)}\n`.repeat(3_000);
  writeFileSync(`${sortie}.txt`, `${log}${JSON.stringify({ error: { kind: "internal", message: "provision failed: quota exceeded" } })}\n`);
  writeFileSync(sortie, '#!/bin/sh\ncat "$0.txt" >&2; exit 1\n', { mode: 0o755 });
  const { restore } = captureStderr();
  try {
    expect(await launchCopy({ sortie }, ["run", "shell"], dir, 0, { signal: new AbortController().signal, timeoutMs: 20_000 }))
      .toEqual({ ok: false, kind: "internal", message: "provision failed: quota exceeded", exitCode: 1 });
  } finally {
    restore();
  }
});
