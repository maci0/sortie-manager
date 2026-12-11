/**
 * Seeded structure-aware fuzzing for parsers of remote-machine output.
 *
 * No native JS fuzzer is available in this toolchain (no Jazzer/AFL), so these
 * targets run under the ordinary `bun test`: a deterministic PRNG generates
 * inputs from seed corpora shaped like the committed fixtures (journal lines,
 * probe frames, /proc samples, Prometheus pages), applies byte mutations, and
 * asserts the invariants the browser tier relies on. Set FUZZ_SEED / FUZZ_ITERS
 * to replay or extend a run; a failing iteration prints its seed.
 */
import { expect, test } from "bun:test";
import { aggregate, parseJournal, type RunStats } from "../src/gauntlet.ts";
import { addPage, counterSum, render, type Page } from "../src/metrics.ts";
import { parseProbe, type Card } from "../src/probes.ts";
import { parseSchema } from "../src/sortie.ts";
import { parseInfo, parseSample, toMetrics } from "../src/stats.ts";
import { splitFrames, type Sections } from "../src/frames.ts";
import { hasLoneSurrogate, headChars, lastLines, replaceLoneSurrogates, tailChars, truncateUtf8 } from "../src/text.ts";
import { parseInstantMs } from "../src/time.ts";

/** FUZZ_SEED/FUZZ_ITERS parsed once here: anything else (non-numeric, negative, empty, or past safe-integer range) fails loudly instead of silently running zero or unbounded iterations. */
function fuzzEnv(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (raw === undefined || raw === "") return fallback;
  if (!/^\d+$/.test(raw)) throw new Error(`${name} must be a non-negative integer, got ${JSON.stringify(process.env[name])}`);
  const n = Number(raw);
  if (!Number.isSafeInteger(n)) throw new Error(`${name} must be a non-negative integer, got ${JSON.stringify(process.env[name])}`);
  return n;
}
const SEED = fuzzEnv("FUZZ_SEED", 0x5eed);
const ITERS = fuzzEnv("FUZZ_ITERS", 400);

function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const pick = <T,>(rand: () => number, xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)]!;

function assertFiniteWire(value: unknown, where: string): void {
  const walk = (v: unknown, path: string): void => {
    if (typeof v === "number") expect(Number.isFinite(v), `${where} ${path}`).toBe(true);
    else if (Array.isArray(v)) v.forEach((x, i) => walk(x, `${path}[${i}]`));
    else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) walk(x, `${path}.${k}`);
  };
  walk(value, "$");
  // The wire pair assertion: what JSON.stringify drops or nulls must already be null/absent in-process.
  expect(JSON.parse(JSON.stringify(value)), `${where} round-trip`).toEqual(value);
}

function assertNoPollution(where: string): void {
  const proto = Object.prototype as Record<string, unknown>;
  for (const k of ["reviews", "tokens", "ok", "polluted", "a"]) expect(proto[k], `${where} polluted ${k}`).toBeUndefined();
}

const NOW = Date.parse("2026-12-11T13:40:00Z") / 1000;

// --- Journal fuzz -----------------------------------------------------------

const JOURNAL_AGENTS = ["microagent", "codex", "__proto__", "constructor", "toString", "", 42, null, ["x"], { nested: 1 }] as const;
const JOURNAL_NUMBERS = [0, 1, -1, 30000, 1e21, "100", "abc", null, true, [1], { x: 1 }, 0.5] as const;
const JOURNAL_EVENTS = ["run_start", "review_start", "review_end", "bogus", 42, null] as const;
const JOURNAL_STATUS = ["ok", "fail", "timeout", "skipped", "other", 42, null] as const;

