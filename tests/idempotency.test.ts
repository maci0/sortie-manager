import { expect, test } from "bun:test";
import { DedupLedger, idempotencyKey } from "../src/idempotency.ts";

test("DedupLedger runs once per key: sequential and concurrent duplicates join the first execution", async () => {
  let runs = 0;
  const ledger = new DedupLedger<string>(60_000, 8, () => 0);
  const run = async () => {
    runs++;
    await new Promise((r) => setTimeout(r, 5));
    return `run-${runs}`;
  };
  const [a, b] = await Promise.all([ledger.once("k", "h", run), ledger.once("k", "h", run)]);
  expect(a).toEqual({ kind: "ran", value: "run-1" });
  expect(b).toEqual({ kind: "ran", value: "run-1" });
  // A later duplicate within the window replays, never re-runs.
  expect(await ledger.once("k", "h", run)).toEqual({ kind: "ran", value: "run-1" });
  expect(runs).toBe(1);
  // A different key is a different logical operation.
  expect(await ledger.once("other", "h", run)).toEqual({ kind: "ran", value: "run-2" });
  expect(runs).toBe(2);
});

test("DedupLedger refuses a reused key with a different payload and never runs it", async () => {
  let runs = 0;
  const ledger = new DedupLedger<string>(60_000, 8, () => 0);
  const run = async () => `run-${++runs}`;
  expect(await ledger.once("k", "h1", run)).toEqual({ kind: "ran", value: "run-1" });
  expect(await ledger.once("k", "h2", run)).toEqual({ kind: "mismatch" });
  expect(runs).toBe(1);
});

test("DedupLedger frees a key whose execution rejected, so the retry can run", async () => {
  let runs = 0;
  const ledger = new DedupLedger<string>(60_000, 8, () => 0);
  const flaky = async () => {
    runs++;
    if (runs === 1) throw new Error("boom");
    return "ok";
  };
  await expect(ledger.once("k", "h", flaky)).rejects.toThrow("boom");
  expect(await ledger.once("k", "h", flaky)).toEqual({ kind: "ran", value: "ok" });
  expect(runs).toBe(2);
});

test("DedupLedger expires keys after the TTL and caps retention, oldest first", async () => {
  let t = 0;
  const ledger = new DedupLedger<string>(100, 2, () => t);
  let runs = 0;
  const run = async () => `run-${++runs}`;
  await ledger.once("a", "h", run);
  await ledger.once("b", "h", run);
  t = 150; // past the TTL: both keys are re-runnable
  expect(await ledger.once("a", "h", run)).toEqual({ kind: "ran", value: "run-3" });
  // Cap of 2: inserting "c" evicts the oldest entry ("b" was pruned as expired; "a" is now oldest).
  await ledger.once("c", "h", run);
  expect(await ledger.once("c", "different", run)).toEqual({ kind: "mismatch" });
  // Inserting "d" evicts the oldest entry ("a"), so its key runs again instead of mismatching.
  await ledger.once("d", "h", run);
  expect((await ledger.once("a", "different", run)).kind).toBe("ran");
});

test("idempotencyKey accepts only a bounded token", () => {
  const h = (v: string | null) => new Headers(v === null ? {} : { "idempotency-key": v });
  expect(idempotencyKey(h("op-1_ABC.def"))).toBe("op-1_ABC.def");
  expect(idempotencyKey(h(null))).toBeNull();
  expect(idempotencyKey(h(""))).toBeNull();
  expect(idempotencyKey(h("has space"))).toBeNull();
  expect(idempotencyKey(h("x".repeat(129)))).toBeNull();
});

import { afterAll } from "bun:test";
import { chmodSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { startServer } from "../src/server.ts";
import { parseSchema, sortieJSON } from "../src/sortie.ts";
import type { Config as ServerConfig } from "../src/config.ts";

// Counting wrapper: records each `run|up` the server actually executes, then delegates.
const countFile = join(import.meta.dir, "..", ".scratch", "test-launch-count");
const wrapper = join(import.meta.dir, "..", ".scratch", "counting-sortie");
const fake = join(import.meta.dir, "fixtures", "fake-sortie");
chmodSync(fake, 0o755);
await Bun.write(wrapper, `#!/usr/bin/env bash\nset -euo pipefail\n[[ \${1:-} == -o && \${2:-} == json ]] && shift 2\ncase \${1:-} in run|up) echo launch >> "${countFile}" ;; esac\nexec "${fake}" -o json "$@"\n`);
chmodSync(wrapper, 0o755);
const cfg: ServerConfig = { port: 0, sortie: wrapper, intervalS: 2, profilesDir: join(import.meta.dir, "..", ".scratch", "test-idem-profiles") };
const schemaDoc = await sortieJSON(cfg, ["schema"]);
if (!schemaDoc.ok) throw new Error(schemaDoc.message);
const schema = parseSchema(schemaDoc.data);
const token = "test-token";
const probe = startServer(cfg, schema, token);
const port = probe.port;
if (port === undefined) throw new Error("test server has no port");
await probe.stop(true);
const idemServer = startServer({ ...cfg, port }, schema, token);
afterAll(async () => {
  await idemServer.stop(true);
  rmSync(countFile, { force: true });
  rmSync(wrapper, { force: true });
});
const idemBase = `http://127.0.0.1:${port}`;
const idemAuthed = { cookie: `sortie_manager=${token}`, origin: idemBase, "content-type": "application/json" };
const launches = () => {
  try {
    return readFileSync(countFile, "utf8").split("\n").filter(Boolean).length;
  } catch {
    return 0;
  }
};

test("POST /api/launch under one Idempotency-Key runs once: duplicates replay, a new payload conflicts", async () => {
  rmSync(countFile, { force: true });
  const keyed = (key: string, count: number) =>
    fetch(`${idemBase}/api/launch`, { method: "POST", headers: { ...idemAuthed, "idempotency-key": key }, body: JSON.stringify({ spec: { dir: import.meta.dir, profile: "shell" }, count }) });
  const sequential = await keyed("launch-seq", 2);
  const firstBody = await sequential.text();
  expect(sequential.status).toBe(200);
  const redo = await keyed("launch-seq", 2);
  expect(redo.status).toBe(200);
  expect(await redo.text()).toBe(firstBody);
  expect(launches()).toBe(2);

  const [c1, c2] = await Promise.all([keyed("launch-conc", 2), keyed("launch-conc", 2)]);
  expect(c1.status).toBe(200);
  expect(c2.status).toBe(200);
  expect(await c1.text()).toBe(await c2.text());
  expect(launches()).toBe(4);

  const clash = await keyed("launch-seq", 3);
  expect(clash.status).toBe(409);
  expect(launches()).toBe(4);
});
