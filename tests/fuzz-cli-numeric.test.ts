/**
 * Seeded structure-aware fuzzing for the last unfuzzed untrusted-input
 * boundaries: the server CLI argv parser (`parseCliArgs`/`suggestedFlag`,
 * `src/server.ts` — the only entry point that runs before any config load,
 * so a crash or hang there strands scripts probing garbage), the numeric
 * splice into the remote collector script (`collectorScript`/`stallMsFor`,
 * `src/stats.ts`/`src/collector.ts` — a non-count spelling in `sleep N` or
 * an unsafe watchdog deadline names a number no caller chose), the live
 * token-rate readings (`ratePerS`/`addReading`, `src/metrics.ts` — fed by
 * scraped counters), the launch-copy count/argv pair (`copyCount`/
 * `detachedArgv`, `src/copies.ts`), and the injected-clock age helpers
 * (`ageOf`/`pastMs`, `src/clock.ts`). Every generator is paired with an
 * independent model (documented shapes/messages) or invariant (finite,
 * non-negative rate on counter-shaped readings; spliced sleep names the
 * value; a stepped clock never reads negative age), so a relaxed guard
 * (wider flag set, floor-toward-zero rate, unsafe product admitted,
 * count coerced) fails even while every fixed case in
 * `tests/cli.test.ts`/`tests/metrics.test.ts`/`tests/collector.test.ts`/
 * `tests/copies.test.ts` still passes. Set FUZZ_SEED / FUZZ_ITERS to
 * replay or extend. Failures print the inputs.
 */
import { expect, test } from "bun:test";
import { isAbsolute } from "node:path";
import { fuzzEnv, fuzzIters, pick, rng } from "./fixtures/fuzz-harness.ts";
import { stallMsFor } from "../src/collector.ts";
import { ageOf, pastMs } from "../src/clock.ts";
import { copyCount, detachedArgv } from "../src/copies.ts";
import { LaunchError } from "../src/launcherror.ts";
import { addReading, ratePerS, type Reading } from "../src/metrics.ts";
import { parseCliArgs, suggestedFlag, type CliParse } from "../src/cli.ts";
import { collectorScript } from "../src/stats.ts";

const SEED = fuzzEnv("FUZZ_SEED", 0x5eed);
const ITERS = fuzzIters(600);

// --- CLI model ---

const KNOWN = ["--help", "--version", "--backup-history", "--verify-history", "-h", "-V"] as const;

function modelDistance(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      cur.push(Math.min((prev[j] ?? 0) + 1, (cur[j - 1] ?? 0) + 1, (prev[j - 1] ?? 0) + cost));
    }
    prev = cur;
  }
  return prev[b.length] ?? 99;
}

function modelSuggested(arg: string): string | null {
  const fold = (s: string): string => s.normalize("NFC").toUpperCase().toLowerCase().toUpperCase().toLowerCase().replaceAll("\u03c2", "\u03c3");
  if (fold(arg) === "-v") return "-V";
  let best: string | null = null;
  let bestD = 99;
  for (const k of KNOWN) {
    const d = modelDistance(fold(arg), fold(k));
    const limit = k.startsWith("--") ? Math.max(1, Math.floor(k.length / 3)) : 0;
    if (d <= limit && d < bestD) { best = k; bestD = d; }
  }
  return best;
}

function modelCli(args: string[]): CliParse {
  const arg = args[0];
  if (arg === undefined) return { kind: "run" };
  if ((arg === "-h" || arg === "--help") && args.length === 1) return { kind: "help" };
  if ((arg === "-V" || arg === "--version") && args.length === 1) return { kind: "version" };
  if (arg === "-h" || arg === "--help" || arg === "-V" || arg === "--version") return { kind: "usage", message: `sortie-manager: ${arg} takes no other arguments` };
  if (arg.startsWith("--backup-history=")) return { kind: "usage", message: "sortie-manager: --backup-history takes a separate destination argument (not --backup-history=<dest>)" };
  if (arg.startsWith("--verify-history=")) return { kind: "usage", message: "sortie-manager: --verify-history takes a separate source argument (not --verify-history=<source>)" };
  if (arg.startsWith("--help=") || arg.startsWith("--version=")) return { kind: "usage", message: `sortie-manager: ${arg.slice(0, arg.indexOf("="))} takes no value` };
  if (arg === "--backup-history") {
    const dest = args[1];
    if (dest === undefined || !isAbsolute(dest) || dest.includes("\u0000")) return { kind: "usage", message: "sortie-manager: --backup-history requires an absolute destination path" };
    if (args.length !== 2) return { kind: "usage", message: "sortie-manager: --backup-history takes exactly one destination path" };
    return { kind: "backup-history", dest };
  }
  if (arg === "--verify-history") {
    const source = args[1];
    if (source === undefined || !isAbsolute(source) || source.includes("\u0000")) return { kind: "usage", message: "sortie-manager: --verify-history requires an absolute source path" };
    if (args.length !== 2) return { kind: "usage", message: "sortie-manager: --verify-history takes exactly one source path" };
    return { kind: "verify-history", source };
  }
  if (arg === "") return { kind: "usage", message: "sortie-manager: unknown argument: (empty)" };
  const hint = modelSuggested(arg);
  return { kind: "usage", message: hint ? `sortie-manager: unknown argument: ${arg} (did you mean ${hint}?)` : `sortie-manager: unknown argument: ${arg}` };
}