function fuzzJournal(rand: () => number): string {
  const lines: string[] = [];
  const n = Math.floor(rand() * 8);
  for (let i = 0; i < n; i++) {
    const ev: Record<string, unknown> = {
      ev: pick(rand, JOURNAL_EVENTS),
      ts: pick(rand, ["2026-12-11T13:39:00Z", "not-a-date", "", 42, null] as const),
      dir: pick(rand, ["/workspace", 42, null] as const),
      loop: pick(rand, JOURNAL_NUMBERS),
      review: pick(rand, [`r${i}`, "__proto__", 42, null] as const),
      agent: pick(rand, JOURNAL_AGENTS),
      attempt: pick(rand, JOURNAL_NUMBERS),
      status: pick(rand, JOURNAL_STATUS),
      elapsed_s: pick(rand, JOURNAL_NUMBERS),
      tokens: pick(rand, JOURNAL_NUMBERS),
      thinking: pick(rand, JOURNAL_NUMBERS),
      ins: pick(rand, JOURNAL_NUMBERS),
      del: pick(rand, JOURNAL_NUMBERS),
    };
    let line = JSON.stringify(ev);
    if (rand() < 0.15) line = line.slice(0, Math.floor(rand() * line.length)); // torn tail line
    lines.push(line);
  }
  if (rand() < 0.1) lines.push("null", "42", '"str"', "{bad json", "");
  const nowLine = pick(rand, [String(NOW), "notanumber", "9".repeat(400), ""] as const);
  return `@@now\n${nowLine}\n@@journal\n${lines.join("\n")}\n@@end\n`;
}

function assertRunStats(s: RunStats, where: string): void {
  for (const k of ["reviews", "ok", "failed", "timeouts", "skipped", "other", "inFlight", "tokens", "thinking", "tokPerS"] as const) {
    expect(typeof s[k], `${where} ${k} type`).toBe("number");
    expect(Number.isFinite(s[k]), `${where} ${k} finite`).toBe(true);
  }
  expect(s.reviews, `${where} outcome sum`).toBe(s.ok + s.failed + s.timeouts + s.skipped + s.other);
  expect(s.started === null || typeof s.started === "string", `${where} started`).toBe(true);
  expect(s.tokPerAgentS === null || Number.isFinite(s.tokPerAgentS), `${where} tokPerAgentS`).toBe(true);
  expect(s.linesAdded === null || Number.isFinite(s.linesAdded), `${where} linesAdded`).toBe(true);
  expect(s.linesRemoved === null || Number.isFinite(s.linesRemoved), `${where} linesRemoved`).toBe(true);
  for (const [agent, a] of Object.entries(s.byAgent)) {
    expect(Number.isInteger(a.reviews) && a.reviews >= 0, `${where} byAgent ${agent} reviews`).toBe(true);
    expect(Number.isFinite(a.tokens), `${where} byAgent ${agent} tokens`).toBe(true);
  }
  assertFiniteWire(s, where);
}

test("fuzz: gauntlet journal parser never throws, poisons totals, or pollutes prototypes", () => {
  const rand = rng(SEED);
  for (let i = 0; i < ITERS; i++) {
    const input = fuzzJournal(rand);
    let out: ReturnType<typeof parseJournal>;
    try {
      out = parseJournal(input);
    } catch (e) {
      throw new Error(`iter ${i} seed ${SEED} threw: ${e}\ninput:\n${input}`);
    }
    if (out !== null && !("error" in out)) assertRunStats(out, `iter ${i}`);
    // Pair: aggregate of the parsed stats must satisfy the same invariants.
    if (out !== null && !("error" in out)) {
      try {
        assertRunStats({ ...aggregate([out, out]), started: out.started, tokPerAgentS: null } as RunStats, `iter ${i} aggregate`);
      } catch (e) {
        throw new Error(`iter ${i} aggregate failed: ${e}\ninput:\n${input}`);
      }
    }
    assertNoPollution(`iter ${i}`);
  }
});

test("fuzz: aggregate tolerates crafted records with polluted or mistyped fields", () => {
  const rand = rng(SEED ^ 0xa66);
  for (let i = 0; i < ITERS; i++) {
    const agent = pick(rand, JOURNAL_AGENTS);
    const rec = JSON.parse(
      JSON.stringify({
        started: null, reviews: pick(rand, JOURNAL_NUMBERS), ok: 1, failed: 0, timeouts: 0, skipped: 0, other: 0,
        inFlight: 0, tokens: pick(rand, JOURNAL_NUMBERS), thinking: 0, tokPerS: 0, tokPerAgentS: null,
        linesAdded: pick(rand, JOURNAL_NUMBERS), linesRemoved: null,
        byAgent: { [typeof agent === "string" ? agent : "x"]: { reviews: pick(rand, JOURNAL_NUMBERS), tokens: pick(rand, JOURNAL_NUMBERS) } },
        truncated: false,
      }),
    ) as RunStats;
    const f = aggregate([rec]);
    assertFiniteWire(f, `iter ${i}`);
    assertNoPollution(`iter ${i}`);
  }
});

