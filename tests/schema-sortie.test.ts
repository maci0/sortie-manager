import { expect, test } from "bun:test";
import { parseSchema, sortieJSON } from "../src/sortie.ts";

test("parseSchema rejects a malformed document with a schema error, not a TypeError", () => {
  expect(() => parseSchema(null)).toThrow("sortie schema: no version");
  expect(() => parseSchema({ version: "1", commands: {} })).toThrow("sortie schema: no run or up command");
});

test("sortieJSON returns an error result when the binary cannot be spawned", async () => {
  const r = await sortieJSON({ sortie: "/nonexistent/sortie-xyz-123" } as never, ["ls"]);
  expect(r.ok).toBe(false);
  if (!r.ok) expect(r.kind).toBe("spawn");
});
