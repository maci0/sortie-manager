import { expect, test } from "bun:test";
import { GROUP_SPAWN, collectOutput, drainStderr, killGroup } from "../src/spawn.ts";
import { bounded } from "../src/concurrency.ts";

const sh = (script: string) =>
  Bun.spawn(["sh", "-c", script], { stdin: "ignore", stdout: "pipe", stderr: "pipe", ...GROUP_SPAWN });

test("bounded validates count and parallel instead of hanging or running unbounded", async () => {
  await expect(bounded(-1, 1, async (): Promise<number> => 0)).rejects.toThrow("count must be a non-negative integer");
  await expect(bounded(1.5, 1, async (): Promise<number> => 0)).rejects.toThrow("count must be a non-negative integer");
  await expect(bounded(1, 0, async (): Promise<number> => 0)).rejects.toThrow("parallel must be a positive integer");
  await expect(bounded(1, Infinity, async (): Promise<number> => 0)).rejects.toThrow("parallel must be a positive integer");
  expect(await bounded(0, 4, async (): Promise<number> => 1)).toEqual([]);
});

test("bounded caps concurrency, keeps index order, and starts no new item after the first failure", async () => {
  let live = 0;
  let peak = 0;
  const ordered = await bounded(6, 2, async (i) => {
    live++;
    peak = Math.max(peak, live);
    await Bun.sleep(i === 0 ? 30 : 1);
    live--;
    return i * 10;
  });
  expect(ordered).toEqual([0, 10, 20, 30, 40, 50]);
  expect(peak).toBe(2);
  const started: number[] = [];
  await expect(
    bounded(6, 1, async (i) => {
      started.push(i);
      if (i === 1) throw new Error("boom");
      return i;
    }),
  ).rejects.toThrow("boom");
  expect(started).toEqual([0, 1]);
});

test("collectOutput arms a deadline past the 32-bit timer ceiling in chunks, not as a 1 ms clamp", async () => {
  // Regression pin: one `setTimeout` past 2^31-1 ms is clamped by the runtime to 1 ms, so a
  // 3e9 ms deadline timed out a healthy child before its echo (timedOut, empty out).
  const r = await collectOutput(sh("echo done"), { timeoutMs: 3_000_000_000, maxBytes: 1024 });
  expect(r.out).toBe("done\n");
  expect(r.timedOut).toBe(false);
});

test("collectOutput returns both streams and the exit code", async () => {
  const r = await collectOutput(sh("echo out; echo err 1>&2; exit 3"), { timeoutMs: 5_000, maxBytes: 1 << 20 });
  expect(r).toEqual({ out: "out\n", err: "err\n", code: 3, timedOut: false });
});

test("collectOutput caps kept bytes but drains the rest", async () => {
  const r = await collectOutput(sh("yes ABCDEFGH | head -c 200000"), { timeoutMs: 5_000, maxBytes: 1024 });
  expect(r.out.length).toBe(1024);
  expect(r.code).toBe(0);
});

test("collectOutput cap inside a multi-byte sequence drops it whole, no manufactured U+FFFD", async () => {
  // printf emits raw UTF-8 bytes: 10 x's, then five 2-byte é. A byte cap of 11 lands
  // inside the first é; the cut sequence is dropped, not decoded as a replacement char.
  const r = await collectOutput(sh("printf 'xxxxxxxxxx\\303\\251\\303\\251\\303\\251\\303\\251\\303\\251'"), { timeoutMs: 5_000, maxBytes: 11 });
  expect(r.out).toBe("x".repeat(10));
  // An astral character (4-byte emoji sequence) cut by the cap drops the same way.
  const e = await collectOutput(sh("printf 'xxxx\\360\\237\\230\\200\\360\\237\\230\\200'"), { timeoutMs: 5_000, maxBytes: 6 });
  expect(e.out).toBe("xxxx");
  // Below the cap the same bytes decode intact.
  const full = await collectOutput(sh("printf '\\303\\251\\303\\251\\303\\251'"), { timeoutMs: 5_000, maxBytes: 1024 });
  expect(full.out).toBe("ééé");
});

test("collectOutput settles when a grandchild holds the pipes past the child's exit", async () => {
  const t0 = Date.now();
  const r = await collectOutput(sh("(sleep 30) & echo MAIN; exit 5"), { timeoutMs: 60_000, maxBytes: 1 << 20 });
  expect(r.out).toBe("MAIN\n");
  expect(r.code).toBe(5);
  expect(r.timedOut).toBe(false);
  expect(Date.now() - t0).toBeLessThan(5_000); // the grace, not the grandchild's lifetime
});