// --- Probe cards fuzz -------------------------------------------------------

const PROBE_PROFILES = ["bench", "gauntlet", "k0s", "nomad", "blender", "shell", "unknown"] as const;
const PROBE_JSON_VALUES: unknown[] = [
  null, 42, 1.5, true, "text", "", [], [1, "x"], {}, { a: 1 }, { HostName: "h" },
  { Name: "vm", Datacenter: "dc", NodeClass: "c" }, { known_servers: "s", num_allocations: "3" },
  { Online: false }, { Online: true, Active: true, Relay: "iad" }, { Online: "yes", Relay: 42, CurAddr: null, PeerRelay: "" },
  "9".repeat(400), "__proto__",
];

function randomJson(rand: () => number, depth = 0): unknown {
  if (depth > 2 || rand() < 0.5) return pick(rand, PROBE_JSON_VALUES);
  if (rand() < 0.5) return Array.from({ length: Math.floor(rand() * 4) }, () => randomJson(rand, depth + 1));
  const o: Record<string, unknown> = {};
  for (const k of ["Peer", "member", "config", "stats", "client", "Client", "a", "__proto__", "HostName", "Name", "Relay", "CurAddr", "PeerRelay", "Online", "Active", "Datacenter", "NodeClass", "known_servers"]) {
    if (rand() < 0.35) o[k] = randomJson(rand, depth + 1);
  }
  return o;
}

function fuzzProbe(rand: () => number): { profile: string; out: string } {
  const sections = ["exit", "result", "runlog", "processes", "commits", "worktree", "kubelet", "datadir", "agent", "health", "tailscale"];
  const parts: string[] = [];
  for (const name of sections) {
    if (rand() < 0.4) continue;
    parts.push(`@@${name}`);
    const lines = Math.floor(rand() * 3);
    for (let i = 0; i < lines; i++) {
      parts.push(
        pick(rand, [
          "0", "still running", JSON.stringify(randomJson(rand)), "Fra:12 Mem:1G",
          "blender -f 10..19", "blender -f 99999999999999999999..1", "blender -f 19..10",
          '{"cpu_events_per_s":1,"nested":{"x":1},"__proto__":{"polluted":1}}',
          " 1 2 gauntlet --auth-token secret", "", "9".repeat(400),
        ] as const),
      );
    }
  }
  if (rand() < 0.2) parts.push("raw junk\x00\x01");
  return { profile: pick(rand, PROBE_PROFILES), out: parts.join("\n") + (rand() < 0.85 ? "\n@@end\n" : "") };
}

function assertCards(cards: Card[], where: string): void {
  expect(Array.isArray(cards), where).toBe(true);
  for (const c of cards) {
    expect(typeof c.title, `${where} title`).toBe("string");
    if (c.kind === "kv") {
      for (const [k, v] of c.rows) {
        expect(typeof k, `${where} row key`).toBe("string");
        expect(typeof v, `${where} row value for ${k}`).toBe("string");
      }
    } else if (c.kind === "lines") {
      for (const l of c.lines) expect(typeof l, `${where} line`).toBe("string");
    } else {
      expect(Number.isFinite(c.done), `${where} done`).toBe(true);
      expect(Number.isFinite(c.total), `${where} total`).toBe(true);
      expect(c.total >= 0 && c.done >= 0, `${where} progress range`).toBe(true);
      expect(c.done <= Math.max(c.total, 0), `${where} done<=total`).toBe(true);
    }
  }
  assertFiniteWire(cards, where);
}

