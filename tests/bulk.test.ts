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
  expect(await result).toEqual({ failed: ["failed"], skipped: 1 });
  expect(started).toEqual(["good", "failed"]);
});

test("a target failure frees the worker to continue", async () => {
  const result = await runBulk([1, 2, 3], 1, new AbortController().signal, async (target) => {
    if (target !== 2) throw new Error("failed");
  });
  expect(result).toEqual({ failed: [1, 3], skipped: 0 });
});
