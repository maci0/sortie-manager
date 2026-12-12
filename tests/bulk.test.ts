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

test("invalid parallelism runs nothing and reports every target skipped, never hangs", async () => {
  for (const parallel of [0, -1, Number.NaN]) {
    const ran: number[] = [];
    const result = await runBulk([1, 2, 3], parallel, new AbortController().signal, async (t) => { ran.push(t); });
    expect(result, `parallel ${parallel}`).toEqual({ failed: [], failedDetail: ["", "", ""], skipped: 3 });
    expect(ran, `parallel ${parallel} ran`).toEqual([]);
  }
  expect(await runBulk([1, 2], 1.5, new AbortController().signal, async () => {})).toEqual({ failed: [], failedDetail: ["", ""], skipped: 0 });
  expect(await runBulk([], 4, new AbortController().signal, async () => { throw new Error("unreachable"); })).toEqual({ failed: [], failedDetail: [], skipped: 0 });
});

test("a target failure frees the worker to continue", async () => {
  const result = await runBulk([1, 2, 3], 1, new AbortController().signal, async (target) => {
    if (target !== 2) throw new Error("failed");
  });
  expect(result).toEqual({ failed: [1, 3], failedDetail: ["failed", "", "failed"], skipped: 0 });
});