test("fuzz: probe card parser never throws and only emits string rows", () => {
  const rand = rng(SEED ^ 0xb1);
  for (let i = 0; i < ITERS; i++) {
    const { profile, out } = fuzzProbe(rand);
    let cards: Card[];
    try {
      cards = parseProbe(profile, out);
    } catch (e) {
      throw new Error(`iter ${i} seed ${SEED} profile ${profile} threw: ${e}\ninput:\n${out}`);
    }
    assertCards(cards, `iter ${i} ${profile}`);
    assertNoPollution(`iter ${i}`);
  }
});

// --- Stats / telemetry fuzz -------------------------------------------------

const STAT_NUMBERS = ["0", "100", "-5", "1e3", "abc", "", "9".repeat(400), "999999999999999999999", "0.5"] as const;

function fuzzStatsFrame(rand: () => number): string {
  const n = () => pick(rand, STAT_NUMBERS);
  const lines = [
    `@@uptime\n${n()} ${n()}`,
    `@@loadavg\n${n()} ${n()} ${n()} ${n()}/${n()} ${n()}`,
    `@@stat\ncpu  ${n()} ${n()} ${n()} ${n()} ${n()} ${n()} ${n()} ${n()}\ncpu0 ${n()} ${n()} ${n()}\nctxt ${n()}`,
    `@@meminfo\nMemTotal: ${n()} kB\nMemAvailable: ${n()} kB\nCached: ${n()} kB\nSwapTotal: ${n()} kB\nSwapFree: ${n()} kB`,
    `@@vmstat\noom_kill ${n()}`,
    `@@netdev\n    lo: ${n()} 0 0 0 0 0 0 0 ${n()} 0 0 0 0 0 0 0\nenp0s3:${n()} 0 ${n()} ${n()} 0 0 0 0 ${n()} 0 0 0 0 0 0 0`,
    `@@diskstats\n 253 0 vda 0 0 ${n()} 0 0 0 ${n()} 0 0 ${n()} 0 0 0 0 0 0`,
    `@@sockstat\nTCP: inuse ${n()} orphan 0`,
    `@@snmp\nTcp: RtoAlgorithm RetransSegs InErrs\nTcp: 1 ${n()} 0`,
    `@@psi_cpu\nsome avg10=${n()} avg60=0 total=1`,
    `@@df\nFilesystem Type 1024-blocks Used Available Capacity Mounted on\n/dev/vdc ext4 ${n()} ${n()} 0 1% /\nshm tmpfs 1 1 0 1% /dev/shm`,
    `@@pids\n4242 ${n()} ${n()} ${n()} ${n()} gauntlet --token x\n77 ${n()} ${n()} ${n()} ${n()} (sd-pam) x`,
    "@@end",
  ];
  return lines.join("\n") + "\n";
}

function assertMetricsWire(m: ReturnType<typeof toMetrics>, where: string): void {
  // Every numeric telemetry field is finite or null: the browser renders null as n/a, never NaN.
  for (const [k, v] of Object.entries(m)) {
    if (typeof v === "number") expect(Number.isFinite(v), `${where} ${k}`).toBe(true);
    else if (v === null || typeof v === "string") continue;
    else if (Array.isArray(v)) {
      for (const x of v) {
        if (typeof x === "number" || x === null) expect(x === null || Number.isFinite(x), `${where} ${k}[]`).toBe(true);
        else if (x && typeof x === "object") assertFiniteWire(x, `${where} ${k}[]`);
      }
    } else if (typeof v === "object") assertFiniteWire(v, `${where} ${k}`);
  }
  expect(JSON.parse(JSON.stringify(m)), `${where} wire round-trip`).toEqual(m);
}