const FLAG_POOL = [
  "--help", "--version", "--backup-history", "--verify-history", "-h", "-V", "-v", "--hlep", "--verson", "--HELP",
  "--backup-histori", "--backup-history=", "--backup-history=/tmp/x", "--verify-histori", "--verify-history=", "--verify-history=/tmp/x", "--help=foo", "--help=",
  "--version=", "--version=x", "--he", "--h", "--", "-", "", "serve", "--port=9999", "--bogus",
  "--BACKUP-HISTORY", "--backup-historyx", "---help", "--helpp", "-H", "-x", "--help ", " --help",
  "--versio", "--backup", "-hv", "help", "x".repeat(50), "--VER\u017fION", "--HE\u0131P", "--he\u0301lp", "--\u212aELP", "é--help", "--héllo",
] as const;
const DEST_POOL = [
  undefined, "", "/tmp/snapshot.db", "/tmp/a.db", "relative.db", "rel/path", "/tmp/a.db\u0000x",
  "/", "//double", "/abs/path with space", "/üñïçødé.db", "./dot.db", "../up.db", "C:\\win.db",
] as const;
const EXTRA_POOL = [undefined, "extra", "--help", "", "/tmp/second.db"] as const;

function fuzzArgs(rand: () => number): string[] {
  const roll = rand();
  if (roll < 0.12) return [];
  const first = pick(rand, FLAG_POOL);
  const args: string[] = [first];
  if (first === "--backup-history" || first === "--verify-history") {
    const dest = pick(rand, DEST_POOL);
    if (dest !== undefined) args.push(dest);
  } else if (rand() < 0.4) {
    args.push(pick(rand, ["extra", "--help", "/tmp/x", ""] as const));
  }
  if (args.length > 1 && rand() < 0.25) args.push(pick(rand, EXTRA_POOL) ?? "extra");
  // Occasional byte-level mutation of a known flag: catches a widened
  // exact-match set or a dropped `=`-joined branch.
  if (args.length && rand() < 0.3) {
    const base = pick(rand, FLAG_POOL);
    const at = Math.floor(rand() * (base.length + 1));
    args[0] = base.slice(0, at) + pick(rand, ["=", "-", "x", " ", "=", "\u0000"] as const) + base.slice(at);
  }
  return args;
}

test("fuzz: parseCliArgs and suggestedFlag match the independent model on generated argv", () => {
  const rand = rng(SEED ^ 0xc11);
  const kinds = new Set<string>();
  let longChecked = 0;
  for (let i = 0; i < ITERS; i++) {
    const args = fuzzArgs(rand);
    const where = `iter ${i} seed ${SEED} args ${JSON.stringify(args).slice(0, 200)}`;
    let got: CliParse | null = null;
    try {
      got = parseCliArgs(args);
    } catch (e) {
      throw new Error(`${where} threw: ${e instanceof Error ? e.message : String(e)}`);
    }
    expect(got, where).toEqual(modelCli(args));
    kinds.add(got.kind);
    const firstArg = args[0];
    if (firstArg !== undefined) expect(suggestedFlag(firstArg), `${where} suggestion`).toBe(modelSuggested(firstArg));
    // A verify-history verdict carries its source verbatim, and only
    // ever names an absolute, NUL-free path (model and parser agree).
    if (got.kind === "verify-history") {
      expect(isAbsolute(got.source)).toBe(true);
      expect(got.source.includes("\u0000")).toBe(false);
    }
    // A backup-history verdict carries its destination verbatim, and only
    // as the single absolute, NUL-free second argument.
    if (got.kind === "backup-history") {
      expect(args.length, `${where} backup arity`).toBe(2);
      expect(got.dest, `${where} backup dest`).toBe(args[1] as string);
      expect(isAbsolute(got.dest), `${where} backup absolute`).toBe(true);
      expect(got.dest.includes("\u0000"), `${where} backup NUL-free`).toBe(false);
    }
    // Promptness on long hostile spellings: suggestedFlag is O(n * |known|)
    // edit distance, pinned prompt (generous bound, still catches a hang).
    if (i % 100 === 0) {
      const longArg = `--${"x".repeat(2000 + Math.floor(rand() * 3000))}`;
      const t0 = Date.now();
      expect(suggestedFlag(longArg), `${where} long suggestion`).toBeNull();
      expect(parseCliArgs([longArg]).kind, `${where} long parse`).toBe("usage");
      expect(Date.now() - t0, `${where} long prompt`).toBeLessThan(5000);
      longChecked++;
    }
  }
  // Guard against a generator collapse that never reaches the real modes.
  expect(longChecked, "long argv exercised").toBeGreaterThan(0);
  for (const k of ["run", "help", "version", "backup-history", "verify-history", "usage"]) expect(kinds.has(k), `kind ${k} exercised`).toBe(true);
});

