import { expect, test } from "bun:test";
import { mkdtempSync, readdirSync } from "node:fs";
import { DedupLedger, idempotencyKey, validIdempotencyKey } from "../src/idempotency.ts";
import { bindProcessContext, clearProcessContext } from "../src/requestctx.ts";

test("DedupLedger refuses a non-count retention or capacity at construction", () => {
  // A NaN/Infinity capacity never evicts (`size >= NaN` never holds), so the ledger
  // grows without bound; a negative or fractional ttl expires entries unasked.
  // Zero ttl (expire at once, the fuzz model's case) and a capacity of one pass.
  for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
    expect(() => new DedupLedger<string>(bad, 8), String(bad)).toThrow("dedup ttl must be a non-negative integer");
  }
  for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
    expect(() => new DedupLedger<string>(60_000, bad), String(bad)).toThrow("dedup capacity must be a positive integer");
  }
  expect(new DedupLedger<string>(0, 1)).toBeInstanceOf(DedupLedger);
});

test("DedupLedger: a stepped-back clock does not expire a settled entry early or keep it fresh forever", async () => {
  // Injected wall clock steps back 90 s after the entry lands (production is
  // monotonic, but replays drive `cfg.now`): the entry must neither expire at
  // the stepped-back reading nor survive past stamp+ttl in forward time.
  let clock = 100_000;
  const ledger = new DedupLedger<string>(60_000, 8, () => clock);
  expect(await ledger.once("k", "h", async () => "v1")).toEqual({ kind: "ran", value: "v1" });
  clock = 10_000; // stepped back 90 s
  expect(await ledger.once("k", "h", async () => "v2")).toEqual({ kind: "ran", value: "v1" });
  clock = 159_999; // forward again, still inside stamp + ttl
  expect(await ledger.once("k", "h", async () => "v2")).toEqual({ kind: "ran", value: "v1" });
  clock = 160_000; // at stamp + ttl: expired, runs again
  expect(await ledger.once("k", "h", async () => "v2")).toEqual({ kind: "ran", value: "v2" });
});

test("DedupLedger: a duplicate arriving during run's synchronous prefix joins the real run, never a placeholder", async () => {
  // The claim lands before `run` is invoked, so a `run` whose synchronous prefix re-enters
  // the ledger (before its first await) must still join the entry being claimed: the joiner
  // receives the run's actual result, and a synchronously throwing run rejects the joiner
  // with that error, instead of either seeing a placeholder null.
  const ledger = new DedupLedger<string>(60_000, 8, () => 0);
  let joined: unknown = "unset";
  const first = ledger.once("k", "h", async () => {
    void ledger.once("k", "h", async () => "must-not-run").then((r) => {
      joined = r;
    });
    await new Promise((r) => setTimeout(r, 5));
    return "first-real-result";
  });
  expect(await first).toEqual({ kind: "ran", value: "first-real-result" });
  // The joiner settles through one extra promise hop (the entry deferred), so flush before reading it.
  await new Promise((r) => setTimeout(r, 0));
  expect(joined).toEqual({ kind: "ran", value: "first-real-result" });

  const throwing = new DedupLedger<string>(60_000, 8, () => 0);
  let joinedSync: unknown = "unset";
  const syncThrow = (() => {
    void throwing.once("k", "h", async () => "must-not-run").then(
      (r) => {
        joinedSync = r;
      },
      (e: Error) => {
        joinedSync = `err:${e.message}`;
      },
    );
    throw new Error("sync boom");
  }) as unknown as () => Promise<string>;
  await expect(throwing.once("k", "h", syncThrow)).rejects.toThrow("sync boom");
  await new Promise((r) => setTimeout(r, 0));
  expect(joinedSync).toBe("err:sync boom");
});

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

