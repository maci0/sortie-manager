import { expect, test } from "bun:test";
import { GROUP_SPAWN, collectOutput } from "../src/spawn.ts";

const sh = (script: string) =>
  Bun.spawn(["sh", "-c", script], { stdin: "ignore", stdout: "pipe", stderr: "pipe", ...GROUP_SPAWN });

test("collectOutput returns both streams and the exit code", async () => {
  const r = await collectOutput(sh("echo out; echo err 1>&2; exit 3"), { timeoutMs: 5_000, maxBytes: 1 << 20 });
  expect(r).toEqual({ out: "out\n", err: "err\n", code: 3, timedOut: false });
});

test("collectOutput caps kept bytes but drains the rest", async () => {
  const r = await collectOutput(sh("yes ABCDEFGH | head -c 200000"), { timeoutMs: 5_000, maxBytes: 1024 });
  expect(r.out.length).toBe(1024);
  expect(r.code).toBe(0);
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