test("collectOutput kills the whole group at the deadline", async () => {
  const t0 = Date.now();
  const r = await collectOutput(sh("(sleep 30) & echo MAIN; sleep 30"), { timeoutMs: 300, maxBytes: 1 << 20 });
  expect(r.timedOut).toBe(true);
  expect(r.out).toBe("MAIN\n");
  expect(Date.now() - t0).toBeLessThan(5_000);
});

test("collectOutput keeps read output when a detached grandchild holds the pipes past the grace", async () => {
  // A grandchild outside the child's process group, so the group kill cannot
  // close its pipe: the grace expiry must settle with what was read, not
  // discard it (the old settle returned empty strings here). setsid(1) does
  // this on Linux but macOS has no setsid command, so go through perl (POSIX
  // setsid) when it is there, else skip: the macOS host claim needs this test
  // to pass there too, not to fail on a missing util-linux binary.
  if (!Bun.which("setsid") && !Bun.which("perl")) {
    console.error("SKIP collectOutput grandchild: neither setsid nor perl on PATH (pinned on the Linux CI leg)");
    return;
  }
  const detach = (cmd: string) =>
    Bun.which("setsid") ? `setsid ${cmd} &` : `perl -MPOSIX -e 'POSIX::setsid(); exec @ARGV' -- ${cmd.split(" ")[0]} ${cmd.split(" ").slice(1).join(" ")} &`;
  const t0 = Date.now();
  const r = await collectOutput(sh(`${detach("sh -c 'sleep 30'")} echo MAIN; echo oops 1>&2; exit 5`), { timeoutMs: 60_000, maxBytes: 1 << 20 });
  expect(r.out).toBe("MAIN\n");
  expect(r.err).toBe("oops\n");
  expect(r.code).toBe(5);
  expect(r.timedOut).toBe(false);
  expect(Date.now() - t0).toBeLessThan(5_000);
});

test("killGroup on an already-exited child does not throw", async () => {
  const p = sh("exit 0");
  await p.exited;
  expect(() => killGroup(p)).not.toThrow();
  // Both fallbacks tolerate a dead child: the group kill fails (ESRCH) and the
  // lone-child kill must also be swallowed, never rethrown to a timer.
  const dead = {
    pid: 4194304,
    kill: () => {
      throw new Error("already dead");
    },
  };
  expect(() => killGroup(dead)).not.toThrow();
});

test("killGroup actually kills a live child's whole group", async () => {
  // The not.toThrow() above passes even if killGroup does nothing; this pins
  // the observable effect: a sleeping child dies by SIGKILL promptly.
  const p = sh("sleep 30");
  const t0 = Date.now();
  killGroup(p);
  const code = await p.exited;
  expect(Date.now() - t0).toBeLessThan(5_000);
  expect(code).toBe(137); // 128 + SIGKILL(9): the group was signalled, not left running
  expect((p as unknown as { signalCode?: string }).signalCode).toBe("SIGKILL");
});

test("collectOutput releases its pipe readers when the grace settles without them", async () => {
  // A grandchild holding the pipes past the child's exit: the grace kill settles
  // the collect, and the readers must not stay locked pending on those pipes.
  const proc = sh("(sleep 30) & echo MAIN; exit 5");
  const r = await collectOutput(proc, { timeoutMs: 60_000, maxBytes: 1 << 20 });
  expect(r.out).toBe("MAIN\n");
  expect(r.code).toBe(5);
  await new Promise((done) => setTimeout(done, 50));
  expect(proc.stdout.locked).toBe(false);
  expect(proc.stderr.locked).toBe(false);
});

test("drainStderr flushes a sequence truncated at EOF as U+FFFD instead of dropping it", async () => {
  // The streaming decode holds an incomplete sequence for a next chunk; a child that
  // dies mid-character never sends one, so the held bytes must flush on EOF like
  // collectOutput's truncated tail, not vanish from the stderr tail.
  const proc = sh("printf 'tail \\303' >&2");
  const drained = drainStderr(proc.stderr, () => true, () => {});
  await proc.exited;
  for (let i = 0; i < 200 && !drained.text().includes("tail"); i++) await Bun.sleep(5);
  expect(drained.text()).toBe("tail �");
  drained.cancel();
});