test("DedupLedger.forget frees a settled entry for its own holder only, never in flight or a successor's", async () => {
  let runs = 0;
  const ledger = new DedupLedger<{ n: number }>(60_000, 8, () => 0);
  const run = async () => ({ n: ++runs });
  // In flight: forget is a no-op (the entry is not settled), the duplicate still joins.
  let releaseRun!: () => void;
  const gate = new Promise<void>((r) => (releaseRun = r));
  const first = ledger.once("k", "h", async () => {
    await gate;
    return run();
  });
  ledger.forget("k", { n: 0 });
  releaseRun();
  const r1 = await first;
  expect(r1.kind).toBe("ran");
  const v1 = (r1 as { value: { n: number } }).value;
  // Settled, own value: the key frees, so the retry runs again.
  ledger.forget("k", v1);
  await new Promise((r) => setTimeout(r, 0));
  expect(await ledger.once("k", "h", run)).toEqual({ kind: "ran", value: { n: 2 } });
  expect(runs).toBe(2);
  // A stale holder's value frees nothing: the successor's entry stands.
  const r2 = await ledger.once("k", "h", run);
  ledger.forget("k", v1);
  await new Promise((r) => setTimeout(r, 0));
  expect(r2).toEqual({ kind: "ran", value: { n: 2 } });
  expect(await ledger.once("k", "h", run)).toEqual({ kind: "ran", value: { n: 2 } });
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

test("a stale claim holder cannot free its successor's claim, and the cap never evicts in-flight work", async () => {
  // Stale release: holder 1's claim expires by TTL, holder 2 takes over, holder 1 exits last.
  let t = 0;
  const claims = new DedupLedger<string>(100, 8, () => t);
  const claim1 = claims.claimScoped(null, "k", "h");
  expect(claim1.verdict).toBe("claimed");
  t = 200;
  const second = claims.claimScoped(null, "k", "h");
  expect(second.verdict).toBe("claimed");
  // Holder 1 exits last with its own token: the successor's same-payload claim must survive.
  claims.release("k", claim1.verdict === "claimed" ? claim1.token : undefined);
  expect(claims.claimScoped(null, "k", "h").verdict).toBe("hit");
  claims.release("k", second.verdict === "claimed" ? second.token : undefined);
  expect(claims.claimScoped(null, "k", "h").verdict).toBe("claimed");

  // Cap of 1: filling the ledger with another key while a run is in flight must not evict it,
  // or a duplicate would run the side effect a second time under the same key.
  let runs = 0;
  let unblock!: () => void;
  const slow = new Promise<void>((r) => {
    unblock = r;
  });
  const ledger = new DedupLedger<string>(60_000, 1, () => 0);
  const first = ledger.once("k", "h", async () => {
    runs++;
    await slow;
    return "first";
  });
  await ledger.once("other", "h", async () => {
    runs++;
    return "other";
  });
  const dup = ledger.once("k", "h", async () => {
    runs++;
    return "second";
  });
  unblock();
  expect(await first).toEqual({ kind: "ran", value: "first" });
  expect(await dup).toEqual({ kind: "ran", value: "first" });
  expect(runs).toBe(2);
});

test("DedupLedger.guarded runs once per operation across keys: an unkeyed or other-keyed duplicate joins the in-flight run, a settled claim never blocks a later deliberate run", async () => {
  let runs = 0;
  let release!: (v: string) => void;
  const slow = new Promise<string>((r) => (release = r));
  const ledger = new DedupLedger<string>(60_000, 8, () => 0);
  const run = async () => {
    runs++;
    return slow;
  };
  const first = ledger.guarded("client-a", "op", "h", run);
  // Unkeyed and other-keyed duplicates arriving while the run is in flight join it:
  // one side-effect execution, one shared outcome.
  const unkeyed = ledger.guarded(null, "op", "h", run);
  const otherKeyed = ledger.guarded("client-b", "op", "h", run);
  expect(await ledger.guarded("client-c", "op", "h2", run)).toEqual({ kind: "mismatch" });
  release("done");
  expect(await first).toEqual({ kind: "ran", value: "done" });
  expect(await unkeyed).toEqual({ kind: "ran", value: "done" });
  expect(await otherKeyed).toEqual({ kind: "ran", value: "done" });
  expect(runs).toBe(1);
  // The joiner's own key now replays the joined outcome instead of re-running.
  expect(await ledger.guarded("client-b", "op", "h", run)).toEqual({ kind: "ran", value: "done" });
  expect(runs).toBe(1);
  // A settled op claim is spent: a later deliberate call under a fresh key runs again,
  // and a terminal-style claimScoped takes over instead of reading a stale hit.
  expect(await ledger.guarded("client-d", "op", "h", async () => {
    runs++;
    return "again";
  })).toEqual({ kind: "ran", value: "again" });
  expect(runs).toBe(2);
  expect(ledger.claimScoped(null, "op", "h").verdict).toBe("claimed");
});

test("a guarded run that outlives the retention window still joins duplicates, and its replay window starts when it settles", async () => {
  // A pull may run 20 minutes against a 10-minute window: past the window a duplicate
  // must join the running pull, not start a second one in the same checkout.
  let t = 0;
  let runs = 0;
  let release!: (v: string) => void;
  const slow = new Promise<string>((r) => (release = r));
  const ledger = new DedupLedger<string>(100, 8, () => t);
  const run = async () => {
    runs++;
    return slow;
  };
  const first = ledger.guarded("client-a", "op", "h", run);
  t = 150;
  const unkeyed = ledger.guarded(null, "op", "h", run);
  const otherKeyed = ledger.guarded("client-b", "op", "h", run);
  expect(runs).toBe(1);
  // The terminal transport claims the same operation key: still held, never taken over.
  expect(ledger.claimScoped(null, "op", "h").verdict).toBe("hit");
  release("done");
  for (const joined of [first, unkeyed, otherKeyed]) expect(await joined).toEqual({ kind: "ran", value: "done" });
  // The response to a run longer than the window can be lost too: the retry replays it.
  t = 200;
  expect(await ledger.guarded("client-a", "op", "h", run)).toEqual({ kind: "ran", value: "done" });
  expect(runs).toBe(1);
  t = 250; // one window after it settled
  expect(await ledger.guarded("client-a", "op", "h", async () => "again")).toEqual({ kind: "ran", value: "again" });
});

test("a caller's own finished key replays even while the same operation runs again elsewhere", async () => {
  const ledger = new DedupLedger<string>(60_000, 8, () => 0);
  const again = async () => "ran twice";
  expect(await ledger.guarded("client-a", "op", "h", async () => "first")).toEqual({ kind: "ran", value: "first" });
  // A terminal holds the operation (no outcome to join): the retry was refused as a reused key.
  const held = ledger.claimScoped(null, "op", "h");
  expect(await ledger.guarded("client-a", "op", "h", again)).toEqual({ kind: "ran", value: "first" });
  if (held.verdict === "claimed") ledger.release("op", held.token);
  // Another caller's run holds it: the retry must get its own outcome, not that run's.
  const other = ledger.guarded("client-b", "op", "h", async () => "second");
  expect(await ledger.guarded("client-a", "op", "h", again)).toEqual({ kind: "ran", value: "first" });
  expect(await other).toEqual({ kind: "ran", value: "second" });
  // A key already spent on another payload conflicts instead of joining the running one.
  const third = ledger.guarded(null, "op", "h3", async () => "third");
  expect(await ledger.guarded("client-a", "op", "h3", again)).toEqual({ kind: "mismatch" });
  expect(await third).toEqual({ kind: "ran", value: "third" });
});

test("settled guarded operations do not use up the replay capacity", async () => {
  // Each settled operation left a spent claim the cap could not evict, so after
  // `maxEntries` operations every call evicted all retained replays instead.
  const ledger = new DedupLedger<string>(60_000, 4, () => 0);
  for (let i = 0; i < 8; i++) await ledger.guarded(null, `op-${i}`, "h", async () => "unkeyed");
  await ledger.guarded("client-a", "op-a", "h", async () => "first");
  await ledger.guarded("client-b", "op-b", "h", async () => "second");
  expect(await ledger.guarded("client-a", "op-a", "h", async () => "ran twice")).toEqual({ kind: "ran", value: "first" });
  expect(await ledger.guarded("client-b", "op-b", "h", async () => "ran twice")).toEqual({ kind: "ran", value: "second" });
});

test("DedupLedger claimScoped holds until release or TTL, mismatches on a different payload", () => {
  let t = 0;
  const ledger = new DedupLedger<string>(100, 8, () => t);
  expect(ledger.claimScoped(null, "k", "h1").verdict).toBe("claimed");
  expect(ledger.claimScoped(null, "k", "h1").verdict).toBe("hit");
  expect(ledger.claimScoped(null, "k", "h2").verdict).toBe("mismatch");
  ledger.release("k");
  expect(ledger.claimScoped(null, "k", "h2").verdict).toBe("claimed");
  t = 200;
  expect(ledger.claimScoped(null, "k", "h2").verdict).toBe("claimed");
});

test("a refreshed claim outlives its original TTL, and a stale holder cannot refresh a successor", () => {
  // The terminal-launch and components-install claims guard operations that outrun the
  // dedup TTL (a launch client reaped at the provisioning cap, a slow install): without a
  // refresh the claim expires mid-run and a duplicate under the same key is admitted, so a
  // second machine provisions or two installers race the same renames.
  let t = 0;
  const ledger = new DedupLedger<string>(100, 8, () => t);
  const held = ledger.claimScoped(null, "k", "h");
  expect(held.verdict).toBe("claimed");
  const token = held.verdict === "claimed" ? held.token : undefined;
  t = 90;
  ledger.refresh("k", token);
  t = 150; // past the original TTL, inside the refreshed one: still held
  expect(ledger.claimScoped(null, "k", "h").verdict).toBe("hit");
  expect(ledger.claimScoped(null, "k", "other").verdict).toBe("mismatch");
  // An unrefreshed claim still expires (a vanished holder cannot block the key for good).
  t = 300;
  expect(ledger.claimScoped(null, "k", "h").verdict).toBe("claimed");
  // The stale holder's late refresh (its exit path) must not extend the successor's claim:
  // the successor, refreshed by nobody, still expires on its own clock.
  ledger.refresh("k", token);
  t = 500;
  expect(ledger.claimScoped(null, "k", "h").verdict).toBe("claimed");
  // Wiring: the launch claim refreshes at terminal exit (window from exit, not claim) and
  // the components claim heartbeats while its terminal runs.
  const server = readFileSync("src/server.ts", "utf8");
  expect(server).toContain("wsLaunches.refresh(d.idempotencyKey, d.claimToken)");
  expect(server).toContain("componentUpdates.refresh(coalesceKey, d.coalesceToken)");
});

test("claimScoped guards one operation across keys: an other-keyed or unkeyed concurrent duplicate hits, the client twin survives op release", () => {
  let t = 0;
  const ledger = new DedupLedger<string>(100, 8, () => t);
  const held = ledger.claimScoped("key-a", "launch:h", "h");
  expect(held.verdict).toBe("claimed");
  const token = held.verdict === "claimed" ? held.token : undefined;
  expect(ledger.claimScoped("key-b", "launch:h", "h").verdict).toBe("hit");
  expect(ledger.claimScoped(null, "launch:h", "h").verdict).toBe("hit");
  expect(ledger.claimScoped("key-a", "launch:h", "h").verdict).toBe("hit");
  expect(ledger.claimScoped("key-b", "launch:h", "other").verdict).toBe("mismatch");
  t = 50;
  ledger.refresh("key-a", token);
  ledger.release("launch:h", token);
  expect(ledger.claimScoped(null, "launch:h", "h").verdict).toBe("claimed");
  expect(ledger.claimScoped("key-a", "launch:h", "h").verdict).toBe("hit");
  expect(ledger.claimScoped("key-a", "launch:h", "other").verdict).toBe("mismatch");
  t = 151;
  expect(ledger.claimScoped("key-a", "launch:h", "h").verdict).toBe("claimed");
  const failed = new DedupLedger<string>(100, 8, () => 0);
  const f = failed.claimScoped("key-x", "launch:h", "h");
  expect(f.verdict).toBe("claimed");
  if (f.verdict === "claimed") failed.release("key-x", f.token);
  expect(failed.claimScoped(null, "launch:h", "h").verdict).toBe("claimed");
});

test("a stray replay-seed failure is logged, never swallowed silently", async () => {
  // The joiner's replay seed under its own key runs with nobody awaiting it: a
  // failure inside it (here a clock that throws on the seed's read, after the
  // join itself read fine) must leave an operator line naming both keys, while
  // the joiner still holds the joined value.
  const captured: Array<Record<string, unknown>> = [];
  bindProcessContext(null, (entry) => captured.push({ ...entry }));
  try {
    let reads = 0;
    const ledger = new DedupLedger<string>(60_000, 8, () => {
      reads++;
      if (reads === 5) throw new Error("clock boom"); // reads 1-4: two guarded calls and the settle stamp
      return 0;
    });
    let release!: (v: string) => void;
    const slow = new Promise<string>((r) => (release = r));
    const first = ledger.guarded("client-a", "op", "h", async () => slow);
    const joiner = ledger.guarded("client-b", "op", "h", async () => "must-not-run");
    release("done");
    expect(await first).toEqual({ kind: "ran", value: "done" });
    expect(await joiner).toEqual({ kind: "ran", value: "done" });
    await new Promise((r) => setTimeout(r, 0));
    const line = captured.find((c) => c.msg === "idempotency replay seed failed");
    expect(line).toMatchObject({ clientKey: "client-b", opKey: "op" });
    expect(String(line?.error ?? "")).toContain("clock boom");
  } finally {
    clearProcessContext();
  }
});

test("idempotencyKey accepts only a bounded token", () => {
  const h = (v: string | null) => new Headers(v === null ? {} : { "idempotency-key": v });
  expect(idempotencyKey(h("op-1_ABC.def"))).toBe("op-1_ABC.def");
  expect(idempotencyKey(h(null))).toBeNull();
  expect(idempotencyKey(h(""))).toBeNull();
  expect(idempotencyKey(h("has space"))).toBeNull();
  expect(idempotencyKey(h("x".repeat(129)))).toBeNull();
  expect(validIdempotencyKey("op-1")).toBe("op-1");
  expect(validIdempotencyKey(null)).toBeNull();
  expect(validIdempotencyKey("a b")).toBeNull();
});

import { afterAll } from "bun:test";
import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startServer } from "../src/server.ts";
import { parseSchema, sortieJSON } from "../src/sortie.ts";
import type { Config as ServerConfig } from "../src/config.ts";

// Counting wrapper: records each `run|up` the server actually executes, then delegates.
const countFile = join(import.meta.dir, "..", ".scratch", "test-launch-count");
const wrapper = join(import.meta.dir, "..", ".scratch", "counting-sortie");
const updateFile = join(import.meta.dir, "..", ".scratch", "test-update-count");
const rmFile = join(import.meta.dir, "..", ".scratch", "test-rm-count");
const pullFile = join(import.meta.dir, "..", ".scratch", "test-pull-count");
const pruneFile = join(import.meta.dir, "..", ".scratch", "test-prune-count");
const killFile = join(import.meta.dir, "..", ".scratch", "test-kill-count");
// Gate for the terminal components update: while this file exists the wrapper's
// ssh branch sleeps, holding the terminal claim open deterministically (instead
// of racing the fake's instant exit, which made the overlap assertions either/or).
const gateFile = join(import.meta.dir, "..", ".scratch", "test-components-gate");
// Same gate for a launch: while this file exists the wrapper's run branch sleeps
// after recording the start, holding the launch coalesce/dedup entry in flight.
const launchGateFile = join(import.meta.dir, "..", ".scratch", "test-launch-gate");
const fake = join(import.meta.dir, "fixtures", "fake-sortie");
chmodSync(fake, 0o755);
await Bun.write(wrapper, `#!/usr/bin/env bash\nset -euo pipefail\nif [[ \${1:-} == -o && \${2:-} == json ]]; then shift 2; fi\ncase \${1:-} in\n  run|up) echo launch >> "${countFile}"; while [[ -e "${launchGateFile}" ]]; do sleep 0.05; done ;;\n  rm) echo rm >> "${rmFile}" ;;\n  pull) echo pull >> "${pullFile}"; while [[ -e "${launchGateFile}" ]]; do sleep 0.05; done ;;\n  prune) echo prune >> "${pruneFile}" ;;\n  ssh) for a in "$@"; do [[ $a == *"gauntlet update"* ]] && { echo update >> "${updateFile}"; while [[ -e "${gateFile}" ]]; do sleep 0.05; done; break; }; done; for a in "$@"; do case "$a" in *"kill 4242"*) echo kill >> "${killFile}";; esac; done ;;\nesac\nexec "${fake}" -o json "$@"\n`);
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
  rmSync(updateFile, { force: true });
  rmSync(rmFile, { force: true });
  rmSync(pullFile, { force: true });
  rmSync(pruneFile, { force: true });
  rmSync(killFile, { force: true });
  rmSync(gateFile, { force: true });
  rmSync(launchGateFile, { force: true });
});
const idemBase = `http://127.0.0.1:${port}`;
const idemAuthed = { cookie: `sortie_manager=${token}`, origin: idemBase, "content-type": "application/json" };
const updates = () => {
  try {
    return readFileSync(updateFile, "utf8").split("\n").filter(Boolean).length;
  } catch {
    return 0;
  }
};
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

