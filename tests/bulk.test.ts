import { expect, test } from "bun:test";
import { runBulk } from "../web/bulk.ts";

test("cancel drains active targets and retry contains only failed targets", async () => {
  const cancel = new AbortController();
  const gate = Promise.withResolvers<void>();
  const started: string[] = [];
  const result = runBulk(["good", "failed", "queued"], 2, cancel.signal, async (target) => {
    started.push(target);
    await gate.promise;
    if (target === "failed") throw new Error("failed");
  });
  expect(started).toEqual(["good", "failed"]);
  cancel.abort();
  gate.resolve();
  expect(await result).toEqual({ failed: ["failed"], failedDetail: ["", "failed", ""], skipped: 1 });
  expect(started).toEqual(["good", "failed"]);
});

test("invalid parallelism is refused before anything runs, never silently skipped or truncated", async () => {
  // 0.5 started no worker (every target skipped), 1.5 truncated to one worker,
  // and Infinity started every target at once: all now refuse, like bounded().
  for (const parallel of [0, -1, 0.5, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 2 ** 53]) {
    const ran: number[] = [];
    await expect(runBulk([1, 2, 3], parallel, new AbortController().signal, async (t) => { ran.push(t); }), `parallel ${parallel}`).rejects.toThrow("parallel must be a positive integer");
    expect(ran, `parallel ${parallel} ran`).toEqual([]);
  }
  expect(await runBulk([], 4, new AbortController().signal, async () => { throw new Error("unreachable"); })).toEqual({ failed: [], failedDetail: [], skipped: 0 });
});

test("concurrency never exceeds parallel and a non-Error failure keeps its string detail", async () => {
  const gate = Promise.withResolvers<void>();
  let active = 0;
  let peak = 0;
  const result = runBulk(["a", "b", "c", "d"], 2, new AbortController().signal, async (target) => {
    active++;
    peak = Math.max(peak, active);
    await gate.promise;
    active--;
    // eslint-disable-next-line no-throw-literal -- a non-Error throw is the case under test (String(e) detail)
    if (target === "b") throw "boom-b";
  });
  await new Promise((r) => setTimeout(r, 0));
  expect(peak).toBe(2);
  gate.resolve();
  expect(await result).toEqual({ failed: ["b"], failedDetail: ["", "boom-b", "", ""], skipped: 0 });
  // An Error whose message is empty still names the failure, never "".
  const empty = await runBulk(["x"], 1, new AbortController().signal, async () => { throw new Error(""); });
  expect(empty).toEqual({ failed: ["x"], failedDetail: ["failed"], skipped: 0 });
});

test("a target failure frees the worker to continue", async () => {
  const result = await runBulk([1, 2, 3], 1, new AbortController().signal, async (target) => {
    if (target !== 2) throw new Error("failed");
  });
  expect(result).toEqual({ failed: [1, 3], failedDetail: ["failed", "", "failed"], skipped: 0 });
});
