import { expect, test } from "bun:test";
import { collectOutput } from "../src/spawn.ts";
import { browserClocks } from "../web/time.ts";

test("collectOutput fires its timeout off the injected timers, never the real clock", async () => {
  // A proc whose pipes stay held open; the fake timers are the only thing that
  // can finish the collect (timeout, then the two grace settles), so a fake
  // timer queue drives it. `exited` resolves only when `kill` runs, like a real
  // child the group kill terminates (`collectOutput` awaits `exited` too).
  const held = () => new ReadableStream<Uint8Array>({ start() {} });
  let exit!: (code: number) => void;
  const exited = new Promise<number>((res) => (exit = res));
  const proc = {
    pid: 999998,
    kill: () => { exit(137); },
    stdout: held(),
    stderr: held(),
    exited,
    exitCode: null as number | null,
  } as unknown as Parameters<typeof collectOutput>[0];

  type Timer = { at: number; fn: () => void; cleared: boolean };
  const timers: Timer[] = [];
  let now = 0;
  const fake = {
    setTimeout: (fn: () => void, ms: number) => {
      const t: Timer = { at: now + ms, fn, cleared: false };
      timers.push(t);
      return t as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimeout: (timer: ReturnType<typeof setTimeout>) => { (timer as unknown as Timer).cleared = true; },
  };
  const advance = (ms: number) => {
    now += ms;
    for (const t of [...timers].sort((a, b) => a.at - b.at)) {
      if (!t.cleared && t.at <= now) { t.cleared = true; t.fn(); }
    }
  };

  const pending = collectOutput(proc, { timeoutMs: 100, maxBytes: 1024, timers: fake });
  advance(100); // timeout fires: kill (exited resolves) + grace scheduled
  await Promise.resolve(); // let the exited continuation schedule its grace
  advance(1_000); // first grace fires (pipes still open): kill again + second grace
  advance(1_000); // second grace settles with what was kept (nothing)
  const result = await pending;
  expect(result.timedOut).toBe(true);
  expect(result.out).toBe("");
  expect(result.err).toBe("");
});

test("browserClocks production pair reads the real clocks", () => {
  expect(Number.isFinite(browserClocks.wall())).toBe(true);
  expect(Number.isFinite(browserClocks.mono())).toBe(true);
});