test("unkeyed identical launches coalesce while in flight, then a later identical call runs again", async () => {
  // No Idempotency-Key (curl, an old page, a retry without one): a double submit must
  // not provision a second fleet while the first is still running. The counting wrapper
  // holds `run` while the gate file exists, so the overlap is deterministic. After the
  // first settles the same call is a new deliberate launch and runs again (no key to
  // replay against) — coalesce, not a ledger.
  rmSync(countFile, { force: true });
  rmSync(launchGateFile, { force: true });
  const unkeyed = () =>
    fetch(`${idemBase}/api/launch`, { method: "POST", headers: idemAuthed, body: JSON.stringify({ spec: { dir: import.meta.dir, profile: "shell" }, count: 1 }) });
  writeFileSync(launchGateFile, "held\n");
  try {
    const first = unkeyed();
    const deadline = Date.now() + 5_000;
    while (launches() < 1 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
    expect(launches()).toBe(1);
    const dup = unkeyed();
    // Both requests are at the server, so the second has met the first in flight.
    while (idemServer.pendingRequests < 2 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
    expect(idemServer.pendingRequests).toBe(2);
    expect(launches()).toBe(1); // joined in flight, never started a second copy
    rmSync(launchGateFile, { force: true });
    const [a, b] = await Promise.all([first, dup]);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(await a.text()).toBe(await b.text());
    expect(launches()).toBe(1);
  } finally {
    rmSync(launchGateFile, { force: true });
  }
  // Deliberate repeat after settle: runs again (the keyed path above is what replays).
  expect((await unkeyed()).status).toBe(200);
  expect(launches()).toBe(2);
});

/** Waits until `n` launches have run and every launch client has exited, which is what frees the spec's guard. */
async function launchesEnded(n: number): Promise<void> {
  const live = async () => (await (await fetch(`${idemBase}/metrics`)).text()).match(/^sortie_manager_streams_live ([0-9]+)$/m)?.[1];
  const deadline = Date.now() + 5_000;
  while ((launches() < n || await live() !== "0") && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
  expect(launches()).toBe(n);
  expect(await live()).toBe("0");
}

test("/ws/launch under one idem key provisions once; other shells are untouched", async () => {
  rmSync(countFile, { force: true });
  const spec = encodeURIComponent(JSON.stringify({ dir: import.meta.dir, profile: "shell" }));
  const wsOpen = (suffix: string) =>
    new Promise<boolean>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/launch?spec=${spec}${suffix}`, { headers: { cookie: `sortie_manager=${token}`, origin: idemBase } } as unknown as string[]);
      ws.onopen = () => {
        ws.close();
        resolve(true);
      };
      ws.onerror = () => resolve(false);
    });
  const [a, b] = await Promise.all([wsOpen("&idem=ws-op-1"), wsOpen("&idem=ws-op-1")]);
  expect([a, b].filter(Boolean)).toHaveLength(1);
  expect(await wsOpen("&idem=ws-op-1")).toBe(false); // sequential retry under the spent key
  const clashSpec = encodeURIComponent(JSON.stringify({ dir: import.meta.dir, profile: "shell", message: "other" }));
  const clash = await new Promise<boolean>((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/launch?spec=${clashSpec}&idem=ws-op-1`, { headers: { cookie: `sortie_manager=${token}`, origin: idemBase } } as unknown as string[]);
    ws.onopen = () => {
      ws.close();
      resolve(true);
    };
    ws.onerror = () => resolve(false);
  });
  expect(clash).toBe(false);
  await launchesEnded(1);
  // No key: a later deliberate socket still provisions (the hash guard freed at exit),
  // and a second one after it exits does too — only overlapping duplicates are refused.
  // The first unkeyed socket is closed on open, so wait for its exit to free the guard
  // before submitting the second (an immediate retry overlaps and is refused).
  expect(await wsOpen("")).toBe(true);
  await launchesEnded(2);
  expect(await wsOpen("")).toBe(true);
  await launchesEnded(3);
});

