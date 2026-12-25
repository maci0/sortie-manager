import { expect, test } from "bun:test";
import { cancelReader, endStdin, GROUP_SPAWN, collectOutput, drainStderr, killGroup, releaseReader, STDERR_KEEP } from "../src/spawn.ts";
import { everyMs, type CollectTimers } from "../src/timers.ts";
import { bounded } from "../src/concurrency.ts";
import { REDACT_MARGIN } from "../src/redact.ts";
import { fakeTimers } from "./fixtures/fake-timers.ts";

const sh = (script: string) =>
  Bun.spawn(["sh", "-c", script], { stdin: "ignore", stdout: "pipe", stderr: "pipe", ...GROUP_SPAWN });

test("endStdin ends the pipe once and accepts one that is already closed", () => {
  // Terminals and desktops call it for a child that may have exited already; an
  // error here would hide that exit.
  let ends = 0;
  endStdin({ stdin: { end: () => { ends++; } } });
  expect(ends).toBe(1);
  expect(() => endStdin({ stdin: { end: () => { throw new Error("EPIPE: stdin closed"); } } })).not.toThrow();
});

test("cancelReader releases the lock even when the cancel rejects, naming the cause", async () => {
  // With the lock still held after a failed cancel, the stream stayed pinned
  // for its life. The caller's handler gets the rejection.
  let released = 0;
  const named: unknown[] = [];
  cancelReader({ cancel: () => Promise.reject(new Error("cancel-boom")), releaseLock: () => { released++; } }, (e) => { named.push(e); });
  await Bun.sleep(0);
  expect(released).toBe(1);
  expect(named).toHaveLength(1);
  expect((named[0] as Error).message).toBe("cancel-boom");
  let releasedOk = 0;
  cancelReader({ cancel: () => Promise.resolve(), releaseLock: () => { releasedOk++; } });
  await Bun.sleep(0);
  expect(releasedOk).toBe(1);
  // releaseReader is called without a check, so a second call must not throw.
  let rel = 0;
  const throwing = { releaseLock: () => { rel++; throw new Error("already released"); } };
  expect(() => releaseReader(throwing)).not.toThrow();
  expect(rel).toBe(1);
  let rel2 = 0;
  releaseReader({ releaseLock: () => { rel2++; } });
  expect(rel2).toBe(1);
});

test("everyMs repeats and stops on the timers it was given", () => {
  // It keeps the components claim alive (src/server.ts). Injected timers may
  // have no setInterval and must repeat all the same. An interval must be
  // cleared with clearInterval: clearTimeout would leave it running.
  type Timer = { at: number; fn: () => void; cleared: boolean };
  const makeFake = (withInterval: boolean) => {
    const timers: Timer[] = [];
    let now = 0;
    const fake: CollectTimers & { timers: Timer[]; advance: (ms: number) => void; clearedBy: string[] } = {
      timers,
      clearedBy: [],
      setTimeout: (fn, ms) => { const t: Timer = { at: now + ms, fn, cleared: false }; timers.push(t); return t as unknown as ReturnType<typeof setTimeout>; },
      clearTimeout: (timer) => { fake.clearedBy.push("timeout"); (timer as unknown as Timer).cleared = true; },
      advance: (ms) => {
        now += ms;
        for (const t of [...timers].sort((a, b) => a.at - b.at)) if (!t.cleared && t.at <= now) { t.cleared = true; t.fn(); }
      },
    };
    if (withInterval) {
      fake.setInterval = (fn, ms) => { const t: Timer = { at: now + ms, fn, cleared: false }; timers.push(t); return t as unknown as ReturnType<typeof setInterval>; };
      fake.clearInterval = (timer) => { fake.clearedBy.push("interval"); (timer as unknown as Timer).cleared = true; };
    }
    return fake;
  };
  // With setTimeout alone it arms itself again after each tick.
  const timeoutOnly = makeFake(false);
  let ticks = 0;
  const stopTimeout = everyMs(timeoutOnly, () => { ticks++; }, 100);
  timeoutOnly.advance(100);
  expect(ticks).toBe(1);
  timeoutOnly.advance(100);
  expect(ticks).toBe(2);
  stopTimeout();
  expect(timeoutOnly.clearedBy).toEqual(["timeout"]);
  timeoutOnly.advance(500);
  expect(ticks).toBe(2);
  // Stopped from inside the tick, it must not arm again.
  const selfStop = makeFake(false);
  let selfTicks = 0;
  let stopSelf: () => void = () => {};
  stopSelf = everyMs(selfStop, () => { selfTicks++; stopSelf(); }, 100);
  selfStop.advance(100);
  selfStop.advance(500);
  expect(selfTicks).toBe(1);
  // With setInterval there is one interval, cleared with clearInterval.
  const interval = makeFake(true);
  let intervalTicks = 0;
  const stopInterval = everyMs(interval, () => { intervalTicks++; }, 100);
  expect(interval.timers).toHaveLength(1);
  interval.advance(100);
  expect(intervalTicks).toBe(1);
  stopInterval();
  expect(interval.clearedBy).toEqual(["interval"]);
});