// --- Numeric splice / watchdog / count model ---

const NUM_POOL: number[] = [
  0, 1, 2, 3, 30, 60, 61, 1000, -1, -60, 1.5, 0.5, NaN, Infinity, -Infinity,
  2 ** 53, 2 ** 53 - 1, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER + 1,
  4503599627370495, 4503599627370496, 1e15, 1e21, -0,
];

function fuzzNum(rand: () => number): number {
  if (rand() < 0.55) return pick(rand, NUM_POOL);
  const r = rand();
  if (r < 0.4) return Math.floor(rand() * 200) - 20;
  if (r < 0.7) return rand() * 5000 - 100;
  return Math.floor(rand() * Number.MAX_SAFE_INTEGER);
}

const modelIntervalOk = (n: number): boolean => Number.isSafeInteger(n) && n >= 1;
const modelStall = (n: number): number | null => {
  if (!modelIntervalOk(n)) return null;
  const stall = Math.max(60_000, 2 * n * 1000 + 30_000);
  return Number.isSafeInteger(stall) ? stall : null;
};

test("fuzz: collectorScript splices exactly the safe interval, stallMsFor stays safe, copyCount admits only 1..20", () => {
  const rand = rng(SEED ^ 0x5eed);
  let spliced = 0;
  let refused = 0;
  for (let i = 0; i < ITERS; i++) {
    const n = fuzzNum(rand);
    const where = `iter ${i} seed ${SEED} n ${String(n)}`;
    // collectorScript: a safe positive integer splices its decimal spelling
    // into `sleep N;` (never another number's rounding); anything else throws.
    if (modelIntervalOk(n)) {
      let script = "";
      try {
        script = collectorScript(n);
      } catch (e) {
        throw new Error(`${where} collectorScript refused a valid interval: ${e instanceof Error ? e.message : String(e)}`);
      }
      expect(script, `${where} sleep splice`).toContain(`sleep ${n};`);
      spliced++;
    } else {
      expect(() => collectorScript(n), `${where} collectorScript refuses`).toThrow("interval must be a positive integer");
      refused++;
    }
    // stallMsFor: the derived deadline itself must be a safe integer (the
    // max-safe interval passes the input check but its product rounds past).
    const wantStall = modelStall(n);
    if (wantStall === null) {
      expect(() => stallMsFor(n), `${where} stallMsFor refuses`).toThrow("interval must be a positive integer");
    } else {
      const stall = stallMsFor(n);
      expect(stall, `${where} stall value`).toBe(wantStall);
      expect(Number.isSafeInteger(stall), `${where} stall safe`).toBe(true);
      expect(stall, `${where} stall exceeds period`).toBeGreaterThan(n * 1000);
    }
    // copyCount: the browser-supplied launch count, integers 1..20 only,
    // with the LaunchError named range on every refusal (incl. non-numbers).
    const c = rand() < 0.3 ? (pick(rand, [1, 20, 0, 21, 2] as const) as number) : n;
    const whereC = `${where} count ${String(c)}`;
    if (Number.isInteger(c) && c >= 1 && c <= 20) {
      expect(copyCount(c), whereC).toBe(c);
    } else {
      let err: unknown = null;
      try { copyCount(c); } catch (e) { err = e; }
      expect(err, `${whereC} refused as LaunchError`).toBeInstanceOf(LaunchError);
      expect((err as Error).message, `${whereC} names range`).toBe("count must be an integer from 1 to 20");
    }
    // Non-number counts (JSON bodies carry strings/objects/null): refused,
    // never coerced.
    if (rand() < 0.2) {
      const bogus = pick(rand, ["3", null, undefined, {}, [], true] as unknown[]);
      expect(() => copyCount(bogus), `${where} bogus count ${String(bogus)}`).toThrow("count must be an integer from 1 to 20");
    }
  }
  expect(spliced, "spliced intervals exercised").toBeGreaterThan(ITERS / 10);
  expect(refused, "refused intervals exercised").toBeGreaterThan(ITERS / 10);
});