test("/ws/launch overlapping duplicates across keys or unkeyed provision once; a deliberate relaunch after exit runs again", async () => {
  rmSync(countFile, { force: true });
  await Bun.write(launchGateFile, "held");
  try {
    const spec = encodeURIComponent(JSON.stringify({ dir: import.meta.dir, profile: "shell" }));
    const wsOpen = (suffix: string) =>
      new Promise<boolean>((resolve) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/launch?spec=${spec}${suffix}`, { headers: { cookie: `sortie_manager=${token}`, origin: idemBase } } as unknown as string[]);
        let settled = false;
        ws.onopen = () => { settled = true; resolve(true); };
        ws.onerror = () => { if (!settled) resolve(false); };
        ws.onclose = () => { if (!settled) resolve(false); };
      });
    const first = wsOpen("&idem=ws-cross-a");
    expect(await first).toBe(true);
    for (let i = 0; i < 100 && launches() < 1; i++) await new Promise((r) => setTimeout(r, 20));
    expect(launches()).toBe(1);
    expect(await wsOpen("&idem=ws-cross-b")).toBe(false);
    expect(await wsOpen("")).toBe(false);
    expect(launches()).toBe(1);
    rmSync(launchGateFile, { force: true });
    await launchesEnded(1);
    expect(await wsOpen("&idem=ws-cross-b")).toBe(true);
    await launchesEnded(2);
  } finally {
    rmSync(launchGateFile, { force: true });
  }
});

test("a launch already in flight on one transport refuses the same spec on the other", async () => {
  // The page picks HTTP provisioning or the attached terminal per submit, so the same
  // logical launch can arrive on either transport (second tab, changed attach toggle,
  // retried submit after a socket drop). Each transport coalesced its own duplicates,
  // but the guards were separate ledgers: an HTTP job and a /ws/launch terminal with
  // the same spec provisioned two machines. The overlap must refuse cross-transport,
  // in both orders; after settle/exit the same spec launches again on either.
  rmSync(countFile, { force: true });
  await Bun.write(launchGateFile, "held");
  const spec = encodeURIComponent(JSON.stringify({ dir: import.meta.dir, profile: "shell" }));
  const wsOpen = (suffix: string) =>
    new Promise<boolean>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/launch?spec=${spec}${suffix}`, { headers: { cookie: `sortie_manager=${token}`, origin: idemBase } } as unknown as string[]);
      let settled = false;
      ws.onopen = () => { settled = true; resolve(true); };
      ws.onerror = () => { if (!settled) resolve(false); };
      ws.onclose = () => { if (!settled) resolve(false); };
    });
  const httpOnce = () =>
    fetch(`${idemBase}/api/launch`, { method: "POST", headers: idemAuthed, body: JSON.stringify({ spec: { dir: import.meta.dir, profile: "shell" }, count: 1 }) });
  try {
    // HTTP first: the attached terminal for the same spec is refused while it runs.
    const httpFirst = httpOnce();
    for (let i = 0; i < 100 && launches() < 1; i++) await new Promise((r) => setTimeout(r, 20));
    expect(launches()).toBe(1);
    expect(await wsOpen("&idem=ws-vs-http")).toBe(false);
    expect(launches()).toBe(1);
    rmSync(launchGateFile, { force: true });
    // The job frees the spec before it answers, so nothing is left to wait for.
    expect((await httpFirst).status).toBe(200);

    // Terminal first: the HTTP launch for the same spec is refused while it runs.
    await Bun.write(launchGateFile, "held");
    expect(await wsOpen("&idem=http-vs-ws")).toBe(true);
    for (let i = 0; i < 100 && launches() < 2; i++) await new Promise((r) => setTimeout(r, 20));
    expect(launches()).toBe(2);
    const refused = await httpOnce();
    expect(refused.status).toBe(409);
    expect(launches()).toBe(2);
    rmSync(launchGateFile, { force: true });
    await launchesEnded(2);

    // Deliberate relaunch after both settled: runs again on HTTP.
    expect((await httpOnce()).status).toBe(200);
    expect(launches()).toBe(3);
  } finally {
    rmSync(launchGateFile, { force: true });
  }
});

