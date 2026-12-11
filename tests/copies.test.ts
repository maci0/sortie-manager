import { expect, test } from "bun:test";
import { bounded, launchCopies } from "../src/copies.ts";
import { sortieJSON } from "../src/sortie.ts";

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

test("a missing sortie binary is a per-call result, not a throw, so every copy still reports", async () => {
  const cfg = { port: 0, sortie: "/nonexistent-sortie-manager", intervalS: 2, profilesDir: "" };
  const one = await sortieJSON(cfg, ["ls"]);
  expect(one).toMatchObject({ ok: false, kind: "spawn", exitCode: -1 });
  if (!one.ok) expect(one.message).toContain("/nonexistent-sortie-manager");
  const results = await launchCopies(cfg, ["run", "shell"], ".", 3);
  expect(results).toHaveLength(3);
  expect(results.every((r) => !r.ok && r.kind === "spawn" && r.exitCode === -1)).toBe(true);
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
  expect(started).toEqual([0, 1]);
});