test("fuzz: detachedArgv inserts --detach after the command and never mutates its input", () => {
  const rand = rng(SEED ^ 0xde7);
  const ELEMS = ["run", "up", "--backend=ssh", "shell", "--detach", "", "x y", ";id", "é", "a".repeat(100)] as const;
  let empty = 0;
  for (let i = 0; i < ITERS; i++) {
    const argv = Array.from({ length: Math.floor(rand() * 5) }, () => pick(rand, ELEMS));
    const where = `iter ${i} seed ${SEED} argv ${JSON.stringify(argv).slice(0, 200)}`;
    const before = [...argv];
    if (argv.length === 0) {
      expect(() => detachedArgv(argv), where).toThrow("launch argv must name a command");
      empty++;
      continue;
    }
    const got = detachedArgv(argv);
    const head = argv[0] as string;
    expect(got, where).toEqual([head, "--detach", ...argv.slice(1)]);
    expect(argv, `${where} input unmutated`).toEqual(before);
    expect(got === argv, `${where} fresh array`).toBe(false);
  }
  expect(empty, "empty argv exercised").toBeGreaterThan(0);
});

// --- Token-rate readings ---

const TOKENS = [0, 1, 100, 600, 1e308, -1, -5, NaN, Infinity, -Infinity, 2 ** 53] as const;
const SPANS = [0, -1, NaN, Infinity, 1000, 60_000, 600_000] as const;

const GOOD_TOKENS = [0, 1, 100, 600, 1200, 5000] as const;

function fuzzReadings(rand: () => number): Reading[] {
  const n = Math.floor(rand() * 7);
  const readings: Reading[] = [];
  let at = Math.floor(rand() * 10) * 10_000;
  let tokens = Math.floor(rand() * 1000);
  for (let i = 0; i < n; i++) {
    at += Math.floor(rand() * 4 - 1) * 15_000; // steps back sometimes: hostile order
    tokens += Math.floor(rand() * 600);
    // Mostly counter-shaped (the production input), sometimes a hostile
    // token hostile value (negative/non-finite) the model must null on.
    readings.push({ at, tokens: rand() < 0.3 ? pick(rand, TOKENS) : tokens });
    if (rand() < 0.1) tokens = pick(rand, GOOD_TOKENS);
  }
  return readings;
}

function modelRate(r: Reading[], spanMs: number): number | null {
  const last = r.at(-1);
  if (!last || !Number.isFinite(spanMs) || spanMs <= 0) return null;
  if (!Number.isFinite(last.at) || !Number.isFinite(last.tokens) || last.tokens < 0) return null;
  const from = r.findLastIndex((x) => Number.isFinite(x.at) && Number.isFinite(x.tokens) && x.tokens >= 0 && last.at - x.at >= spanMs);
  const start = r[from];
  if (!start) return null;
  let gained = 0;
  let prev = start.tokens;
  for (let i = from + 1; i < r.length; i++) {
    const x = r[i] as Reading;
    if (!Number.isFinite(x.at) || !Number.isFinite(x.tokens) || x.tokens < 0) return null;
    gained += x.tokens >= prev ? x.tokens - prev : x.tokens;
    if (!Number.isFinite(gained)) return null;
    prev = x.tokens;
  }
  const dtS = (last.at - start.at) / 1000;
  if (!(dtS > 0)) return null;
  const rate = gained / dtS;
  return Number.isFinite(rate) ? rate : null;
}

test("fuzz: ratePerS matches the counter model and never yields a negative or non-finite rate", () => {
  const rand = rng(SEED ^ 0xa7e);
  let nonNull = 0;
  for (let i = 0; i < ITERS; i++) {
    const readings = fuzzReadings(rand);
    const span = rand() < 0.5 ? 60_000 : pick(rand, SPANS);
    const where = `iter ${i} seed ${SEED} span ${String(span)} readings ${JSON.stringify(readings)}`;
    const got = ratePerS(readings, span);
    expect(got, where).toBe(modelRate(readings, span));
    if (got !== null) {
      nonNull++;
      expect(Number.isFinite(got), `${where} finite`).toBe(true);
      expect(got, `${where} non-negative`).toBeGreaterThanOrEqual(0);
    }
  }
  expect(nonNull, "non-null rates exercised").toBeGreaterThan(ITERS / 20);
});