test("keyed component update replays a settled outcome: a lost-response retry does not re-install", async () => {
  const keyed = (key: string, mode: string) =>
    fetch(`${idemBase}/api/sessions/20261211-122115/components`, { method: "POST", headers: { ...idemAuthed, "idempotency-key": key }, body: JSON.stringify({ mode }) });
  rmSync(updateFile, { force: true });
  const first = await keyed("comp-op-1", "update");
  expect(first.status).toBe(200);
  const firstBody = await first.text();
  expect(updates()).toBe(1);
  const redo = await keyed("comp-op-1", "update");
  expect(redo.status).toBe(200);
  expect(await redo.text()).toBe(firstBody);
  expect(updates()).toBe(1);
  // Same key, different machine (different hash): conflicts, never runs. A `check`
  // ignores the key (coalesce-only, read-only), so it runs as a fresh check.
  const clash = await fetch(`${idemBase}/api/sessions/20261211-130000/components`, { method: "POST", headers: { ...idemAuthed, "idempotency-key": "comp-op-1" }, body: JSON.stringify({ mode: "update" }) });
  expect(clash.status).toBe(409);
  expect(updates()).toBe(1);
  // A failed update frees its key: the holder retry re-runs instead of replaying the failure.
  const failedKey = (key: string) =>
    fetch(`${idemBase}/api/sessions/20261211-130000/components`, { method: "POST", headers: { ...idemAuthed, "idempotency-key": key }, body: JSON.stringify({ mode: "update" }) });
  const f1 = await failedKey("comp-op-fail");
  expect(f1.status).toBe(200);
  expect(((await f1.json()) as { ok: boolean }).ok).toBe(false);
  const f2 = await failedKey("comp-op-fail");
  expect(f2.status).toBe(200);
  expect(((await f2.json()) as { ok: boolean }).ok).toBe(false);
});

test("a keyed terminal components update replays on a lost-socket retry: no second install, an HTTP retry replays too", async () => {
  rmSync(updateFile, { force: true });
  const termUpdate = (key: string) => new Promise<{ code: number | null; opened: boolean }>((resolve) => {
    const s = new WebSocket(`ws://127.0.0.1:${port}/ws/term?id=20261211-122115&kind=components&mode=update&idem=${key}`, { headers: { cookie: `sortie_manager=${token}`, origin: idemBase } } as unknown as string[]);
    let code: number | null = null;
    s.onmessage = (e) => { try { const m = JSON.parse(String(e.data)) as { t?: string; code?: number }; if (m.t === "exit") code = m.code ?? null; } catch { /* binary output */ } };
    let openedNow = false;
    let settled = false;
    s.onopen = () => { openedNow = true; };
    s.onerror = () => { if (!settled) { settled = true; resolve({ code, opened: openedNow }); } };
    s.onclose = () => { if (!settled) { settled = true; resolve({ code, opened: openedNow }); } };
  });
  const first = await termUpdate("comp-term-1");
  expect(first.opened).toBe(true);
  expect(first.code).toBe(0);
  expect(updates()).toBe(1);
  // Lost socket, same key: the settled outcome replays as the exit frame; no second install.
  const redo = await termUpdate("comp-term-1");
  expect(redo.opened).toBe(true);
  expect(redo.code).toBe(0);
  expect(updates()).toBe(1);
  // Same key, different machine: conflicts, never runs.
  const clash = await new Promise<boolean>((resolve) => {
    const s = new WebSocket(`ws://127.0.0.1:${port}/ws/term?id=20261211-130000&kind=components&mode=update&idem=comp-term-1`, { headers: { cookie: `sortie_manager=${token}`, origin: idemBase } } as unknown as string[]);
    s.onopen = () => { s.close(); resolve(true); };
    s.onerror = () => resolve(false);
  });
  expect(clash).toBe(false);
  expect(updates()).toBe(1);
  // A keyed HTTP retry of the terminal run replays the same outcome: both transports share the ledger.
  const httpRedo = await fetch(`${idemBase}/api/sessions/20261211-122115/components`, { method: "POST", headers: { ...idemAuthed, "idempotency-key": "comp-term-1" }, body: JSON.stringify({ mode: "update" }) });
  expect(httpRedo.status).toBe(200);
  expect(((await httpRedo.json()) as { ok: boolean }).ok).toBe(true);
  expect(updates()).toBe(1);
  // A new key is a new logical update and runs again.
  const again = await termUpdate("comp-term-2");
  expect(again.code).toBe(0);
  expect(updates()).toBe(2);
});

test("keyed terminal components replays release their streaming-cap slot: 300 lost-socket retries leave capacity intact", async () => {
  // Each replay claims the terminal cap slot at `open` and spawns nothing, so the
  // slot must come straight back with the exit frame: leaking one per retry meant
  // 256 lost-socket retries bricked every terminal/desktop stream for the server's
  // life (the cap, not the process, is what a client can exhaust by hand).
  for (let i = 0; i < 300; i++) {
    const redo = await new Promise<{ code: number | null; opened: boolean }>((resolve) => {
      const s = new WebSocket(`ws://127.0.0.1:${port}/ws/term?id=20261211-122115&kind=components&mode=update&idem=comp-term-1`, { headers: { cookie: `sortie_manager=${token}`, origin: idemBase } } as unknown as string[]);
      let code: number | null = null;
      let openedNow = false;
      let settled = false;
      s.onmessage = (e) => { try { const m = JSON.parse(String(e.data)) as { t?: string; code?: number }; if (m.t === "exit") code = m.code ?? null; } catch { /* binary output */ } };
      s.onopen = () => { openedNow = true; };
      s.onerror = () => { if (!settled) { settled = true; resolve({ code, opened: openedNow }); } };
      s.onclose = () => { if (!settled) { settled = true; resolve({ code, opened: openedNow }); } };
    });
    expect(redo.opened).toBe(true);
    expect(redo.code).toBe(0);
  }
  const beforeFresh = updates();
  // A fresh key still runs a real spawn past 256 replays: capacity survived.
  const again = await new Promise<{ code: number | null; opened: boolean }>((resolve) => {
    const s = new WebSocket(`ws://127.0.0.1:${port}/ws/term?id=20261211-122115&kind=components&mode=update&idem=comp-term-3`, { headers: { cookie: `sortie_manager=${token}`, origin: idemBase } } as unknown as string[]);
    let code: number | null = null;
    let openedNow = false;
    let settled = false;
    s.onmessage = (e) => { try { const m = JSON.parse(String(e.data)) as { t?: string; code?: number }; if (m.t === "exit") code = m.code ?? null; } catch { /* binary output */ } };
    s.onopen = () => { openedNow = true; };
    s.onerror = () => { if (!settled) { settled = true; resolve({ code, opened: openedNow }); } };
    s.onclose = () => { if (!settled) { settled = true; resolve({ code, opened: openedNow }); } };
  });
  expect(again.opened).toBe(true);
  expect(again.code).toBe(0);
  expect(updates()).toBe(beforeFresh + 1);
});