test("fuzz: telemetry frame parser never throws and keeps every counter finite", () => {
  const rand = rng(SEED ^ 0xc0ffee);
  for (let i = 0; i < ITERS; i++) {
    const text = fuzzStatsFrame(rand);
    let frames: Sections[];
    let sample1: ReturnType<typeof parseSample>;
    let sample2: ReturnType<typeof parseSample>;
    try {
      frames = splitFrames(text).frames;
      sample1 = frames[0] ? parseSample(frames[0], null, 4) : null;
      const second = fuzzStatsFrame(rand);
      const f2 = splitFrames(second).frames[0];
      sample2 = f2 ? parseSample(f2, sample1, 4) : null;
    } catch (e) {
      throw new Error(`iter ${i} seed ${SEED} threw: ${e}\ninput:\n${text}`);
    }
    // Pair assertion across the parse boundary: in-process sample and its wire form agree.
    if (sample2) {
      const m = toMetrics(sample2, sample1);
      assertMetricsWire(m, `iter ${i}`);
      for (const t of sample2.top) {
        expect(Number.isFinite(t.cpu), `iter ${i} top cpu`).toBe(true);
        expect(t.mem === null || Number.isFinite(t.mem), `iter ${i} top mem`).toBe(true);
        expect(Number.isFinite(t.elapsedS), `iter ${i} top elapsed`).toBe(true);
      }
    }
    assertNoPollution(`iter ${i}`);
  }
});

test("fuzz: splitFrames and parseInfo survive arbitrary byte soup", () => {
  const rand = rng(SEED ^ 0x5ca1);
  const alphabet = "@@end\nabc0123 \t\r\x00é\u2028defgh:/";
  for (let i = 0; i < ITERS; i++) {
    const len = Math.floor(rand() * 400);
    let soup = "";
    for (let j = 0; j < len; j++) soup += alphabet[Math.floor(rand() * alphabet.length)];
    const { frames, rest } = splitFrames(soup);
    expect(typeof rest, `iter ${i} rest`).toBe("string");
    // Pair: re-feeding the tail with a terminator yields at most the same content back.
    const again = splitFrames(rest + "@@end\n").frames;
    expect(again.length <= frames.length + 1, `iter ${i} reframed`).toBe(true);
    for (const f of frames) {
      parseInfo(f);
      parseSample(f, null, null);
    }
    assertNoPollution(`iter ${i}`);
  }
});

// --- Prometheus page fuzz ---------------------------------------------------

const PROM_LABEL_VALUES = ["a", '__proto__', 'a"b', "a\\b", "with space", "", "+Inf", "9".repeat(400)] as const;
const PROM_VALUES = ["1", "0", "-1", "1.5e3", "+Inf", "-Inf", "NaN", "notanumber", "9".repeat(400), ""] as const;

function fuzzPromPage(rand: () => number): string {
  const lines: string[] = [];
  const n = Math.floor(rand() * 10);
  for (let i = 0; i < n; i++) {
    lines.push(
      pick(rand, [
        "# HELP gauntlet_tokens_total Tokens.",
        "# TYPE gauntlet_tokens_total counter",
        "# TYPE __proto__ gauge",
        "# TYPE x histogram",
        "# TYPE broken notatype",
        `gauntlet_tokens_total{gauntlet_token_type="output",machine="m"} ${pick(rand, PROM_VALUES)}`,
        `x{a="${pick(rand, PROM_LABEL_VALUES)}",__proto__="p"} ${pick(rand, PROM_VALUES)} 12345`,
        `__proto__ 1`,
        `x{broken="unterminated} 9`,
        `x{a="1"a="2"} 1`,
        `x{a="1",a="2"} 1`,
        `not a sample`,
        `x{ ${"a=\"1\",".repeat(200)} } 1`,
        `x{a="${"\\".repeat(400)}"} 1`,
        "",
        "# garbage",
      ] as const),
    );
  }
  let page = lines.join("\n");
  if (rand() < 0.8) page += "\n";
  return page;
}

test("fuzz: Prometheus page merge never throws, never pollutes, and renders parseable text", () => {
  const rand = rng(SEED ^ 0xf00d);
  for (let i = 0; i < ITERS; i++) {
    const text = fuzzPromPage(rand);
    const page: Page = new Map();
    try {
      addPage(page, text, { machine: pick(rand, ["20261211-122115", '__proto__', 'a"b'] as const), repo: "o/a" });
      counterSum(text, "gauntlet_tokens_total", { gauntlet_token_type: "output" });
      counterSum(text, "x", {});
    } catch (e) {
      throw new Error(`iter ${i} seed ${SEED} threw: ${e}\ninput:\n${text}`);
    }
    const rendered = render(page);
    // Pair assertion: rendered output re-parses to itself (no invalid line escapes the merge).
    const reparsed: Page = new Map();
    addPage(reparsed, rendered, {});
    expect(render(reparsed), `iter ${i} re-render stable`).toBe(rendered);
    assertFiniteWire(JSON.parse(JSON.stringify(Object.fromEntries(page))), `iter ${i}`);
    assertNoPollution(`iter ${i}`);
  }
});

