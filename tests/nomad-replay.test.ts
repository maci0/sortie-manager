import { expect, spyOn, test } from "bun:test";
import { nomad, type Nomad } from "../src/nomad.ts";

const job = { ID: "example" };
const cfg: Nomad = { port: 4646, jobs: [job] };

test("equal CreateIndex allocations cut identically regardless of API row order", async () => {
  // 33 rows share one CreateIndex: the 32-row cap must keep the codepoint-first
  // ids on every replay, not whichever rows the API listed first.
  const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  const rows = Array.from({ length: 33 }, (_, n) => ({ ID: uuid(32 - n), ClientStatus: "pending", CreateIndex: 7 }));
  async function run(order: typeof rows) {
    const get = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (input: URL | RequestInfo) => {
      const path = new URL(String(input)).pathname;
      if (path.endsWith("/allocations")) return Response.json(order);
      if (path.endsWith("/evaluations")) return Response.json([{ CreateIndex: 5, Status: "blocked", StatusDescription: "Waiting" }]);
      throw Error(path);
    }, { preconnect: fetch.preconnect }));
    try { return await nomad(cfg, job, "status", new Set()); } finally { get.mockRestore(); }
  }
  const first = await run(rows);
  const second = await run([...rows].reverse());
  expect(second).toEqual(first);
  if (first === null || !("allocations" in first)) throw new Error("status result expected");
  expect(first.allocations).toHaveLength(32);
  expect(first.allocations.map((a) => a.id)).toEqual(Array.from({ length: 32 }, (_, n) => uuid(n)));
});