test("component updates coalesce: concurrent duplicates run once, a later update runs again", async () => {
  const post = (mode: string) =>
    fetch(`${idemBase}/api/sessions/20261211-122115/components`, { method: "POST", headers: idemAuthed, body: JSON.stringify({ mode }) });
  rmSync(updateFile, { force: true });
  const before = launches();
  const [a, b] = await Promise.all([post("update"), post("update")]);
  expect(a.status).toBe(200);
  expect(b.status).toBe(200);
  expect(await a.text()).toBe(await b.text());
  expect(updates()).toBe(1);
  expect((await post("update")).status).toBe(200);
  expect(updates()).toBe(2);
  // Terminal components update claims the same key: while it runs, the HTTP update is refused.
  // The wrapper sleeps while the gate file exists, so the terminal proc (and its claim, held
  // until proc exit in server.ts) stays live deterministically — no race on the fake's exit.
  writeFileSync(gateFile, "held\n");
  const ws = await new Promise<{ ws: WebSocket; ok: boolean }>((resolve) => {
    const s = new WebSocket(`ws://127.0.0.1:${port}/ws/term?id=20261211-122115&kind=components&mode=update`, { headers: { cookie: `sortie_manager=${token}`, origin: idemBase } } as unknown as string[]);
    s.onopen = () => resolve({ ws: s, ok: true });
    s.onerror = () => resolve({ ws: s, ok: false });
  });
  expect(ws.ok).toBe(true);
  try {
    // Wait until the gated update has actually started (wrapper recorded it), so the
    // claim is certainly held, then pin both refusals: HTTP coalesce sees the claim
    // entry and answers 409 mismatch; a second terminal socket never opens.
    const deadline = Date.now() + 5_000;
    while (updates() < 3 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
    expect(updates()).toBe(3);
    const during = await post("update");
    expect(during.status).toBe(409);
    expect(updates()).toBe(3); // refused, not run: a second remote update would race the renames
    const dup = await new Promise<boolean>((resolve) => {
      const s = new WebSocket(`ws://127.0.0.1:${port}/ws/term?id=20261211-122115&kind=components&mode=update`, { headers: { cookie: `sortie_manager=${token}`, origin: idemBase } } as unknown as string[]);
      s.onopen = () => {
        s.close();
        resolve(true);
      };
      s.onerror = () => resolve(false);
    });
    expect(dup).toBe(false);
  } finally {
    rmSync(gateFile, { force: true });
    ws.ws.close();
  }
  expect(launches()).toBe(before);
  expect(existsSync(gateFile)).toBe(false);
});

const rms = () => {
  try { return readFileSync(rmFile, "utf8").split("\n").filter(Boolean).length; } catch { return 0; }
};

test("release under one Idempotency-Key runs rm once: duplicates replay, a new payload conflicts", async () => {
  rmSync(rmFile, { force: true });
  const keyed = (key: string, force?: boolean) =>
    fetch(`${idemBase}/api/sessions/20261211-122115/release`, { method: "POST", headers: { ...idemAuthed, "idempotency-key": key }, body: JSON.stringify(force === undefined ? {} : { force }) });
  const [a, b] = await Promise.all([keyed("rel-op-1"), keyed("rel-op-1")]);
  expect(a.status).toBe(502);
  expect(b.status).toBe(502);
  expect(await a.text()).toBe(await b.text());
  expect(rms()).toBe(1);
  // The rm failed (fake refuses): the settled failure frees its own key, so the page's
  // held-key retry re-runs rm instead of replaying the refusal for the whole window.
  const redo = await keyed("rel-op-1");
  expect(redo.status).toBe(502);
  expect(rms()).toBe(2);
  // The predecessor failed and freed its key, so the forced payload runs under the same
  // key instead of conflicting with the dead one (the page's force path reuses its key).
  const forced = await keyed("rel-op-1", true);
  expect(forced.status).toBe(502);
  expect(rms()).toBe(3);
  await keyed("rel-op-2");
  expect(rms()).toBe(4);
});

const pulls = () => {
  try {
    return readFileSync(pullFile, "utf8").split("\n").filter(Boolean).length;
  } catch {
    return 0;
  }
};

test("pull under one Idempotency-Key runs once: a lost-response retry replays, a different machine conflicts", async () => {
  rmSync(pullFile, { force: true });
  const keyed = (key: string, id: string) =>
    fetch(`${idemBase}/api/sessions/${id}/pull`, { method: "POST", headers: { ...idemAuthed, "idempotency-key": key }, body: "{}" });
  const first = await keyed("pull-op-1", "20261211-122115");
  expect(first.status).toBe(200);
  const firstBody = await first.text();
  expect(pulls()).toBe(1);
  const redo = await keyed("pull-op-1", "20261211-122115");
  expect(redo.status).toBe(200);
  expect(await redo.text()).toBe(firstBody);
  expect(pulls()).toBe(1);
  expect((await keyed("pull-op-1", "20261211-122116")).status).toBe(409);
  expect(pulls()).toBe(1);
});

test("pull keyed and unkeyed duplicates arriving together run once: only the first execution pulls", async () => {
  rmSync(pullFile, { force: true });
  writeFileSync(launchGateFile, "held\n");
  try {
    const keyed = fetch(`${idemBase}/api/sessions/20261211-122115/pull`, { method: "POST", headers: { ...idemAuthed, "idempotency-key": "pull-cross-1" }, body: "{}" });
    const deadline = Date.now() + 5_000;
    while (pulls() < 1 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
    expect(pulls()).toBe(1);
    const unkeyed = fetch(`${idemBase}/api/sessions/20261211-122115/pull`, { method: "POST", headers: idemAuthed, body: "{}" });
    const otherKeyed = fetch(`${idemBase}/api/sessions/20261211-122115/pull`, { method: "POST", headers: { ...idemAuthed, "idempotency-key": "pull-cross-2" }, body: "{}" });
    rmSync(launchGateFile, { force: true });
    const [a, b, c] = await Promise.all([keyed, unkeyed, otherKeyed]);
    expect([a.status, b.status, c.status]).toEqual([200, 200, 200]);
    expect(pulls()).toBe(1);
  } finally {
    rmSync(launchGateFile, { force: true });
  }
});

test("a keyed HTTP components update during a terminal update is refused: the terminal claim guards both transports", async () => {
  rmSync(updateFile, { force: true });
  writeFileSync(gateFile, "held\n");
  const ws = await new Promise<{ ws: WebSocket; ok: boolean }>((resolve) => {
    const s = new WebSocket(`ws://127.0.0.1:${port}/ws/term?id=20261211-122115&kind=components&mode=update`, { headers: { cookie: `sortie_manager=${token}`, origin: idemBase } } as unknown as string[]);
    s.onopen = () => resolve({ ws: s, ok: true });
    s.onerror = () => resolve({ ws: s, ok: false });
  });
  expect(ws.ok).toBe(true);
  try {
    const deadline = Date.now() + 5_000;
    while (updates() < 1 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
    expect(updates()).toBe(1);
    const during = await fetch(`${idemBase}/api/sessions/20261211-122115/components`, { method: "POST", headers: { ...idemAuthed, "idempotency-key": "comp-cross-1" }, body: JSON.stringify({ mode: "update" }) });
    expect(during.status).toBe(409);
    expect(updates()).toBe(1);
  } finally {
    rmSync(gateFile, { force: true });
    ws.ws.close();
    // Draining wait: the gated wrapper of the terminal above polls the gate file
    // every 50 ms and exits once it is gone; its exit handler then releases the
    // claim. Poll a guarded keyed update until it runs (200, not 409) — bounded,
    // and each probe that runs finishes instantly now that the gate is open.
    const exitDeadline = Date.now() + 5_000;
    let freed = false;
    while (!freed && Date.now() < exitDeadline) {
      const probe = await fetch(`${idemBase}/api/sessions/20261211-122115/components`, { method: "POST", headers: { ...idemAuthed, "idempotency-key": `comp-probe-${Date.now()}` }, body: JSON.stringify({ mode: "update" }) });
      freed = probe.status === 200;
      if (!freed) await new Promise((r) => setTimeout(r, 25));
    }
    expect(freed).toBe(true);
    // The probe's own guarded claim is settled and spent, so the next test's
    // terminal claim takes over immediately (see DedupLedger.claim).
  }
});

test("a terminal components update during a keyed HTTP update is refused: the keyed run claims the terminal key", async () => {
  rmSync(updateFile, { force: true });
  writeFileSync(gateFile, "held\n");
  try {
    const httpP = fetch(`${idemBase}/api/sessions/20261211-122115/components`, { method: "POST", headers: { ...idemAuthed, "idempotency-key": "comp-cross-2" }, body: JSON.stringify({ mode: "update" }) });
    const deadline = Date.now() + 5_000;
    while (updates() < 1 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
    expect(updates()).toBe(1);
    const opened = await new Promise<boolean>((resolve) => {
      const s = new WebSocket(`ws://127.0.0.1:${port}/ws/term?id=20261211-122115&kind=components&mode=update`, { headers: { cookie: `sortie_manager=${token}`, origin: idemBase } } as unknown as string[]);
      s.onopen = () => {
        s.close();
        resolve(true);
      };
      s.onerror = () => resolve(false);
    });
    expect(opened).toBe(false);
    expect(updates()).toBe(1);
    rmSync(gateFile, { force: true });
    expect((await httpP).status).toBe(200);
    expect(updates()).toBe(1);
  } finally {
    rmSync(gateFile, { force: true });
  }
});

test("a replayed components retry that never upgrades leaves a running update's claim and its own replay alone", async () => {
  rmSync(updateFile, { force: true });
  const url = `/ws/term?id=20261211-122115&kind=components&mode=update`;
  const openWs = (suffix: string) => new Promise<{ ws: WebSocket; ok: boolean }>((resolve) => {
    const s = new WebSocket(`ws://127.0.0.1:${port}${url}${suffix}`, { headers: { cookie: `sortie_manager=${token}`, origin: idemBase } } as unknown as string[]);
    s.onopen = () => resolve({ ws: s, ok: true });
    s.onerror = () => resolve({ ws: s, ok: false });
  });
  const keyed = () => fetch(`${idemBase}/api/sessions/20261211-122115/components`, { method: "POST", headers: { ...idemAuthed, "idempotency-key": "comp-replay-1" }, body: JSON.stringify({ mode: "update" }) });
  expect((await keyed()).status).toBe(200);
  expect(updates()).toBe(1);
  writeFileSync(gateFile, "held\n");
  const running = await openWs("");
  try {
    expect(running.ok).toBe(true);
    const deadline = Date.now() + 5_000;
    while (updates() < 2 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
    expect(updates()).toBe(2);
    // The settled key's retry reaches the route as a plain GET: nothing to upgrade, nothing claimed.
    expect((await fetch(`${idemBase}${url}&idem=comp-replay-1`, { headers: idemAuthed })).status).toBe(400);
    const dup = await openWs("");
    dup.ws.close();
    expect(dup.ok, "a second update while the first still runs").toBe(false);
    const replay = await openWs("&idem=comp-replay-1");
    await new Promise((r) => { replay.ws.onclose = r; });
    expect(updates(), "the settled key still replays").toBe(2);
  } finally {
    rmSync(gateFile, { force: true });
    running.ws.close();
  }
});

const prunes = () => {
  try {
    return readFileSync(pruneFile, "utf8").split("\n").filter(Boolean).length;
  } catch {
    return 0;
  }
};

test("prune under one Idempotency-Key runs once: a lost-response retry replays", async () => {
  rmSync(pruneFile, { force: true });
  const keyed = (key: string) =>
    fetch(`${idemBase}/api/prune`, { method: "POST", headers: { ...idemAuthed, "idempotency-key": key } });
  const first = await keyed("prune-op-1");
  expect(first.status).toBe(200);
  const firstBody = await first.text();
  const redo = await keyed("prune-op-1");
  expect(redo.status).toBe(200);
  expect(await redo.text()).toBe(firstBody);
  expect(prunes()).toBe(1);
});

const kills = () => {
  try {
    return readFileSync(killFile, "utf8").split("\n").filter(Boolean).length;
  } catch {
    return 0;
  }
};

test("kill under one Idempotency-Key sends one SIGTERM: a lost-response retry replays, a new payload conflicts", async () => {
  rmSync(killFile, { force: true });
  const keyed = (key: string, pid: number) =>
    fetch(`${idemBase}/api/sessions/20261211-122115/kill`, { method: "POST", headers: { ...idemAuthed, "idempotency-key": key }, body: JSON.stringify({ pid }) });
  const first = await keyed("kill-op-1", 4242);
  expect(first.status).toBe(200);
  const firstBody = await first.text();
  const redo = await keyed("kill-op-1", 4242);
  expect(redo.status).toBe(200);
  expect(await redo.text()).toBe(firstBody);
  expect(kills()).toBe(1);
  expect((await keyed("kill-op-1", 4243)).status).toBe(409);
  expect(kills()).toBe(1);
});

test("a keyed Nomad action that accepted nothing frees its key, so the held-key retry re-runs instead of replaying the 404", async () => {
  // The dialog holds one key across retries, so a settled null (the cluster's reply
  // carried no evaluation) must free it -- like pull/release/kill/prune -- or the retry
  // replays the 404 for the whole window and can never submit. nomad() returns null
  // only for a log target, so the freed path is pinned here at the ledger level the
  // forget wires into: a run whose value is null, forgotten, runs again under one key.
  const ledger = new DedupLedger<null>(60_000, 8, () => 0);
  let runs = 0;
  const run = async (): Promise<null> => {
    runs++;
    return null;
  };
  expect(await ledger.once("nomad-op", "h", run)).toEqual({ kind: "ran", value: null });
  // Without forget the duplicate replays; forget (the server's null branch) frees it.
  expect(await ledger.once("nomad-op", "h", run)).toEqual({ kind: "ran", value: null });
  expect(runs).toBe(1);
  ledger.forget("nomad-op", null);
  await new Promise((r) => setTimeout(r, 0));
  expect(await ledger.once("nomad-op", "h", run)).toEqual({ kind: "ran", value: null });
  expect(runs).toBe(2);
  // Wiring: the server forgets on the null outcome (and only there).
  expect(readFileSync("src/server.ts", "utf8")).toContain("if (clientKey && done.value === null) nomadActions.forget(clientKey, done.value)");
});

test("web launch and release submits hold one key per logical submit instead of minting per attempt", () => {
  const app = readFileSync("web/app.ts", "utf8");
  // Launch: key looked up by payload, cleared only on completion, never minted inline per attempt.
  expect(app).toContain("submitKey(launchSubmit");
  expect(app).toContain("clearSubmitKey(launchSubmit");
  expect(app).not.toMatch(/"idempotency-key": crypto\.randomUUID\(\)/);
  expect(app).not.toMatch(/idem: crypto\.randomUUID\(\)/);
  // Release (single, forced, bulk): keyed and held across retries per machine.
  expect(app).toContain("submitKey(releaseSubmits");
  expect(app).toContain("clearSubmitKey(releaseSubmits");
  // Bulk update: keyed per machine and held across a failed retry, cleared on success.
  expect(app).toContain("submitKey(updateSubmits");
  expect(app).toContain("clearSubmitKey(updateSubmits");
  // Pull (single and bulk), kill and prune: one held key per logical submit, cleared on
  // success, so a lost-response retry replays server-side instead of re-running the
  // fetch, the signal, or the prune. Kill scopes by machine so two rows of one machine
  // cannot share a key; prune has no payload beyond the fleet-wide call itself.
  expect(app).toContain("submitKey(pullSubmits");
  expect(app).toContain("clearSubmitKey(pullSubmits");
  expect(app).toContain("submitKey(pruneSubmits");
  expect(app).toContain("clearSubmitKey(pruneSubmits");
  // Nomad run/stop: one key per submit in the lazy module, held across a failed
  // submit, cleared on success; never minted inline per attempt.
  const nomad = readFileSync("web/nomad.ts", "utf8");
  expect(nomad).toContain('"idempotency-key": submitKey(`nomad:${job}`, payload)');
  expect(nomad).not.toMatch(/nomadSubmit\.key = crypto\.randomUUID\(\)/);
  expect(nomad).not.toMatch(/"idempotency-key": crypto\.randomUUID\(\)/);
  // Prune: the button disables itself for the submit, so a double-click cannot
  // confirm-and-run a second prune while the first is in flight.
  expect(app).toContain("pruneBtn.disabled = true");
  // Nomad run/stop: one key per job, the action is in the payload. A key per action let a submit whose
  // answer was lost be replayed after a stop: "Submitted", with the job still stopped.
  expect(nomad).toContain("submitKey(");
  expect(nomad).toContain("clearSubmitKey(");
  expect(nomad).toContain("clearSubmitKey(`nomad:${job}`)");
  expect(nomad).not.toContain("nomad:${job}:${action}");
  expect(app).toContain("mountNomad(jobs, api, ask, fillSelect, errMessage");
  // Nomad keys live in their own map: a fleet poll prunes the release and update maps to session
  // ids, which dropped a held Nomad key and let a lost-response retry run twice.
  expect(app).toContain("(s, p) => submitKey(nomadSubmits, s, p), (s) => clearSubmitKey(nomadSubmits, s)");
  expect(app.match(/nomadSubmits/g)).toHaveLength(3);
  // A lost Nomad response holds its key: the only clear is after a successful
  // submit above, never in the catch, so the retry replays server-side.
  const submit = nomad.indexOf('"idempotency-key": submitKey(');
  const cleared = nomad.indexOf("clearSubmitKey(`nomad:${job}`)");
  const caught = nomad.indexOf("catch (e) {", submit);
  expect(submit).toBeGreaterThan(-1);
  expect(cleared).toBeGreaterThan(submit);
  expect(nomad.indexOf("clearSubmitKey(", caught)).toBe(-1);
});

test("a lost response keeps the submit key at every keyed submit, so the retry replays instead of executing twice", () => {
  const app = readFileSync("web/app.ts", "utf8");
  // One release predicate: clear unless the failure is a network/protocol ApiError (response possibly lost after execution).
  expect(app).toContain("function releaseSubmitKey(");
  expect(app).toContain("if (!(error instanceof ApiError)");
  // Wired into every keyed submit's catch: bulk update/release/pull, single pull/release, forced release, kill, prune, launch queue.
  expect(app).toContain("releaseSubmitKey(updateSubmits, i.id, e)");
  expect(app).toContain("releaseSubmitKey(releaseSubmits, i.id, e)");
  expect(app).toContain("releaseSubmitKey(pullSubmits, i.id, e)");
  expect(app).toContain("releaseSubmitKey(pullSubmits, `kill:${i.id}`, e)");
  expect(app).toContain("releaseSubmitKey(releaseSubmits, i.id, e2)");
  expect(app).toContain('releaseSubmitKey(pruneSubmits, "prune", e)');
  expect(app).toContain("releaseSubmitKey(launchSubmit,");
  // The inline predicate is gone: queueLaunch goes through the shared helper.
  expect(app).not.toContain('if (!(e instanceof ApiError) || !["network", "protocol"].includes(e.kind)) clearSubmitKey(launchSubmit, "launch")');
  // Profile save/delete hold one key per name, released on failure. Two keys would let a save whose answer
  // was lost be replayed after a delete (the next test's server rule): "Saved", with no file.
  expect(app).toContain("submitKey(profileSubmits, name, putPayload)");
  expect(app).toContain("submitKey(profileSubmits, name, delPayload)");
  expect(app).toContain("releaseSubmitKey(profileSubmits, name, e)");
});

test("a keyed profile PUT replayed after DELETE does not resurrect it, and a keyed DELETE replays without re-trashing", async () => {
  const dir = mkdtempSync(join(import.meta.dir, "..", ".scratch", "manager-profile-idem-"));
  const cfg = { port: 0, sortie: join(import.meta.dir, "fixtures", "fake-sortie"), intervalS: 2, profilesDir: dir };
  const schema = await sortieJSON(cfg, ["schema"]);
  if (!schema.ok) throw new Error(schema.message);
  const server = startServer(cfg, parseSchema(schema.data), "fixture");
  try {
    const base = `http://127.0.0.1:${server.port}/api/profiles/demo`;
    const cookie = { cookie: "sortie_manager=fixture", origin: `http://127.0.0.1:${server.port}` };
    const script = "#!/bin/sh\necho hi\n";
    const put = (key: string) => fetch(base, { method: "PUT", headers: { ...cookie, "content-type": "application/json", "idempotency-key": key }, body: JSON.stringify({ script }) });
    const del = (key: string) => fetch(base, { method: "DELETE", headers: { ...cookie, "idempotency-key": key }, body: "{}" });
    expect((await put("put-key-1")).status).toBe(200);
    expect((await del("del-key-1")).status).toBe(200);
    // Replay of the landed PUT: same key, same payload — replayed, still deleted.
    expect((await put("put-key-1")).status).toBe(200);
    expect(existsSync(join(dir, "demo.sh"))).toBe(false);
    // Replay of the landed DELETE: no second trash copy.
    expect((await del("del-key-1")).status).toBe(200);
    expect(readdirSync(join(dir, ".trash"))).toHaveLength(1);
    // A fresh key is a deliberate new write: it runs again.
    expect((await put("put-key-2")).status).toBe(200);
    expect(existsSync(join(dir, "demo.sh"))).toBe(true);
  } finally { server.stopAll(); rmSync(dir, { recursive: true, force: true }); }
});