// --- Schema fuzz --------------------------------------------------------------

test("fuzz: parseSchema fails with its own error, never a TypeError, on junk documents", () => {
  const rand = rng(SEED ^ 0x5c4e);
  for (let i = 0; i < ITERS; i++) {
    const doc = randomJson(rand);
    // Sometimes shape it like a schema with hostile parts.
    const input =
      rand() < 0.5
        ? { version: pick(rand, ["1", 42, null] as const), commands: pick(rand, ["x", null, [{ name: "run", args: [{ name: "--backend", enum: ["x"] }] }], [null, { name: "up" }]] as const) }
        : doc;
    try {
      const s = parseSchema(input);
      expect(typeof s.version).toBe("string");
      expect(s.profiles.every((v) => typeof v === "string")).toBe(true);
      expect(s.backends.every((v) => typeof v === "string")).toBe(true);
      assertFiniteWire(s, `iter ${i}`);
    } catch (e) {
      expect(e, `iter ${i} error kind`).toBeInstanceOf(Error);
      expect((e as Error).message, `iter ${i} message`).toMatch(/^sortie schema:/);
    }
    assertNoPollution(`iter ${i}`);
  }
});

// --- Text cuts fuzz -----------------------------------------------------------

const TEXT_UNITS = ["a", "Z", "0", " ", "\n", "\r\n", "\u0301", "\u200D", "\u{1F600}", "\u{1F468}", "\u{1F1FA}", "\u{1F1F8}", "\uD83D", "\uDE00", "\uD800", "\uDC00", "\u00e9", "e", "\uFFFD", "\u2028"] as const;

function fuzzText(rand: () => number): string {
  let s = "";
  for (let i = 0, n = Math.floor(rand() * 40); i < n; i++) s += pick(rand, TEXT_UNITS);
  if (rand() < 0.05) s += "a" + "\u0301".repeat(5000); // one cluster past the scan window
  if (rand() < 0.03) s += "\u{1F468}\u200D".repeat(3000); // ZWJ chain past the window
  return s;
}

const graphemeSeg = new Intl.Segmenter(undefined, { granularity: "grapheme" });
function isGraphemePrefix(s: string, prefix: string): boolean {
  if (prefix.length === 0) return true;
  if (!s.startsWith(prefix)) return false;
  for (const x of graphemeSeg.segment(s)) {
    const b = x.index + x.segment.length;
    if (b === prefix.length) return true;
    if (b > prefix.length) return false;
  }
  return prefix.length === s.length;
}
function isGraphemeSuffix(s: string, suffix: string): boolean {
  if (suffix.length === 0) return true;
  if (!s.endsWith(suffix)) return false;
  const start = s.length - suffix.length;
  for (const x of graphemeSeg.segment(s)) {
    if (x.index === start) return true;
    if (x.index < start && start < x.index + x.segment.length) return false;
  }
  return true;
}

