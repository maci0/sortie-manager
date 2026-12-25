import { expect, test } from "bun:test";
import { mkdtempSync, readdirSync } from "node:fs";
import { DedupLedger, idempotencyKey, validIdempotencyKey } from "../src/idempotency.ts";
import { bindProcessContext, clearProcessContext } from "../src/requestctx.ts";

test("DedupLedger refuses a retention or capacity that is no count", () => {
  // `size >= NaN` never holds, so a NaN or infinite capacity never evicts and the
  // ledger grows without bound; a negative or fractional ttl expires entries too
  // early. A ttl of 0 (expire at once, as in the fuzz model) and a capacity of 1
  // are valid.
  for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
    expect(() => new DedupLedger<string>(bad, 8), String(bad)).toThrow("dedup ttl must be a non-negative integer");
  }
  for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
    expect(() => new DedupLedger<string>(60_000, bad), String(bad)).toThrow("dedup capacity must be a positive integer");
  }
  expect(new DedupLedger<string>(0, 1)).toBeInstanceOf(DedupLedger);
});

test("DedupLedger keeps a settled entry for its ttl when the clock steps back", async () => {
  // Production is monotonic; replays inject `cfg.now`, which can step back. The
  // entry must neither expire at the earlier reading nor outlive stamp + ttl.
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

test("DedupLedger: a duplicate that arrives before the run's first await joins that run", async () => {
  // The claim is stored before `run` is called, so a `run` that calls the ledger again
  // before its first await joins its own entry. The joiner must get the result, or the
  // error when `run` throws synchronously, and not a null placeholder.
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
  // The joiner settles one promise hop later.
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
  expect(await ledger.once("k", "h", run)).toEqual({ kind: "ran", value: "run-1" });
  expect(runs).toBe(1);
  // Another key is another operation.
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
  // In flight there is nothing to forget: the duplicate still joins.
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
  // Settled, and the caller's own value: the key is free, so the retry runs.
  ledger.forget("k", v1);
  await new Promise((r) => setTimeout(r, 0));
  expect(await ledger.once("k", "h", run)).toEqual({ kind: "ran", value: { n: 2 } });
  expect(runs).toBe(2);
  // The value of an earlier holder frees nothing.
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
  // The cap is 2: "b" was pruned as expired, and "c" evicts the oldest entry.
  await ledger.once("c", "h", run);
  expect(await ledger.once("c", "different", run)).toEqual({ kind: "mismatch" });
  // "d" evicts "a", now the oldest, so its key runs again instead of mismatching.
  await ledger.once("d", "h", run);
  expect((await ledger.once("a", "different", run)).kind).toBe("ran");
});

test("a stale claim holder cannot free its successor's claim, and the cap never evicts in-flight work", async () => {
  // Holder 1's claim expires, holder 2 takes over, and holder 1 exits last.
  let t = 0;
  const claims = new DedupLedger<string>(100, 8, () => t);
  const claim1 = claims.claimScoped(null, "k", "h");
  expect(claim1.verdict).toBe("claimed");
  t = 200;
  const second = claims.claimScoped(null, "k", "h");
  expect(second.verdict).toBe("claimed");
  // Holder 1 releases with its own token, so the claim of holder 2 for the same payload stands.
  claims.release("k", claim1.verdict === "claimed" ? claim1.token : undefined);
  expect(claims.claimScoped(null, "k", "h").verdict).toBe("hit");
  claims.release("k", second.verdict === "claimed" ? second.token : undefined);
  expect(claims.claimScoped(null, "k", "h").verdict).toBe("claimed");

  // With a cap of 1, evicting a run in flight for another key would let a duplicate run the
  // side effect a second time.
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

test("DedupLedger.guarded runs an operation once at a time, whatever the key, and lets a later one run", async () => {
  let runs = 0;
  let release!: (v: string) => void;
  const slow = new Promise<string>((r) => (release = r));
  const ledger = new DedupLedger<string>(60_000, 8, () => 0);
  const run = async () => {
    runs++;
    return slow;
  };
  const first = ledger.guarded("client-a", "op", "h", run);
  // Duplicates without a key or with another one join the run in flight and get its
  // outcome.
  const unkeyed = ledger.guarded(null, "op", "h", run);
  const otherKeyed = ledger.guarded("client-b", "op", "h", run);
  expect(await ledger.guarded("client-c", "op", "h2", run)).toEqual({ kind: "mismatch" });
  release("done");
  expect(await first).toEqual({ kind: "ran", value: "done" });
  expect(await unkeyed).toEqual({ kind: "ran", value: "done" });
  expect(await otherKeyed).toEqual({ kind: "ran", value: "done" });
  expect(runs).toBe(1);
  // The joiner's own key replays the outcome too.
  expect(await ledger.guarded("client-b", "op", "h", run)).toEqual({ kind: "ran", value: "done" });
  expect(runs).toBe(1);
  // The claim of a settled operation is spent: a call with a fresh key runs, and the
  // terminal's claimScoped takes over.
  expect(await ledger.guarded("client-d", "op", "h", async () => {
    runs++;
    return "again";
  })).toEqual({ kind: "ran", value: "again" });
  expect(runs).toBe(2);
  expect(ledger.claimScoped(null, "op", "h").verdict).toBe("claimed");
});

test("a guarded run longer than the retention window still joins duplicates, and its replay window starts when it settles", async () => {
  // A pull may take 20 minutes and the window is 10: a duplicate must not start a
  // second pull in the same checkout.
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
  // A terminal claims the same operation: still held.
  expect(ledger.claimScoped(null, "op", "h").verdict).toBe("hit");
  release("done");
  for (const joined of [first, unkeyed, otherKeyed]) expect(await joined).toEqual({ kind: "ran", value: "done" });
  // The answer to such a long run can be lost too, and the retry replays it.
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
  // The terminal has no outcome to join, so the retry was refused as a reused key.
  const held = ledger.claimScoped(null, "op", "h");
  expect(await ledger.guarded("client-a", "op", "h", again)).toEqual({ kind: "ran", value: "first" });
  if (held.verdict === "claimed") ledger.release("op", held.token);
  // Another caller's run holds it: the retry must get its own outcome, not that run's.
  const other = ledger.guarded("client-b", "op", "h", async () => "second");
  expect(await ledger.guarded("client-a", "op", "h", again)).toEqual({ kind: "ran", value: "first" });
  expect(await other).toEqual({ kind: "ran", value: "second" });
  // A key that was used for another payload conflicts and does not join the running one.
  const third = ledger.guarded(null, "op", "h3", async () => "third");
  expect(await ledger.guarded("client-a", "op", "h3", again)).toEqual({ kind: "mismatch" });
  expect(await third).toEqual({ kind: "ran", value: "third" });
});

test("settled guarded operations do not use up the replay capacity", async () => {
  // A settled operation left a spent claim that the cap could not evict, so
  // after `maxEntries` operations every call evicted all the kept replays.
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

test("a refreshed claim outlives its first TTL, and an old holder cannot refresh its successor's", () => {
  // A terminal launch or a slow component install can take longer than the TTL. An expired
  // claim would let a duplicate with the same key start a second machine, or a second
  // installer that renames the same files.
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
  // Without a refresh it expires, so a holder that vanished does not block the key for good.
  t = 300;
  expect(ledger.claimScoped(null, "k", "h").verdict).toBe("claimed");
  // Holder 1 refreshes on its way out; the successor's claim still expires on its own
  // clock.
  ledger.refresh("k", token);
  t = 500;
  expect(ledger.claimScoped(null, "k", "h").verdict).toBe("claimed");
  // In the server, the launch claim is refreshed when its terminal exits, and the
  // components claim while its terminal runs.
  const server = readFileSync("src/server.ts", "utf8");
  expect(server).toContain("wsLaunches.refresh(d.idempotencyKey, d.claimToken)");
  expect(server).toContain("componentUpdates.refresh(coalesceKey, d.coalesceToken)");
});

test("claimScoped guards an operation across keys, and the client's own key outlives the operation's claim", () => {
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

test("a failure while storing a joiner's replay is logged", async () => {
  // Nobody awaits the replay that is stored under the joiner's own key. When it
  // fails (here the clock throws on that read, after the join read it fine), a
  // line names both keys and the joiner still gets the joined value.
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
import { until } from "./fixtures/until.ts";

// Records every `run|up` that the server executes, then delegates.
const countFile = join(import.meta.dir, "..", ".scratch", "test-launch-count");
const wrapper = join(import.meta.dir, "..", ".scratch", "counting-sortie");
const updateFile = join(import.meta.dir, "..", ".scratch", "test-update-count");
const rmFile = join(import.meta.dir, "..", ".scratch", "test-rm-count");
const pullFile = join(import.meta.dir, "..", ".scratch", "test-pull-count");
const pruneFile = join(import.meta.dir, "..", ".scratch", "test-prune-count");
const killFile = join(import.meta.dir, "..", ".scratch", "test-kill-count");
// While this file exists the wrapper's ssh branch sleeps and the terminal keeps
// its claim. Without it, the overlap depended on how fast the fake exits.
const gateFile = join(import.meta.dir, "..", ".scratch", "test-components-gate");
// The same for a launch: the run branch records the start, then sleeps.
const launchGateFile = join(import.meta.dir, "..", ".scratch", "test-launch-gate");
// While this file exists a launch ends with the exit code in it.
const launchExitFile = join(import.meta.dir, "..", ".scratch", "test-launch-exit");
const fake = join(import.meta.dir, "fixtures", "fake-sortie");
chmodSync(fake, 0o755);
await Bun.write(wrapper, `#!/usr/bin/env bash\nset -euo pipefail\nif [[ \${1:-} == -o && \${2:-} == json ]]; then shift 2; fi\ncase \${1:-} in\n  run|up) echo launch >> "${countFile}"; while [[ -e "${launchGateFile}" ]]; do sleep 0.05; done; if [[ -e "${launchExitFile}" ]]; then exit "$(< "${launchExitFile}")"; fi ;;\n  rm) echo rm >> "${rmFile}" ;;\n  pull) echo pull >> "${pullFile}"; while [[ -e "${launchGateFile}" ]]; do sleep 0.05; done ;;\n  prune) echo prune >> "${pruneFile}" ;;\n  ssh) for a in "$@"; do [[ $a == *"gauntlet update"* ]] && { echo update >> "${updateFile}"; while [[ -e "${gateFile}" ]]; do sleep 0.05; done; break; }; done; for a in "$@"; do case "$a" in *"kill 4242"*) echo kill >> "${killFile}";; esac; done ;;\nesac\nexec "${fake}" -o json "$@"\n`);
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
  rmSync(launchExitFile, { force: true });
});
const idemBase = `http://127.0.0.1:${port}`;
const idemAuthed = { cookie: `sortie_manager=${token}`, origin: idemBase, "content-type": "application/json" };
/** Why a terminal socket was refused, "" when it was let in. A refused one opens too, then ends with code 1008. */
const refusal = (path: string) => new Promise<string>((resolve) => {
  const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, { headers: { cookie: `sortie_manager=${token}`, origin: idemBase } } as unknown as string[]);
  ws.onopen = () => ws.close();
  ws.onmessage = (e) => resolve(`frame before the close: ${String(e.data)}`);
  ws.onclose = (e) => resolve(e.code === 1008 ? e.reason : "");
});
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

test("identical launches without a key join while one is in flight, and a later one runs again", async () => {
  // curl, an old page or a retry can send no Idempotency-Key, and a double submit must
  // not start a second fleet. After the first has settled, the same call is a new
  // launch: there is no key to replay.
  rmSync(countFile, { force: true });
  rmSync(launchGateFile, { force: true });
  const unkeyed = () =>
    fetch(`${idemBase}/api/launch`, { method: "POST", headers: idemAuthed, body: JSON.stringify({ spec: { dir: import.meta.dir, profile: "shell" }, count: 1 }) });
  writeFileSync(launchGateFile, "held\n");
  try {
    const first = unkeyed();
    await until(() => launches() >= 1);
    expect(launches()).toBe(1);
    const dup = unkeyed();
    // Both requests are at the server, so the second has met the first in flight.
    await until(() => idemServer.pendingRequests >= 2);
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
  // After it settled the same call runs again. Only a key replays.
  expect((await unkeyed()).status).toBe(200);
  expect(launches()).toBe(2);
});

/** Waits until `n` launches have run and every launch client has exited, which is what frees the spec's guard. */
async function launchesEnded(n: number): Promise<void> {
  const live = async () => (await (await fetch(`${idemBase}/metrics`)).text()).match(/^sortie_manager_streams_live ([0-9]+)$/m)?.[1];
  await until(async () => launches() >= n && await live() === "0");
  expect(launches()).toBe(n);
  expect(await live()).toBe("0");
}

test("/ws/launch under one idem key provisions once; other shells are not affected", async () => {
  rmSync(countFile, { force: true });
  const spec = encodeURIComponent(JSON.stringify({ dir: import.meta.dir, profile: "shell" }));
  const wsOpen = async (suffix: string) => await refusal(`/ws/launch?spec=${spec}${suffix}`) === "";
  const [a, b] = await Promise.all([wsOpen("&idem=ws-op-1"), wsOpen("&idem=ws-op-1")]);
  expect([a, b].filter(Boolean)).toHaveLength(1);
  expect(await wsOpen("&idem=ws-op-1")).toBe(false); // sequential retry under the spent key
  const clashSpec = encodeURIComponent(JSON.stringify({ dir: import.meta.dir, profile: "shell", message: "other" }));
  expect(await refusal(`/ws/launch?spec=${clashSpec}&idem=ws-op-1`)).toBe("a different launch already used this idempotency-key");
  await launchesEnded(1);
  // Told why, without an exit frame: the page then keeps its key.
  expect(await refusal(`/ws/launch?spec=${spec}&idem=ws-op-1`)).toBe("launch already in progress or completed under this idempotency-key");
  // Without a key only overlapping duplicates are refused, because the guard is freed
  // when the launch exits. The first socket is closed on open: wait for that exit
  // before the second one, or it overlaps and is refused.
  expect(await wsOpen("")).toBe(true);
  await launchesEnded(2);
  expect(await wsOpen("")).toBe(true);
  await launchesEnded(3);
});

test("/ws/launch frees the key of a launch that sortie refused, so a page that lost its socket can launch again", async () => {
  rmSync(countFile, { force: true });
  const spec = encodeURIComponent(JSON.stringify({ dir: import.meta.dir, profile: "shell" }));
  try {
    // 1 to 127 and 130 (Ctrl-C) are sortie's own answer; 143 is a client killed by a signal, which may have started the machine.
    for (const [i, [code, retry]] of ([[1, ""], [127, ""], [130, ""], [143, "launch already in progress or completed under this idempotency-key"]] as const).entries()) {
      writeFileSync(launchExitFile, String(code));
      expect(await refusal(`/ws/launch?spec=${spec}&idem=ws-exit-${code}`)).toBe("");
      await launchesEnded(2 * i + 1);
      expect(await refusal(`/ws/launch?spec=${spec}&idem=ws-exit-${code}`), `exit ${code}`).toBe(retry);
      await launchesEnded(retry ? 2 * i + 1 : 2 * i + 2);
    }
  } finally {
    rmSync(launchExitFile, { force: true });
  }
});

test("/ws/launch starts one machine for overlapping duplicates, with other keys or none, and runs again after the exit", async () => {
  rmSync(countFile, { force: true });
  await Bun.write(launchGateFile, "held");
  try {
    const spec = encodeURIComponent(JSON.stringify({ dir: import.meta.dir, profile: "shell" }));
    const wsOpen = async (suffix: string) => await refusal(`/ws/launch?spec=${spec}${suffix}`) === "";
    const first = wsOpen("&idem=ws-cross-a");
    expect(await first).toBe(true);
    await until(() => launches() >= 1);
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
  // The page chooses HTTP provisioning or an attached terminal per submit, so the
  // same launch can arrive on both (a second tab, a changed attach toggle, a retry
  // after a lost socket). With a ledger for each, an HTTP job and a terminal with the
  // same spec started two machines.
  rmSync(countFile, { force: true });
  await Bun.write(launchGateFile, "held");
  const spec = encodeURIComponent(JSON.stringify({ dir: import.meta.dir, profile: "shell" }));
  const wsOpen = async (suffix: string) => await refusal(`/ws/launch?spec=${spec}${suffix}`) === "";
  const httpOnce = () =>
    fetch(`${idemBase}/api/launch`, { method: "POST", headers: idemAuthed, body: JSON.stringify({ spec: { dir: import.meta.dir, profile: "shell" }, count: 1 }) });
  try {
    // HTTP first: the attached terminal for the same spec is refused.
    const httpFirst = httpOnce();
    await until(() => launches() >= 1);
    expect(launches()).toBe(1);
    expect(await wsOpen("&idem=ws-vs-http")).toBe(false);
    expect(launches()).toBe(1);
    rmSync(launchGateFile, { force: true });
    // The job frees the spec before it answers, so nothing is left to wait for.
    expect((await httpFirst).status).toBe(200);

    // Terminal first: the HTTP launch for the same spec is refused.
    await Bun.write(launchGateFile, "held");
    expect(await wsOpen("&idem=http-vs-ws")).toBe(true);
    await until(() => launches() >= 2);
    expect(launches()).toBe(2);
    const refused = await httpOnce();
    expect(refused.status).toBe(409);
    expect(launches()).toBe(2);
    rmSync(launchGateFile, { force: true });
    await launchesEnded(2);

    // Both have settled: the same spec runs again.
    expect((await httpOnce()).status).toBe(200);
    expect(launches()).toBe(3);
  } finally {
    rmSync(launchGateFile, { force: true });
  }
});

test("a keyed component update replays its outcome when the response was lost", async () => {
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
  // The same key for another machine conflicts and does not run. A `check` only
  // reads, ignores the key and runs again.
  const clash = await fetch(`${idemBase}/api/sessions/20261211-130000/components`, { method: "POST", headers: { ...idemAuthed, "idempotency-key": "comp-op-1" }, body: JSON.stringify({ mode: "update" }) });
  expect(clash.status).toBe(409);
  expect(updates()).toBe(1);
  // A failed update frees its key, so the retry runs.
  const failedKey = (key: string) =>
    fetch(`${idemBase}/api/sessions/20261211-130000/components`, { method: "POST", headers: { ...idemAuthed, "idempotency-key": key }, body: JSON.stringify({ mode: "update" }) });
  const f1 = await failedKey("comp-op-fail");
  expect(f1.status).toBe(200);
  expect(((await f1.json()) as { ok: boolean }).ok).toBe(false);
  const f2 = await failedKey("comp-op-fail");
  expect(f2.status).toBe(200);
  expect(((await f2.json()) as { ok: boolean }).ok).toBe(false);
});

test("a keyed component update in a terminal replays its outcome after a lost socket, over HTTP too", async () => {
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
  // The outcome comes back as the exit frame, with no second install.
  const redo = await termUpdate("comp-term-1");
  expect(redo.opened).toBe(true);
  expect(redo.code).toBe(0);
  expect(updates()).toBe(1);
  // The same key for another machine conflicts and does not run.
  expect(await refusal("/ws/term?id=20261211-130000&kind=components&mode=update&idem=comp-term-1")).toBe("a different component update already used this idempotency-key");
  expect(updates()).toBe(1);
  // Both transports share the ledger.
  const httpRedo = await fetch(`${idemBase}/api/sessions/20261211-122115/components`, { method: "POST", headers: { ...idemAuthed, "idempotency-key": "comp-term-1" }, body: JSON.stringify({ mode: "update" }) });
  expect(httpRedo.status).toBe(200);
  expect(((await httpRedo.json()) as { ok: boolean }).ok).toBe(true);
  expect(updates()).toBe(1);
  // A new key is a new update.
  const again = await termUpdate("comp-term-2");
  expect(again.code).toBe(0);
  expect(updates()).toBe(2);
});

test("replays of a keyed component update in a terminal give back their stream slot", async () => {
  // A replay takes a slot at `open` and spawns nothing, so the slot must come back
  // with the exit frame. With one leaked per retry, 256 lost sockets ended every
  // terminal and desktop until a restart.
  for (let i = 0; i < 300; i++) {
    const redo = await new Promise<{ code: number | null; opened: boolean }>((resolve) => {
      const s = new WebSocket(`ws://127.0.0.1:${port}/ws/term?id=20261211-122115&kind=components&mode=update&idem=comp-term-1`, { headers: { cookie: `sortie_manager=${token}`, origin: idemBase } } as unknown as string[]);
      let code: number | null = null;
      let openedNow = false;
      let settled = false;
      s.onmessage = (e) => { try { const m = JSON.parse(String(e.data)) as { t?: string; code?: number }; if (m.t === "exit") { code = m.code ?? null; s.close(); } } catch { /* binary output */ } };
      s.onopen = () => { openedNow = true; };
      s.onerror = () => { if (!settled) { settled = true; resolve({ code, opened: openedNow }); } };
      s.onclose = () => { if (!settled) { settled = true; resolve({ code, opened: openedNow }); } };
    });
    expect(redo.opened).toBe(true);
    expect(redo.code).toBe(0);
  }
  const beforeFresh = updates();
  // After more than 256 replays a fresh key still spawns.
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

test("concurrent component updates run once, and a later one runs again", async () => {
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
  // The terminal update holds the claim until its process exits; the wrapper sleeps while the
  // gate file exists. The HTTP update is refused meanwhile.
  writeFileSync(gateFile, "held\n");
  const ws = await new Promise<{ ws: WebSocket; ok: boolean }>((resolve) => {
    const s = new WebSocket(`ws://127.0.0.1:${port}/ws/term?id=20261211-122115&kind=components&mode=update`, { headers: { cookie: `sortie_manager=${token}`, origin: idemBase } } as unknown as string[]);
    s.onopen = () => resolve({ ws: s, ok: true });
    s.onerror = () => resolve({ ws: s, ok: false });
  });
  expect(ws.ok).toBe(true);
  try {
    // The wrapper has recorded the update, so the claim is held: HTTP answers 409,
    // and a second terminal is told the same and ends.
    await until(() => updates() >= 3);
    expect(updates()).toBe(3);
    const during = await post("update");
    expect(during.status).toBe(409);
    // With a key of its own too: the key is new, the update runs.
    const keyed = await fetch(`${idemBase}/api/sessions/20261211-122115/components`, { method: "POST", headers: { ...idemAuthed, "idempotency-key": "comp-during-1" }, body: JSON.stringify({ mode: "update" }) });
    expect((await keyed.json() as { error: { message: string } }).error.message).toBe("a component update is already running on this machine");
    expect(updates()).toBe(3); // a second remote update would race the renames
    expect(await refusal("/ws/term?id=20261211-122115&kind=components&mode=update")).toBe("a component update is already running on this machine");
  } finally {
    rmSync(gateFile, { force: true });
    // Until the update has ended: a later test writes the gate again and would hold this one, and its claim, with it.
    await until(() => ws.ws.readyState === WebSocket.CLOSED);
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
  // The rm failed (the fake refuses). That frees its key, so the page's retry runs rm
  // again.
  const redo = await keyed("rel-op-1");
  expect(redo.status).toBe(502);
  expect(rms()).toBe(2);
  // The page forces under the same key, and the failed release has freed it.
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

test("pull under one Idempotency-Key runs once: a retry replays, a different machine conflicts", async () => {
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

test("pulls that arrive together, with a key or without, run once", async () => {
  rmSync(pullFile, { force: true });
  writeFileSync(launchGateFile, "held\n");
  try {
    const keyed = fetch(`${idemBase}/api/sessions/20261211-122115/pull`, { method: "POST", headers: { ...idemAuthed, "idempotency-key": "pull-cross-1" }, body: "{}" });
    await until(() => pulls() >= 1);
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

test("a keyed HTTP component update is refused while a terminal updates", async () => {
  rmSync(updateFile, { force: true });
  writeFileSync(gateFile, "held\n");
  const ws = await new Promise<{ ws: WebSocket; ok: boolean }>((resolve) => {
    const s = new WebSocket(`ws://127.0.0.1:${port}/ws/term?id=20261211-122115&kind=components&mode=update`, { headers: { cookie: `sortie_manager=${token}`, origin: idemBase } } as unknown as string[]);
    s.onopen = () => resolve({ ws: s, ok: true });
    s.onerror = () => resolve({ ws: s, ok: false });
  });
  expect(ws.ok).toBe(true);
  try {
    await until(() => updates() >= 1);
    expect(updates()).toBe(1);
    const during = await fetch(`${idemBase}/api/sessions/20261211-122115/components`, { method: "POST", headers: { ...idemAuthed, "idempotency-key": "comp-cross-1" }, body: JSON.stringify({ mode: "update" }) });
    expect(during.status).toBe(409);
    expect(updates()).toBe(1);
  } finally {
    rmSync(gateFile, { force: true });
    ws.ws.close();
    // The wrapper polls the gate file every 50 ms and exits once it is gone; its
    // exit frees the claim. Ask until the update runs (200 and not 409): with
    // the gate open it ends at once.
    await until(async () => (await fetch(`${idemBase}/api/sessions/20261211-122115/components`, { method: "POST", headers: { ...idemAuthed, "idempotency-key": `comp-probe-${Date.now()}` }, body: JSON.stringify({ mode: "update" }) })).status === 200);
    // The claim of this last update is spent, so the terminal of the next test
    // takes over at once (see DedupLedger.claim).
  }
});

test("a terminal component update is refused while a keyed HTTP update runs", async () => {
  rmSync(updateFile, { force: true });
  writeFileSync(gateFile, "held\n");
  try {
    const httpP = fetch(`${idemBase}/api/sessions/20261211-122115/components`, { method: "POST", headers: { ...idemAuthed, "idempotency-key": "comp-cross-2" }, body: JSON.stringify({ mode: "update" }) });
    await until(() => updates() >= 1);
    expect(updates()).toBe(1);
    expect(await refusal("/ws/term?id=20261211-122115&kind=components&mode=update")).toBe("a component update is already running on this machine");
    expect(updates()).toBe(1);
    rmSync(gateFile, { force: true });
    expect((await httpP).status).toBe(200);
    expect(updates()).toBe(1);
  } finally {
    rmSync(gateFile, { force: true });
  }
});

test("a replayed component retry that never upgrades leaves the running update's claim and its own replay alone", async () => {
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
    await until(() => updates() >= 2);
    expect(updates()).toBe(2);
    // The retry comes as a plain GET: nothing to upgrade, nothing claimed.
    expect((await fetch(`${idemBase}${url}&idem=comp-replay-1`, { headers: idemAuthed })).status).toBe(400);
    expect(await refusal(url), "a second update while the first still runs").toBe("a component update is already running on this machine");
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

test("prune under one Idempotency-Key runs once, and a retry replays", async () => {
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

test("kill under one Idempotency-Key sends one SIGTERM: a retry replays, a new payload conflicts", async () => {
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

test("a keyed Nomad action that was not accepted frees its key", async () => {
  // The dialog keeps one key across retries. A null outcome (no evaluation in the
  // cluster's reply) must free it, as pull, release, kill and prune do, or every retry
  // in the window replays the 404. nomad() returns null only for a log target, so the
  // test calls the ledger directly and then checks that the server forgets.
  const ledger = new DedupLedger<null>(60_000, 8, () => 0);
  let runs = 0;
  const run = async (): Promise<null> => {
    runs++;
    return null;
  };
  expect(await ledger.once("nomad-op", "h", run)).toEqual({ kind: "ran", value: null });
  // Without forget the duplicate replays.
  expect(await ledger.once("nomad-op", "h", run)).toEqual({ kind: "ran", value: null });
  expect(runs).toBe(1);
  ledger.forget("nomad-op", null);
  await new Promise((r) => setTimeout(r, 0));
  expect(await ledger.once("nomad-op", "h", run)).toEqual({ kind: "ran", value: null });
  expect(runs).toBe(2);
  // The server forgets on the null outcome only.
  const server = readFileSync("src/server.ts", "utf8");
  expect(server).toContain("if (key && opts?.forgetWhen?.(done.value)) ledger.forget(key, done.value);");
  expect(server).toMatch(/guardedRoute\(nomadActions,[\s\S]*?forgetWhen:\s*\(v\)\s*=>\s*v\s*===\s*null/);
});

test("the page keeps one key per submit, not one per attempt", () => {
  const app = readFileSync("web/app.ts", "utf8") + readFileSync("web/launch.ts", "utf8");
  // Launch: the key is looked up by payload and cleared when the launch completes.
  expect(app).toContain("submitKey(launchSubmit");
  expect(app).toContain("clearSubmitKey(launchSubmit");
  expect(app).not.toMatch(/"idempotency-key": crypto\.randomUUID\(\)/);
  expect(app).not.toMatch(/idem: crypto\.randomUUID\(\)/);
  // Release (single, forced, several): one key per machine, kept across retries.
  expect(app).toContain("submitKey(releaseSubmits");
  expect(app).toContain("clearSubmitKey(releaseSubmits");
  // Update of several machines: one key per machine, kept after a failure and cleared after
  // success.
  expect(app).toContain("submitKey(updateSubmits");
  expect(app).toContain("clearSubmitKey(updateSubmits");
  // Pull, kill and prune: one key per submit, cleared after success, so a retry after a
  // lost response does not fetch, signal or prune again. Kill has the machine in its
  // key, so two rows of one machine do not share one; prune covers the whole fleet and
  // has no payload.
  expect(app).toContain("submitKey(pullSubmits");
  expect(app).toContain("clearSubmitKey(pullSubmits");
  expect(app).toContain("submitKey(pruneSubmits");
  expect(app).toContain("clearSubmitKey(pruneSubmits");
  // Nomad run and stop: the same, in the lazy module.
  const nomad = readFileSync("web/nomad.ts", "utf8");
  expect(nomad).toContain('"idempotency-key": submitKey(`nomad:${job}`, payload)');
  expect(nomad).not.toMatch(/nomadSubmit\.key = crypto\.randomUUID\(\)/);
  expect(nomad).not.toMatch(/"idempotency-key": crypto\.randomUUID\(\)/);
  // The prune button is disabled for the submit, so a double click cannot start
  // a second one.
  expect(app).toContain("pruneBtn.disabled = true");
  // Nomad has one key per job, and the action is in the payload. With a key per action, a submit whose
  // answer was lost was replayed after a stop: "Submitted", with the job still stopped.
  expect(nomad).toContain("submitKey(");
  expect(nomad).toContain("clearSubmitKey(");
  expect(nomad).toContain("clearSubmitKey(`nomad:${job}`)");
  expect(nomad).not.toContain("nomad:${job}:${action}");
  expect(app).toContain("mountNomad(jobs, api, ask, ");
  // Nomad keys have their own map: a fleet poll prunes the release and update maps to session
  // ids, which dropped a Nomad key and let a retry run twice.
  expect(app).toContain("(s, p) => submitKey(nomadSubmits, s, p), (s) => clearSubmitKey(nomadSubmits, s)");
  expect(app.match(/nomadSubmits/g)).toHaveLength(3);
  // The only clear is after a successful submit and never in the catch.
  const submit = nomad.indexOf('"idempotency-key": submitKey(');
  const cleared = nomad.indexOf("clearSubmitKey(`nomad:${job}`)");
  const caught = nomad.indexOf("catch (e) {", submit);
  expect(submit).toBeGreaterThan(-1);
  expect(cleared).toBeGreaterThan(submit);
  expect(nomad.indexOf("clearSubmitKey(", caught)).toBe(-1);
});

test("every keyed submit keeps its key when the response is lost", () => {
  const app = readFileSync("web/app.ts", "utf8") + readFileSync("web/launch.ts", "utf8");
  // The key is cleared unless the failure is a network or protocol ApiError: then the server may have run it.
  expect(app).toContain("function releaseSubmitKey(");
  expect(app).toContain("if (!answerLost(error)) clearSubmitKey(map, scope);");
  expect(app).toContain('error instanceof ApiError && ["network", "protocol"].includes(error.kind)');
  // The catch of every keyed submit: update, release and pull of several machines, pull and release of one (forced or
  // not), kill, prune, and the launch queue.
  expect(app).toContain("releaseSubmitKey(updateSubmits, i.id, e)");
  expect(app).toContain("releaseSubmitKey(releaseSubmits, i.id, e)");
  expect(app).toContain("releaseSubmitKey(pullSubmits, i.id, e)");
  expect(app).toContain("releaseSubmitKey(pullSubmits, `kill:${i.id}`, e)");
  expect(app).toContain('releaseSubmitKey(pruneSubmits, "prune", e)');
  expect(app).toContain("releaseSubmitKey(launchSubmit,");
  // queueLaunch uses the shared helper too.
  expect(app).not.toContain('if (!(e instanceof ApiError) || !["network", "protocol"].includes(e.kind)) clearSubmitKey(launchSubmit, "launch")');
  // Saving and deleting a profile share one key per name, freed on failure. With two keys, a save whose
  // answer was lost was replayed after a delete (the server's side is in the next test): "Saved", with no
  // file.
  const profiles = readFileSync("web/profiles.ts", "utf8");
  expect(profiles).toContain("submitKey(submits, name, putPayload)");
  expect(profiles).toContain("submitKey(submits, name, delPayload)");
  expect(profiles).toContain("releaseSubmitKey(submits, name, e)");
});

test("a keyed profile PUT that is replayed after a DELETE does not bring the profile back, and a replayed DELETE does not trash it twice", async () => {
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
    // The PUT again, with its key and payload: replayed, and the profile stays deleted.
    expect((await put("put-key-1")).status).toBe(200);
    expect(existsSync(join(dir, "demo.sh"))).toBe(false);
    // The DELETE again: no second copy in the trash.
    expect((await del("del-key-1")).status).toBe(200);
    expect(readdirSync(join(dir, ".trash"))).toHaveLength(1);
    // A fresh key is a new write.
    expect((await put("put-key-2")).status).toBe(200);
    expect(existsSync(join(dir, "demo.sh"))).toBe(true);
  } finally { server.stopAll(); rmSync(dir, { recursive: true, force: true }); }
});