test("fuzz: addReading keeps readings time-ordered, finite, non-negative, and ratePerS agrees after each step", () => {
  const rand = rng(SEED ^ 0xadd);
  for (let i = 0; i < ITERS; i++) {
    let readings: Reading[] = [];
    const steps = 1 + Math.floor(rand() * 8);
    const where = `iter ${i} seed ${SEED}`;
    for (let s = 0; s < steps; s++) {
      const at = Math.floor(rand() * 20) * 15_000;
      const tokens = rand() < 0.15 ? null : pick(rand, TOKENS);
      const keepMs = pick(rand, [0, -1, NaN, Infinity, 60_000, 600_000] as const);
      const prev = readings;
      readings = addReading(readings, at, tokens, keepMs);
      const stepWhere = `${where} step ${s} at ${at} tokens ${String(tokens)} keepMs ${String(keepMs)} prev ${JSON.stringify(prev)}`;
      for (let j = 0; j < readings.length; j++) {
        const x = readings[j] as Reading;
        expect(Number.isFinite(x.at), `${stepWhere} finite at`).toBe(true);
        expect(Number.isFinite(x.tokens), `${stepWhere} finite tokens`).toBe(true);
        expect(x.tokens, `${stepWhere} non-negative tokens`).toBeGreaterThanOrEqual(0);
        if (j > 0) expect(x.at, `${stepWhere} strictly increasing`).toBeGreaterThan((readings[j - 1] as Reading).at);
      }
      // A null/non-finite/negative token total empties the readings (a rate
      // across a failed scrape gap is unknown); a stale stamp is dropped.
      if (tokens === null || !Number.isFinite(at) || !Number.isFinite(tokens) || tokens < 0) {
        expect(readings, `${stepWhere} emptied`).toEqual([]);
      } else if ((prev.at(-1)?.at ?? -Infinity) > at) {
        // The stale-stamp drop precedes the keepMs branch in the impl: an
        // out-of-order scrape is dropped even when keepMs would replace.
        expect(readings, `${stepWhere} stale dropped`).toEqual(prev);
      } else if (!Number.isFinite(keepMs) || keepMs <= 0) {
        expect(readings, `${stepWhere} singleton`).toEqual([{ at, tokens }]);
      } else {
        expect(readings.at(-1), `${stepWhere} appended`).toEqual({ at, tokens });
      }
      // The maintained series always rates through the same model.
      expect(ratePerS(readings, 60_000), `${stepWhere} rate`).toBe(modelRate(readings, 60_000));
    }
  }
});

// --- Injected-clock helpers ---

const CLOCK_POOL = [0, 1, -1, 1000, 60_000, 1e12, -1e12, 1e308, -1e308, Number.MAX_SAFE_INTEGER, NaN, Infinity, -Infinity] as const;

test("fuzz: ageOf and pastMs read a stepped-back or hostile clock as no age, never negative", () => {
  const rand = rng(SEED ^ 0xc10);
  for (let i = 0; i < ITERS; i++) {
    const now = rand() < 0.4 ? pick(rand, CLOCK_POOL) : Math.floor(rand() * 2e6) * (rand() < 0.5 ? 1 : -1);
    const since = rand() < 0.4 ? pick(rand, CLOCK_POOL) : Math.floor(rand() * 2e6) * (rand() < 0.5 ? 1 : -1);
    const spanMs = rand() < 0.4 ? pick(rand, CLOCK_POOL) : Math.floor(rand() * 120_000);
    const where = `iter ${i} seed ${SEED} now ${String(now)} since ${String(since)} spanMs ${String(spanMs)}`;
    const age = ageOf(now, since);
    const span = now - since;
    expect(age, where).toBe(Number.isFinite(span) && span > 0 ? span : 0);
    expect(age, `${where} never negative`).toBeGreaterThanOrEqual(0);
    expect(Number.isFinite(age), `${where} finite`).toBe(true);
    const past = pastMs(now, since, spanMs);
    expect(past, where).toBe(Number.isFinite(span) && span >= 0 && span >= spanMs);
    // The server's hit-test pairing: ageOf and pastMs agree (a stepped-back
    // clock is both fresh-looking and not-past) on every finite step.
    if (Number.isFinite(now) && Number.isFinite(since) && Number.isFinite(spanMs) && spanMs >= 0) {
      expect(past, `${where} pairing`).toBe(age >= spanMs && Number.isFinite(span) && span >= 0 ? age >= spanMs : past);
      if (span < 0) expect([age, past], `${where} stepped back`).toEqual([0, false]);
    }
  }
});