test("fuzz: text cuts never split a cluster or pair, never exceed the limit, and stay wire-clean", () => {
  const rand = rng(SEED ^ 0x7e57);
  const enc = new TextEncoder();
  for (let i = 0; i < ITERS; i++) {
    const s = fuzzText(rand);
    const max = pick(rand, [0, 1, 2, 3, 5, 10, 50, 5000, -1, NaN, Infinity, 1.5] as const) as number;
    const limit = Number.isFinite(max) ? Math.max(0, Math.floor(max)) : 0;
    const where = `iter ${i} seed ${SEED} max ${String(max)} s ${JSON.stringify(s.slice(0, 80))}`;
    try {
      const h = headChars(s, max);
      const t = tailChars(s, max);
      const u = truncateUtf8(s, max);
      expect(h.length, `${where} head length`).toBeLessThanOrEqual(limit);
      expect(t.length, `${where} tail length`).toBeLessThanOrEqual(limit);
      expect(enc.encode(u).length, `${where} utf8 length`).toBeLessThanOrEqual(limit);
      expect(isGraphemePrefix(s, h), `${where} head on a grapheme boundary`).toBe(true);
      expect(isGraphemeSuffix(s, t), `${where} tail on a grapheme boundary`).toBe(true);
      // Pair: the UTF-8 cut is a boundary prefix of the lone-surrogate-cleaned input (src/text.ts).
      expect(isGraphemePrefix(replaceLoneSurrogates(s), u), `${where} utf8 on a grapheme boundary`).toBe(true);
      expect(hasLoneSurrogate(u), `${where} utf8 wire-clean`).toBe(false);
      expect(hasLoneSurrogate(replaceLoneSurrogates(s)), `${where} cleaned`).toBe(false);
      if (s.length <= limit && !hasLoneSurrogate(s)) {
        expect(h, `${where} head identity`).toBe(s);
        expect(t, `${where} tail identity`).toBe(s);
      }
      const joined = lastLines(s, pick(rand, [0, 1, 3, -1, NaN, Infinity] as const) as number);
      expect(typeof joined, `${where} lastLines type`).toBe("string");
      expect(!joined || s.trim().endsWith(joined), `${where} lastLines is a suffix`).toBe(true);
    } catch (e) {
      if (e instanceof Error && e.message.startsWith("expect")) throw e;
      throw new Error(`${where} threw: ${e instanceof Error ? e.stack ?? e.message : String(e)}`);
    }
    assertNoPollution(`iter ${i}`);
  }
});

// --- Instant fuzz -----------------------------------------------------------------

test("fuzz: parseInstantMs accepts only zone-bearing stamps that round-trip to themselves", () => {
  const rand = rng(SEED ^ 0x71e5);
  for (let i = 0; i < ITERS; i++) {
    const stamp =
      rand() < 0.1
        ? pick(rand, [42, null, {}, []] as unknown[])
        : `${pick(rand, ["2026", "2024", "0001", "9999", "abcd", "202", ""] as const)}-${pick(rand, ["01", "02", "12", "13", "00", "1", ""] as const)}-${pick(rand, ["01", "29", "30", "31", "32", "00", ""] as const)}${pick(rand, ["T", "t", " ", ""] as const)}${pick(rand, ["00", "13", "24", "25", "99", "0"] as const)}:${pick(rand, ["00", "59", "60", "99"] as const)}:${pick(rand, ["00", "59", "60", "99", "5"] as const)}${pick(rand, ["", ".1", ".123456", ".", ".abc"] as const)}${pick(rand, ["Z", "z", "+01:00", "+0100", "-05:00", "+24:00", "+01:60", "+99:99", ""] as const)}`;
    const ms = parseInstantMs(stamp);
    if (ms === null) continue;
    const where = `iter ${i} seed ${SEED} stamp ${JSON.stringify(stamp)}`;
    expect(Number.isFinite(ms), `${where} finite`).toBe(true);
    // Pair: re-rendering the instant in the stamp's own offset must name the same wall fields
    // (no Date.parse rollover such as Feb 30 -> Mar 2 slipped through).
    const m = /^(\d{4})-(\d{2})-(\d{2})[Tt ](\d{2}):(\d{2}):(\d{2})/.exec(String(stamp).trim());
    expect(m, `${where} accepted stamp shape`).not.toBeNull();
    const zone = /([Zz]|[+-]\d{2}:?\d{2})$/.exec(String(stamp).trim())?.[1];
    const off = zone === undefined || zone === "Z" || zone === "z" ? 0 : (zone.startsWith("-") ? -1 : 1) * (Number(zone.slice(1, 3)) * 3600000 + Number(zone.slice(-2)) * 60000);
    const wall = new Date(ms + off);
    expect([wall.getUTCFullYear(), wall.getUTCMonth() + 1, wall.getUTCDate(), wall.getUTCHours(), wall.getUTCMinutes(), wall.getUTCSeconds()], `${where} round-trip`).toEqual([Number(m![1]), Number(m![2]), Number(m![3]), Number(m![4]), Number(m![5]), Number(m![6])]);
  }
});
