import { expect, test } from "bun:test";
import { collectOutput } from "../src/spawn.ts";
import { browserClocks } from "../web/time.ts";
import { fakeTimers } from "./fixtures/fake-timers.ts";
import { until } from "./fixtures/until.ts";

test("collectOutput times out on the injected timers", async () => {
  // The pipes stay open, so only the fake timers can end the call: the timeout,
  // then two grace periods. `exited` resolves when `kill` runs, as for a real
  // child that the group kill ends.
  const held = () => new ReadableStream<Uint8Array>({ start() {} });
  let exit!: (code: number) => void;
  const exited = new Promise<number>((res) => (exit = res));
  const proc = {
    pid: 4194304, // past every real pid, so a group kill reaches nobody
    kill: () => { exit(137); },
    stdout: held(),
    stderr: held(),
    exited,
    exitCode: null as number | null,
  } as unknown as Parameters<typeof collectOutput>[0];

  const fake = fakeTimers();
  const { advance } = fake;

  const pending = collectOutput(proc, { timeoutMs: 100, maxBytes: 1024, timers: fake });
  advance(100); // the timeout: kill (exited resolves), and the grace starts
  await Promise.resolve(); // lets the code behind `exited` start its grace
  advance(1_000); // the first grace ends with the pipes open: kill again, and a second grace
  advance(1_000); // the second grace ends the call with what was kept (nothing)
  const result = await pending;
  expect(result.timedOut).toBe(true);
  expect(result.out).toBe("");
  expect(result.err).toBe("");
});

test("collectOutput settles after the deadline's grace when the child never exits", async () => {
  // A child that no kill ends (in uninterruptible sleep, or with another uid through a setuid
  // wrapper) never resolves `exited`, and the call kept its probe slot for good. Tested with
  // the pipes open and closed.
  for (const open of [true, false]) {
    let kills = 0;
    const stream = (text: string) => new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new TextEncoder().encode(text)); if (!open) c.close(); } });
    const proc = {
      pid: 4194304, // past every real pid, so a group kill reaches nobody
      kill: () => { kills++; },
      stdout: stream("partial"),
      stderr: stream("why"),
      exited: new Promise<number>(() => {}),
      exitCode: null,
    } as unknown as Parameters<typeof collectOutput>[0];
    const fake = fakeTimers();
    const pending = collectOutput(proc, { timeoutMs: 100, maxBytes: 1024, timers: fake });
    await Bun.sleep(0); // lets the readers take the queued chunk
    fake.advance(100);
    fake.advance(1_000);
    fake.advance(1_000);
    const r = await Promise.race([pending, Bun.sleep(2_000).then(() => "hung" as const)]);
    expect(r, `pipes open: ${open}`).toEqual({ out: "partial", err: "why", code: -1, timedOut: true });
    expect(kills).toBeGreaterThan(0);
    expect(fake.timers.every((t) => t.cleared)).toBe(true);
  }
});

test("browserClocks reads the real clocks by default", () => {
  expect(Number.isFinite(browserClocks.wall())).toBe(true);
  expect(Number.isFinite(browserClocks.mono())).toBe(true);
});

test("sortieJSON times out on the timers of its config", async () => {
  // A sortie that never answers and holds its pipes, so only the injected
  // timers can end the call. sortieJSON must pass cfg.timers on to
  // collectOutput, or the call waits in real time.
  const { mkdtempSync, chmodSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { sortieJSON } = await import("../src/sortie.ts");
  const dir = mkdtempSync(join(tmpdir(), "dst-hung-sortie-"));
  const bin = join(dir, "hung-sortie");
  writeFileSync(bin, "#!/bin/sh\nsleep 30\n");
  chmodSync(bin, 0o755);
  const fake = fakeTimers();
  const { timers, advance } = fake;
  const pending = sortieJSON({ sortie: bin, timers: fake, now: fake.now }, ["ls"], undefined, { timeoutMs: 100 });
  // The spawn must have armed its timeout before the time moves.
  await until(() => timers.length > 0);
  expect(timers.length).toBeGreaterThan(0);
  advance(100);
  await Promise.resolve();
  advance(1_000);
  await Promise.resolve();
  advance(1_000);
  const r = await pending;
  expect(r.ok).toBe(false);
  if (!r.ok) {
    expect(r.kind).toBe("error");
    expect(r.message).toContain("timed out after 100 ms");
  }
});