test("everyMs refuses a delay that the runtime would turn into 1 ms", () => {
  // Bun and Node turn a delay past MAX_TIMER_MS, NaN or a negative number into 1
  // ms, and `fn` would run every millisecond.
  const fake: CollectTimers = { setTimeout: () => 0 as unknown as ReturnType<typeof setTimeout>, clearTimeout: () => {} };
  for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2_147_483_648]) {
    expect(() => everyMs(fake, () => {}, bad), String(bad)).toThrow("interval must be a positive integer");
  }
});

test("collectOutput does not time out a healthy child for a NaN or negative deadline", async () => {
  // `Math.min(NaN, MAX_TIMER_MS)` is NaN, and a negative delay fires at once. With
  // such a deadline the call ends when the child exits.
  for (const bad of [Number.NaN, -5]) {
    const r = await collectOutput(sh("echo done"), { timeoutMs: bad, maxBytes: 1024 });
    expect(r.out, String(bad)).toBe("done\n");
    expect(r.timedOut, String(bad)).toBe(false);
  }
});

test("bounded refuses a count or a limit that is no count", async () => {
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

test("collectOutput keeps a deadline past the 32-bit limit of timers", async () => {
  // The runtime turns a setTimeout past 2^31-1 ms into 1 ms, which timed out a healthy
  // child before its echo. Such a deadline is armed in parts.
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

test("collectOutput drops a character that its cap cuts", async () => {
  // Ten x and five é of two bytes each: a cap of 11 lands inside the first é, which
  // must not become a U+FFFD.
  const r = await collectOutput(sh("printf 'xxxxxxxxxx\\303\\251\\303\\251\\303\\251\\303\\251\\303\\251'"), { timeoutMs: 5_000, maxBytes: 11 });
  expect(r.out).toBe("x".repeat(10));
  // An emoji of four bytes too.
  const e = await collectOutput(sh("printf 'xxxx\\360\\237\\230\\200\\360\\237\\230\\200'"), { timeoutMs: 5_000, maxBytes: 6 });
  expect(e.out).toBe("xxxx");
  // With a cap that fits, the same bytes come out whole.
  const full = await collectOutput(sh("printf '\\303\\251\\303\\251\\303\\251'"), { timeoutMs: 5_000, maxBytes: 1024 });
  expect(full.out).toBe("ééé");
  // Split UTF-8 bytes across chunks decode cleanly; an incomplete sequence at EOF becomes U+FFFD.
  const split = new ReadableStream<Uint8Array<ArrayBuffer>>({
    start(c) {
      c.enqueue(new Uint8Array([0x61, 0xf0, 0x9f]));
      c.enqueue(new Uint8Array([0x98, 0x80, 0x62]));
      c.close();
    },
  });
  const s = await collectOutput({ pid: 0, kill: () => {}, stdout: split, stderr: new ReadableStream({ start(c) { c.close(); } }), exited: Promise.resolve(0), exitCode: 0 }, { timeoutMs: 5_000, maxBytes: 1024 });
  expect(s.out).toBe("a😀b");
  const trunc = new ReadableStream<Uint8Array<ArrayBuffer>>({
    start(c) {
      c.enqueue(new Uint8Array([0x61, 0xc3]));
      c.close();
    },
  });
  const t = await collectOutput({ pid: 0, kill: () => {}, stdout: trunc, stderr: new ReadableStream({ start(c) { c.close(); } }), exited: Promise.resolve(0), exitCode: 0 }, { timeoutMs: 5_000, maxBytes: 1024 });
  expect(t.out).toBe("a\uFFFD");
});

test("collectOutput settles when a grandchild holds the pipes past the child's exit", async () => {
  const t0 = Date.now();
  const r = await collectOutput(sh("(sleep 30) & echo MAIN; exit 5"), { timeoutMs: 60_000, maxBytes: 1 << 20 });
  expect(r.out).toBe("MAIN\n");
  expect(r.code).toBe(5);
  expect(r.timedOut).toBe(false);
  expect(Date.now() - t0).toBeLessThan(20_000); // the grace, not the life of the grandchild
});

test("collectOutput kills the whole group at the deadline", async () => {
  // Simulated timers, so the deadline comes once the child has printed, however long the shell took to start.
  // No grace timer fires either: only the end of both sleeps closes the pipes and settles the call.
  // MAIN comes after both forks: macOS lets a process that is being forked miss the group kill.
  const p = sh("sleep 90 & sleep 90 & echo MAIN; wait");
  let printed!: () => void;
  const print = new Promise<void>((done) => (printed = done));
  const stdout = p.stdout.pipeThrough(new TransformStream<Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>>({ transform(chunk, out) { out.enqueue(chunk); printed(); } }));
  const fake = fakeTimers();
  const pending = collectOutput({ pid: p.pid, kill: (signal) => p.kill(signal), stdout, stderr: p.stderr, exited: p.exited, get exitCode() { return p.exitCode; } }, { timeoutMs: 300, maxBytes: 1 << 20, timers: fake });
  await print;
  fake.advance(300);
  const r = await pending;
  expect(r.timedOut).toBe(true);
  expect(r.out).toBe("MAIN\n");
  expect(fake.now()).toBe(300);
});

test("collectOutput keeps read output when a detached grandchild holds the pipes past the grace", async () => {
  // The grandchild has left the process group, so the group kill does not close
  // its pipe. When the grace ends, what was read must come back (it was an
  // empty string). Linux has setsid(1), macOS does not, so perl's setsid is
  // used; without perl the test is skipped.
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
  expect(Date.now() - t0).toBeLessThan(20_000);
});

test("killGroup on an already-exited child does not throw", async () => {
  const p = sh("exit 0");
  await p.exited;
  expect(() => killGroup(p)).not.toThrow();
  // The kill of the group fails with ESRCH and so does the kill of the child;
  // neither may throw into a timer.
  const dead = {
    pid: 4194304,
    kill: () => {
      throw new Error("already dead");
    },
  };
  expect(() => killGroup(dead)).not.toThrow();
});

test("killGroup kills a live child", async () => {
  // The test above would pass if killGroup did nothing.
  const p = sh("sleep 30");
  const t0 = Date.now();
  killGroup(p);
  const code = await p.exited;
  expect(Date.now() - t0).toBeLessThan(20_000);
  expect(code).toBe(137); // 128 + SIGKILL (9)
  expect((p as unknown as { signalCode?: string }).signalCode).toBe("SIGKILL");
});

test("collectOutput releases its readers when the grace ends before the pipes close", async () => {
  // A grandchild holds the pipes after the child has exited; the readers must
  // not stay locked on them.
  const proc = sh("(sleep 30) & echo MAIN; exit 5");
  const r = await collectOutput(proc, { timeoutMs: 60_000, maxBytes: 1 << 20 });
  expect(r.out).toBe("MAIN\n");
  expect(r.code).toBe(5);
  await new Promise((done) => setTimeout(done, 50));
  expect(proc.stdout.locked).toBe(false);
  expect(proc.stderr.locked).toBe(false);
});

test("drainStderr shows a character cut off at the end of the stream as U+FFFD", async () => {
  // The decoder holds an incomplete sequence for the next chunk. A child that dies
  // in the middle of a character sends none, so the held bytes come out at the end,
  // as in collectOutput.
  const proc = sh("printf 'tail \\303' >&2");
  const drained = drainStderr(proc.stderr, () => true, () => {});
  await proc.exited;
  for (let i = 0; i < 200 && drained.text() !== "tail �"; i++) await Bun.sleep(5);
  expect(drained.text()).toBe("tail �");
  drained.cancel();
});

/** A stderr pipe fed by hand: `push` resolves when the drain has read the chunk. */
function fedStderr(): { drained: ReturnType<typeof drainStderr>; push(text: string): Promise<void>; end(): Promise<void> } {
  let ctl!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({ start(c) { ctl = c; } });
  const settle = () => new Promise<void>((done) => setTimeout(done, 1));
  return {
    drained: drainStderr(stream, () => true, () => {}),
    push: (text) => { ctl.enqueue(new TextEncoder().encode(text)); return settle(); },
    end: () => { ctl.close(); return settle(); },
  };
}

test("drainStderr hides a value whose name its cut drops", async () => {
  // The kept tail starts right after the flag, so a caller could not tell the value from other
  // text.
  const fed = fedStderr();
  await fed.push(`ssh failed --token hunter2secret ${"x".repeat(STDERR_KEEP)}`.slice(0, "ssh failed --token ".length + STDERR_KEEP));
  await fed.end();
  expect(fed.drained.text()).toStartWith("en [redacted] xxx");
  // Also when the value is longer than everything that is held.
  const long = fedStderr();
  await long.push("run --token ");
  for (let i = 0; i < 10; i++) await long.push("hunter2".repeat(1000));
  expect(long.drained.text()).toBe("");
  await long.push(" refused\n");
  await long.end();
  expect(long.drained.text()).toBe(" refused\n");
});

test("drainStderr hides a value whose name it dropped when little but escape sequences follows", async () => {
  // Without the escape sequences the held text is short, but its start is lost all the same: it
  // must not pass for the whole text.
  for (let at = 0; at <= 24; at++) {
    const fed = fedStderr();
    await fed.push(`run \x1b[36m--token\x1b[0m hunter2secret${"\x1b[0m".repeat(6000)}`.slice(0, STDERR_KEEP + REDACT_MARGIN + at));
    await fed.push("\nfatal: refused\n");
    await fed.end();
    expect(fed.drained.text(), `${at} more`).toBe("\nfatal: refused\n");
  }
});

test("drainStderr hides a value split across chunks, also while the rest is still to come", async () => {
  for (const [shape, clean] of [
    ["--token hunter2secret rest", "--token [redacted] rest"],
    ["clone https://me:hunter2secret@host/x failed", "clone https://me:[redacted]@host/x failed"],
    ['--password "correct hunter2 secret" rest', "--password [redacted] rest"],
    [`remote: ghp_${"hunter2".repeat(5)} rejected`, "remote: [redacted] rejected"],
    ["\x1b[36mtoken\x1b[0m=\x1b[1mhunter2secret\x1b[0m rest", "token=[redacted] rest"],
    ["\x1b]0;a title\x07--token\x1b(B\x1b[m hunter2secret rest", "--token [redacted] rest"],
  ] as const) {
    for (let at = 1; at < shape.length; at++) {
      const fed = fedStderr();
      await fed.push(shape.slice(0, at));
      expect(fed.drained.text(), `${shape} split at ${at}`).not.toMatch(/hunt|secret|\[\d/);
      expect(fed.drained.text(), `${shape} split at ${at}`).not.toContain("\x1b"); // and no half escape sequence
      await fed.push(shape.slice(at));
      await fed.end();
      expect(fed.drained.text(), `${shape} split at ${at}`).toBe(clean);
    }
  }
});

test("drainStderr leaves out the unfinished word of a stream that was cancelled or still runs", async () => {
  const fed = fedStderr();
  await fed.push("dial failed\nclone https://me:hunter2");
  expect(fed.drained.text()).toBe("dial failed\nclone ");
  fed.drained.cancel();
  await new Promise((done) => setTimeout(done, 1));
  expect(fed.drained.text()).toBe("dial failed\nclone ");
});
