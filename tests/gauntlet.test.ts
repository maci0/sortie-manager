import { defined } from "../defined.ts";
import { expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { aggregate, journalScript, parseJournal, RATE_WINDOW_S, type RunStats } from "../src/gauntlet.ts";
import { sumTrends, TREND_SPANS } from "../trend.ts";

const protoKey = "__proto__";

const now = Date.parse("2026-12-11T13:40:00Z") / 1000;
const iso = (agoS: number) => new Date((now - agoS) * 1000).toISOString();
const ev = (o: Record<string, unknown>) => JSON.stringify({ dir: "/workspace", loop: 1, ...o });

// Trimmed live journal records (2026-12-11).
const journal = [
  ev({ ev: "run_start", ts: iso(3600) }),
  ev({ ev: "review_start", ts: iso(1200), review: "bench-review", agent: "microagent", attempt: 1 }),
  ev({ ev: "review_end", ts: iso(900), review: "bench-review", agent: "microagent", attempt: 1, status: "ok", elapsed_s: 300, tokens: 30000, thinking: 10000, ins: 12, del: 3 }),
  ev({ ev: "review_start", ts: iso(500), review: "perf-review", agent: "codex", attempt: 1 }),
  ev({ ev: "review_start", ts: iso(400), review: "perf-review", agent: "claude", attempt: 2 }), // retry: attempt 1 never ends
  ev({ ev: "review_end", ts: iso(60), review: "perf-review", agent: "claude", attempt: 2, status: "fail", elapsed_s: 340, tokens: 6000 }),
  ev({ ev: "review_start", ts: iso(30), review: "doc-review", agent: "microagent", attempt: 1 }), // still running
  '{"ev":"review_end","ts":"2026-12-11T13:3', // cut by tail
].join("\n");

test("journal stats: outcomes, open reviews after a retry, token rates", () => {
  const s = parseJournal(`@@now\n${now}\n@@journal\n${journal}\n@@end\n`) as RunStats;
  expect(s).not.toBeNull();
  expect(defined(s).started).toBe(iso(3600));
  expect([defined(s).reviews, defined(s).ok, defined(s).failed, defined(s).inFlight]).toEqual([2, 1, 1, 1]);
  expect(defined(s).tokens).toBe(36000);
  expect(defined(s).thinking).toBe(10000);
  expect(defined(s).tokPerS).toBeCloseTo(6000 / RATE_WINDOW_S); // only perf-review ended inside the window
  expect(defined(s).tokPerAgentS).toBeCloseTo(36000 / 640);
  expect([defined(s).linesAdded, defined(s).linesRemoved]).toEqual([12, 3]);
  expect(defined(s).byAgent).toEqual({ microagent: { reviews: 1, tokens: 30000 }, claude: { reviews: 1, tokens: 6000 } });
});

test("fractional token and line counts are floored to whole counts", () => {
  const line = ev({ ev: "review_end", ts: iso(0), review: "r", agent: "a", attempt: 1, status: "ok", elapsed_s: 10.5, tokens: 100.9, thinking: 10.5, ins: 3.7, del: 1.2 });
  const s = parseJournal(`@@now\n${now}\n@@journal\n${line}\n@@end\n`) as RunStats;
  expect([s.tokens, s.thinking, s.linesAdded, s.linesRemoved]).toEqual([100, 10, 3, 1]);
  expect(s.byAgent.a).toEqual({ reviews: 1, tokens: 100 });
  expect(Number.isInteger(s.tokPerAgentS)).toBe(false); // elapsed_s stays a duration: 100 / 10.5
  expect(s.tokPerAgentS).toBeCloseTo(100 / 10.5);
});

test("an agent named __proto__ is counted, not a prototype", () => {
  const line = ev({ ev: "review_end", ts: iso(0), review: "r", agent: "__proto__", attempt: 1, status: "ok", elapsed_s: 10, tokens: 100 });
  const s = parseJournal(`@@now\n${now}\n@@journal\n${line}\n@@end\n`) as RunStats;
  expect(s.byAgent[protoKey]).toEqual({ reviews: 1, tokens: 100 });
  expect(JSON.parse(JSON.stringify(s.byAgent))[protoKey]).toEqual({ reviews: 1, tokens: 100 });
  expect(aggregate([s]).byAgent[protoKey]).toEqual({ reviews: 1, tokens: 100 });
});

test("timeouts, skips and other outcomes are counted, and a review from before the rate window adds no recent tokens", () => {
  const ends = [
    ev({ ev: "review_end", ts: iso(7000), review: "old", agent: "microagent", attempt: 1, status: "ok", elapsed_s: 100, tokens: 1000 }),
    ev({ ev: "review_end", ts: iso(60), review: "t", agent: "microagent", attempt: 1, status: "timeout", elapsed_s: 100, tokens: 10000 }),
    ev({ ev: "review_end", ts: iso(60), review: "s", agent: "codex", attempt: 1, status: "skipped", elapsed_s: 100, tokens: 20000 }),
    ev({ ev: "review_end", ts: iso(60), review: "u", agent: "codex", attempt: 1, status: "weird", elapsed_s: 100, tokens: 30000 }),
  ].join("\n");
  const s = parseJournal(`@@now\n${now}\n@@journal\n${ev({ ev: "run_start", ts: iso(8000) })}\n${ends}\n@@end\n`) as RunStats;
  expect([s.reviews, s.ok, s.failed, s.timeouts, s.skipped, s.other]).toEqual([4, 1, 0, 1, 1, 1]);
  expect(s.tokens).toBe(61000);
  expect(s.tokPerS).toBeCloseTo(60000 / RATE_WINDOW_S); // the 7000 s-old end is outside the window; the last three are not
  expect(s.tokPerAgentS).toBeCloseTo(61000 / 400);
});

test("the NFC and NFD spellings of a name are one agent, and a lone surrogate in it is replaced", () => {
  const lines = [
    ev({ ev: "review_end", ts: iso(0), review: "r1", agent: "cafe\u0301", attempt: 1, status: "ok", elapsed_s: 10, tokens: 100 }),
    ev({ ev: "review_end", ts: iso(0), review: "r2", agent: "caf\u00e9", attempt: 1, status: "ok", elapsed_s: 10, tokens: 200 }),
  ].join("\n");
  const s = parseJournal(`@@now\n${now}\n@@journal\n${lines}\n@@end\n`) as RunStats;
  expect(Object.keys(s.byAgent)).toEqual(["caf\u00e9"]);
  expect(s.byAgent["caf\u00e9"]).toEqual({ reviews: 2, tokens: 300 });
  const lone = parseJournal(`@@now\n${now}\n@@journal\n${ev({ ev: "review_end", ts: iso(0), review: "r", agent: "a\ud800b", attempt: 1, status: "ok", elapsed_s: 10, tokens: 1 })}\n@@end\n`) as RunStats;
  expect(Object.keys(lone.byAgent)).toEqual(["a\uFFFDb"]);
});

test("a credential-shaped agent name is redacted before it keys byAgent", () => {
  // The workload writes the name, and the keys of `byAgent` go to the page, for the run and for the fleet.
  const ghp = parseJournal(`@@now\n${now}\n@@journal\n${ev({ ev: "review_end", ts: iso(0), review: "r", agent: "ghp_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", attempt: 1, status: "ok", elapsed_s: 10, tokens: 1 })}\n@@end\n`) as RunStats;
  expect(JSON.stringify(ghp)).not.toContain("ghp_A");
  const s = parseJournal(`@@now\n${now}\n@@journal\n${ev({ ev: "review_end", ts: iso(0), review: "r", agent: "Bearer AGENTSECRETVALUE1", attempt: 1, status: "ok", elapsed_s: 10, tokens: 1 })}\n@@end\n`) as RunStats;
  expect(Object.keys(s.byAgent)).toEqual(["Bearer [redacted]"]);
  expect(Object.keys(aggregate([s]).byAgent)).toEqual(["Bearer [redacted]"]);
});

test("an agent name is cut at 128 characters, never inside one, for the run and for the fleet", () => {
  // The tail of a journal can hold a name of 8 MiB. It is cut before it is folded to NFC and redacted, and the
  // cut counts graphemes (`headGraphemes` in src/text.ts): a family emoji is one character and stays whole.
  const long = parseJournal(`@@now\n${now}\n@@journal\n${ev({ ev: "review_end", ts: iso(0), review: "r", agent: "a".repeat(500), attempt: 1, status: "ok", elapsed_s: 10, tokens: 1 })}\n@@end\n`) as RunStats;
  expect(Object.keys(long.byAgent)).toEqual(["a".repeat(128)]);
  expect(Object.keys(aggregate([long]).byAgent)).toEqual(["a".repeat(128)]);
  const family = "\u{1F468}\u200d\u{1F469}\u200d\u{1F467}\u200d\u{1F466}";
  const emoji = parseJournal(`@@now\n${now}\n@@journal\n${ev({ ev: "review_end", ts: iso(0), review: "r", agent: "a".repeat(127) + family.repeat(4), attempt: 1, status: "ok", elapsed_s: 10, tokens: 1 })}\n@@end\n`) as RunStats;
  expect(Object.keys(emoji.byAgent)).toEqual(["a".repeat(127) + family]); // 128th grapheme kept whole
  const combining = parseJournal(`@@now\n${now}\n@@journal\n${ev({ ev: "review_end", ts: iso(0), review: "r", agent: "e\u0301".repeat(200), attempt: 1, status: "ok", elapsed_s: 10, tokens: 1 })}\n@@end\n`) as RunStats;
  expect(Object.keys(combining.byAgent)).toEqual(["\u00e9".repeat(128)]); // 128 graphemes, NFC-folded after the cut
  const cred = parseJournal(`@@now\n${now}\n@@journal\n${ev({ ev: "review_end", ts: iso(0), review: "r", agent: `token=${"s".repeat(500)}`, attempt: 1, status: "ok", elapsed_s: 10, tokens: 1 })}\n@@end\n`) as RunStats;
  expect(JSON.stringify(cred)).not.toContain("ssss");
  expect(Object.keys(cred.byAgent)).toEqual(["token=[redacted]"]);
});

test("agents are sent in the order of their names, whatever order their reviews ended in", () => {
  // Reviews that run side by side end in any order, and machines answer in any order: the same totals give the same bytes.
  const zeta = ev({ ev: "review_end", ts: iso(0), review: "r1", agent: "zeta", attempt: 1, status: "ok", elapsed_s: 10, tokens: 10 });
  const alpha = ev({ ev: "review_end", ts: iso(0), review: "r2", agent: "alpha", attempt: 1, status: "ok", elapsed_s: 10, tokens: 20 });
  const a = parseJournal(`@@now\n${now}\n@@journal\n${zeta}\n${alpha}\n@@end\n`) as RunStats;
  const b = parseJournal(`@@now\n${now}\n@@journal\n${alpha}\n${zeta}\n@@end\n`) as RunStats;
  expect(Object.keys(a.byAgent)).toEqual(["alpha", "zeta"]);
  expect(JSON.stringify(a)).toBe(JSON.stringify(b));
  expect(JSON.stringify(aggregate([a, b]))).toBe(JSON.stringify(aggregate([b, a])));
});

test("the 32 agents with the most tokens keep their names, and the rest are added up as other", () => {
  // The tail of a journal can name another agent in each of its 5000 events. A tie goes by name, so the order of
  // the events does not decide who keeps one. The limit holds for the run and for the fleet.
  const many = (n: number) => Array.from({ length: n }, (_, i) => ev({ ev: "review_end", ts: iso(0), review: `r${i}`, agent: `agent-${i}`, attempt: 1, status: "ok", elapsed_s: 10, tokens: i + 1 })).join("\n");
  const s = parseJournal(`@@now\n${now}\n@@journal\n${many(100)}\n@@end\n`) as RunStats;
  const keys = Object.keys(s.byAgent);
  expect(keys.length).toBe(33); // 32 named + other
  expect(s.byAgent.other).toEqual({ reviews: 68, tokens: (68 * 69) / 2 }); // agent-0..67 folded
  expect(s.byAgent["agent-99"]).toEqual({ reviews: 1, tokens: 100 });
  expect(keys).toEqual([...keys].sort()); // wire stays name-sorted
  const sum = (m: Record<string, { reviews: number; tokens: number }>) => Object.values(m).reduce((acc, a) => ({ reviews: acc.reviews + a.reviews, tokens: acc.tokens + a.tokens }), { reviews: 0, tokens: 0 });
  expect(sum(s.byAgent)).toEqual({ reviews: s.reviews, tokens: s.tokens });
  const reversed = parseJournal(`@@now\n${now}\n@@journal\n${many(100).split("\n").reverse().join("\n")}\n@@end\n`) as RunStats;
  expect(JSON.stringify(reversed.byAgent)).toBe(JSON.stringify(s.byAgent));
  const f = aggregate([s, s]);
  expect(Object.keys(f.byAgent).length).toBe(33);
  expect(sum(f.byAgent)).toEqual({ reviews: f.reviews, tokens: f.tokens });
  // A real agent named `other` keeps its counts; overflow folds into it.
  const withOther = parseJournal(`@@now\n${now}\n@@journal\n${many(40)}\n${ev({ ev: "review_end", ts: iso(0), review: "ro", agent: "other", attempt: 1, status: "ok", elapsed_s: 10, tokens: 7 })}\n@@end\n`) as RunStats;
  expect(defined(withOther.byAgent.other).reviews).toBeGreaterThan(1);
  expect(sum(withOther.byAgent)).toEqual({ reviews: withOther.reviews, tokens: withOther.tokens });
});

test("a machine with no journal yet reports zero work and no agent rate", () => {
  const s = parseJournal(`@@now\n${now}\n@@journal\n@@end\n`) as RunStats;
  expect([s.started, s.reviews, s.tokPerAgentS, s.linesAdded]).toEqual([null, 0, null, null]);
  expect(parseJournal("@@now\n1\n")).toBeNull();
});

// The trend, newest first: easier to read against "ago".
const back = (s: { trend: (number | null)[] }) => s.trend.toReversed();
const ended = (agoS: number, tokens: number) => ev({ ev: "review_end", ts: iso(agoS), review: "r", agent: "a", attempt: 1, status: "ok", tokens });
const read = (lines: string[], reviews: string[] = []) => parseJournal(`@@now\n${now}\n@@journal\n${lines.join("\n")}\n@@reviews\n${reviews.join("\n")}\n@@end\n`) as RunStats;

test("the trend counts each review in the ten minutes it ended in, and knows nothing from before the start", () => {
  // Started 45 minutes ago, so it ran in five spans; nothing ended in the fourth.
  const s = read([ev({ ev: "run_start", ts: iso(2700) }), ended(2500, 1200), ended(1800, 600), ended(1201, 6000), ended(601, 60), ended(600, 6000), ended(0, 600)]);
  expect(s.trend).toHaveLength(TREND_SPANS);
  expect(back(s).slice(0, 6)).toEqual([11, 0.1, 11, 0, 2, null]);
  expect(back(s).slice(5).every((v) => v === null)).toBe(true);
  expect(s.trend.at(-1)).toBe(s.tokPerS);
  // A run that began this minute has one value, a measured zero; no run has none.
  expect(back(read([ev({ ev: "run_start", ts: iso(60) })])).slice(0, 2)).toEqual([0, null]);
  expect(read([]).trend).toEqual(Array.from({ length: TREND_SPANS }, () => null));
  // Without its start, a run is known from the first review that ended.
  expect(back(read([ended(1500, 600)])).slice(0, 4)).toEqual([0, 0, 1, null]);
});

test("the trend of a cut journal says nothing about spans it no longer covers", () => {
  // 5,001 events, the first of them the sentinel: the kept ones begin 25 minutes ago, inside the third span.
  const many = [ended(9000, 60), ended(1500, 60), ...Array.from({ length: 4998 }, () => ended(700, 0)), ended(30, 600)];
  const s = read([ev({ ev: "run_start", ts: iso(90_000) })], many);
  expect(s.truncated).toBe(true);
  expect(back(s).slice(0, 4)).toEqual([1, 0, null, null]);
  expect(s.trendSpans).toBe(TREND_SPANS);
  expect(s.trend.at(-1)).toBe(s.tokPerS);
});

test("the trend survives hostile journals: stamps out of range, huge counts, no clock", () => {
  const s = read([ev({ ev: "run_start", ts: "9999-12-31T23:59:59Z" }), ended(-86_400, 600), ev({ ev: "review_end", ts: "0001-01-01T00:00:00Z", tokens: 5 }), ended(700, 1e308), ended(700, 1e308), ended(700, Number.MAX_VALUE)]);
  expect(s.trend).toHaveLength(TREND_SPANS);
  expect(back(s).slice(0, 3)).toEqual([0, Number.MAX_SAFE_INTEGER, 0]);
  expect(JSON.parse(JSON.stringify(s.trend))).toEqual(s.trend);
  const lost = parseJournal(`@@now\n@@journal\n${ended(60, 600)}\n@@end\n`) as RunStats;
  expect(lost.trend.every((v) => v === null)).toBe(true);
});

test("the fleet's trend sums who ran, and is unknown where nobody had started or a cut journal hides a machine", () => {
  const long = read([ev({ ev: "run_start", ts: iso(1700) }), ended(1500, 600), ended(60, 1200)]);
  const young = read([ev({ ev: "run_start", ts: iso(300) }), ended(30, 600)]);
  expect(back(aggregate([long, young, read([])])).slice(0, 4)).toEqual([3, 0, 1, null]);
  expect(aggregate([long, young]).trend.at(-1)).toBeCloseTo(aggregate([long, young]).tokPerS);
  expect(aggregate([]).trend).toEqual(Array.from({ length: TREND_SPANS }, () => null));
  // A cut journal hides reviews only while its run was running: the time before stays the other runs'.
  const cut = { ...young, truncated: true, trendSpans: 2 };
  expect([long.trendSpans, young.trendSpans, aggregate([long, young]).trendSpans]).toEqual([3, 1, 3]);
  expect(back(aggregate([long, cut])).slice(0, 4)).toEqual([3, null, 1, null]);
  // Records of another version or a hostile one: no value is no value, and none is below zero.
  const crafted = [{ trend: undefined }, { trend: ["1", -5, Number.NaN] }, { trend: [2, 3, 4] }] as unknown as Parameters<typeof sumTrends>[0];
  expect(sumTrends(crafted).slice(0, 4)).toEqual([2, 3, 4, null]);
});

test("fleet aggregate sums machines and keeps unmeasured lines null", () => {
  const a = parseJournal(`@@now\n${now}\n@@journal\n${journal}\n@@end\n`) as RunStats;
  const b = parseJournal(`@@now\n${now}\n@@journal\n@@end\n`) as RunStats;
  const f = aggregate([a, a, b]);
  expect([f.machines, f.reviews, f.tokens, f.inFlight, f.truncated]).toEqual([3, 4, 72000, 2, false]);
  expect(aggregate([a, { ...b, truncated: true }]).truncated).toBe(true);
  expect(f.tokPerS).toBeCloseTo((2 * 6000) / RATE_WINDOW_S);
  expect(f.linesAdded).toBe(24);
  expect(aggregate([b]).linesAdded).toBeNull();
  expect(f.byAgent.microagent).toEqual({ reviews: 2, tokens: 60000 });
});

test("the journal script takes a session id, also one of the older short form, and refuses anything else", () => {
  // The id becomes part of a remote shell command, as ~/.sortie/<id>/env.
  for (const bad of ["x; reboot", "20261211-122115; reboot", "../20261211-122115", "20261211-122115\nreboot", "$(reboot)", "", "20261211_122115"]) {
    expect(() => journalScript(bad), bad).toThrow("invalid session id");
  }
  expect(journalScript("1211-122115")).toContain("~/.sortie/1211-122115/env");
  expect(journalScript("20261211-122115")).toContain("~/.sortie/20261211-122115/env");
});

test("the journal script puts the newest run first with sort -r, not ls -r", () => {
  // Common BusyBox builds of `ls` (musl, Alpine) have no `-r`: no run would be found and no journal read.
  // `sort -r` is POSIX, and LC_ALL=C gives it the byte order that `ls` has. `ls` itself stays for the
  // pattern that matches no file: it prints nothing, so `sort` never gets the pattern as a name.
  const script = journalScript("20261211-122115");
  expect(script).not.toContain("ls -r");
  expect(script).toContain("LC_ALL=C ls ~/.local/state/gauntlet/runs/*/*.jsonl 2>/dev/null | LC_ALL=C sort -r | head -n 1");
});

test("the journal script reads the env file in the C locale", () => {
  // The locale of the remote login must not decide which keys awk finds.
  const script = journalScript("20261211-122115");
  expect(script).toContain("LC_ALL=C awk -F= '/^(GAUNTLET_HOME|XDG_STATE_HOME)=./{print $1}'");
});

test("the journal script takes the first run_start once with sed q, not grep -m", () => {
  // Common BusyBox builds of `grep` (musl, Alpine) refuse `-m`: neither the start nor the reviews would be read.
  const script = journalScript("20261211-122115");
  expect(script).not.toContain("grep -m");
  expect(script).toContain(`_rs=$(sed -n '/"ev":"run_start"/{p;q;}' "$f")`);
  expect(script).not.toContain(`grep '"ev":"run_start"' "$f" | head -n 1`);
});

test("a negative count of a machine adds nothing to the fleet, and a fraction is cut off", () => {
  const crafted = {
    started: null, reviews: 1.9, ok: -2, failed: 0, timeouts: 0, skipped: 0, other: 0, inFlight: -1,
    tokens: -500, thinking: -10, tokPerS: -1.5, tokPerAgentS: -2.5, linesAdded: -3, linesRemoved: 2.9,
    byAgent: { a: { reviews: -2, tokens: -100 } }, truncated: false,
  } as unknown as RunStats;
  const f = aggregate([crafted]);
  expect([f.reviews, f.ok, f.inFlight, f.tokens, f.thinking, f.tokPerS]).toEqual([1, 0, 0, 0, 0, 0]);
  expect([f.linesAdded, f.linesRemoved]).toEqual([0, 2]);
  expect(f.byAgent.a).toEqual({ reviews: 0, tokens: 0 });
});

// The journal script runs in the machine's login shell (here bash, HOME as the machine's home).
async function probeJournal(lines: string[], envFile: string | null) {
  const id = "20261211-122115";
  const home = join(import.meta.dir, "..", ".scratch", "journal-home");
  const runs = join(home, ".local", "state", "gauntlet", "runs", "2026-12-11");
  mkdirSync(runs, { recursive: true });
  mkdirSync(join(home, ".sortie", id), { recursive: true });
  writeFileSync(join(runs, "20261211T120000Z-1f4.jsonl"), `${lines.join("\n")}\n`);
  if (envFile !== null) writeFileSync(join(home, ".sortie", id, "env"), envFile);
  const p = Bun.spawn(["bash", "-c", journalScript(id)], { env: { HOME: home, PATH: process.env.PATH ?? "" }, stdout: "pipe", stderr: "ignore" });
  const out = await new Response(p.stdout).text();
  rmSync(home, { recursive: true });
  return parseJournal(out);
}

test("a journal longer than one probe keeps its start and says its counts are partial", async () => {
  const reviews = Array.from({ length: 3000 }, (_, n) => [
    ev({ ev: "review_start", ts: iso(3000 - n), review: `r${n}`, agent: "microagent", attempt: 1 }),
    ev({ ev: "review_end", ts: iso(3000 - n), review: `r${n}`, agent: "microagent", attempt: 1, status: "ok", tokens: 10 }),
  ]).flat();
  const s = (await probeJournal([ev({ ev: "run_start", ts: iso(3600) }), ...reviews], null)) as RunStats;
  expect(s.started).toBe(iso(3600));
  expect([s.reviews, s.truncated]).toEqual([2500, true]);
  const short = (await probeJournal([ev({ ev: "run_start", ts: iso(3600) }), ...reviews.slice(0, 4)], null)) as RunStats;
  expect([short.reviews, short.truncated]).toEqual([2, false]);
});

test("the journal script picks the latest run by its name, not by the time of its file", async () => {
  // The file of the older day has the later time, as after a step of the remote clock or a copy. `ls -t` would
  // pick it. The names of days and runs sort by the instant of the start.
  const id = "20261211-122115";
  const home = join(import.meta.dir, "..", ".scratch", "journal-home-latest");
  rmSync(home, { recursive: true, force: true });
  const older = join(home, ".local", "state", "gauntlet", "runs", "2026-11-01");
  const newer = join(home, ".local", "state", "gauntlet", "runs", "2026-11-02");
  mkdirSync(older, { recursive: true });
  mkdirSync(newer, { recursive: true });
  mkdirSync(join(home, ".sortie", id), { recursive: true });
  writeFileSync(join(older, "20261101T120000Z-aaaa.jsonl"), `${ev({ ev: "run_start", ts: "2026-11-01T12:00:00Z" })}\n`);
  writeFileSync(join(newer, "20261102T120000Z-bbbb.jsonl"), `${ev({ ev: "run_start", ts: "2026-11-02T12:00:00Z" })}\n`);
  const { utimesSync } = await import("node:fs");
  utimesSync(join(older, "20261101T120000Z-aaaa.jsonl"), new Date("2026-11-03T00:00:00Z"), new Date("2026-11-03T00:00:00Z"));
  utimesSync(join(newer, "20261102T120000Z-bbbb.jsonl"), new Date("2026-11-02T12:00:00Z"), new Date("2026-11-02T12:00:00Z"));
  const p = Bun.spawn(["bash", "-c", journalScript(id)], { env: { HOME: home, PATH: process.env.PATH ?? "" }, stdout: "pipe", stderr: "ignore" });
  const out = await new Response(p.stdout).text();
  rmSync(home, { recursive: true, force: true });
  expect((parseJournal(out) as RunStats).started).toBe("2026-11-02T12:00:00Z");
});

test("sessions that share one SSH server each read their own run, and a new one none", async () => {
  const [one, two, relaunched] = ["20261211-120000", "20261211-121500", "20261211-130000"] as const;
  const home = join(import.meta.dir, "..", ".scratch", `journal-home-shared-${process.pid}`);
  const runs = join(home, ".local", "state", "gauntlet", "runs", "2026-12-11");
  mkdirSync(runs, { recursive: true });
  // The run's first line is a log event, as gauntlet writes it before `run_start` outside a clean checkout.
  const write = (run: string, dir: string, ts: string) => writeFileSync(join(runs, `${run}.jsonl`), `${[
    ev({ ev: "log", ts, dir, text: "a log line" }), ev({ ev: "run_start", ts, dir }),
    ev({ ev: "review_end", ts, dir, review: "r", agent: "a", attempt: 1, status: "ok", tokens: 1 })].join("\n")}\n`);
  const started = async (id: string) => {
    const p = Bun.spawn(["sh", "-c", journalScript(id)], { env: { HOME: home, PATH: process.env.PATH ?? "" }, stdout: "pipe", stderr: "ignore" });
    const s = parseJournal(await new Response(p.stdout).text()) as RunStats;
    return [s.started, s.reviews];
  };
  try {
    write("20261211T120100Z-aaaa", `${home}/.sortie/${one}/alpha`, "2026-12-11T12:01:00Z");
    write("20261211T121600Z-bbbb", `${home}/.sortie/${two}/beta`, "2026-12-11T12:16:00Z");
    expect(await started(one)).toEqual(["2026-12-11T12:01:00Z", 1]);
    expect(await started(two)).toEqual(["2026-12-11T12:16:00Z", 1]);
    expect(await started(relaunched)).toEqual([null, 0]);
    // `one` starts again: until its first review ends the journal is empty and only its lock names the run.
    writeFileSync(join(runs, "20261211T121800Z-abc.jsonl"), "");
    mkdirSync(join(home, ".sortie", one, "alpha"), { recursive: true });
    writeFileSync(join(home, ".sortie", one, "alpha", ".gauntlet.lock"), `gauntlet 1.69.0 (pid ${process.pid}, run 20261211T121800Z-abc): starting\n`);
    expect(await started(one)).toEqual(["2026-12-11T12:18:00Z", 0]);
    expect(await started(two)).toEqual(["2026-12-11T12:16:00Z", 1]);
    // A Grok VM checks out at /workspace, outside any session directory.
    write("20261211T122000Z-cccc", "/workspace", "2026-12-11T12:20:00Z");
    expect(await started(relaunched)).toEqual(["2026-12-11T12:20:00Z", 1]);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("the reviews in flight are those that the lock of the checkout names", async () => {
  // gauntlet holds the start of a review back until one ends, so the journal alone is behind.
  const id = "20261211-120000", run = "20261211T120100Z-aaaa";
  const home = join(import.meta.dir, "..", ".scratch", `journal-home-lock-${process.pid}`);
  const runs = join(home, ".local", "state", "gauntlet", "runs", "2026-12-11");
  const checkout = join(home, ".sortie", id, "alpha");
  mkdirSync(runs, { recursive: true });
  mkdirSync(checkout, { recursive: true });
  const read = async (note: string | null, journal: string[]) => {
    writeFileSync(join(runs, `${run}.jsonl`), journal.map((l) => `${l}\n`).join(""));
    rmSync(join(checkout, ".gauntlet.lock"), { force: true });
    if (note !== null) writeFileSync(join(checkout, ".gauntlet.lock"), note);
    const p = Bun.spawn(["sh", "-c", journalScript(id)], { env: { HOME: home, PATH: process.env.PATH ?? "" }, stdout: "pipe", stderr: "ignore" });
    const s = parseJournal(await new Response(p.stdout).text()) as RunStats;
    return [s.started, s.reviews, s.inFlight];
  };
  const at = "2026-12-11T12:01:01Z";
  const first = [ev({ ev: "run_start", ts: at, dir: checkout }), ev({ ev: "review_start", ts: at, dir: checkout, review: "a-review", loop: 1, attempt: 1 }),
    ev({ ev: "review_end", ts: at, dir: checkout, review: "a-review", loop: 1, attempt: 1, status: "ok" })];
  const start = (review: string) => ev({ ev: "review_start", ts: at, dir: checkout, review, loop: 1, attempt: 1 });
  const note = (what: string, name = run, pid = process.pid) => `gauntlet 1.69.0 (pid ${pid}, run ${name}): ${what}\n`;
  try {
    expect(await read(note("a-review (claude)"), [])).toEqual(["2026-12-11T12:01:00Z", 0, 1]);
    expect(await read(note("b-review (claude:opus@high), c-review (codex)"), first)).toEqual([at, 1, 2]);
    // With several lanes the journal knows those that started before the last review ended, and a long note is cut.
    expect(await read(note("b-review (claude), d-review (claude), c-rev…"), [...first, start("b-review"), start("c-review")])).toEqual([at, 1, 3]);
    expect(await read(note("idle"), first)).toEqual([at, 1, 0]);
    expect(await read(note("b-review (claude)", `${run}1`), first)).toEqual([at, 1, 0]); // a later run's lock
    expect(await read("", first)).toEqual([at, 1, 0]); // released
    expect(await read(null, first)).toEqual([at, 1, 0]);
    // Killed (past the highest pid): the lanes the journal still has open died with it.
    const lanes = [...first, start("b-review"), start("c-review")];
    expect(await read(note("b-review (claude), c-review (claude)", run, 4194304), lanes)).toEqual([at, 1, 0]);
    // One review's name begins another's.
    expect(await read(note("b (claude), b-review (claude)"), [...first, start("b-review"), start("b")])).toEqual([at, 1, 2]);
    // Resumed: the successor's `run_start` ends them too, one directory at a time.
    const again = (dir: string) => ev({ ev: "run_start", ts: at, dir });
    expect(await read(note("d-review (claude)"), [...lanes, again(checkout)])).toEqual([at, 1, 1]);
    expect(await read(null, [...lanes, again(`${checkout}-2`)])).toEqual([at, 1, 2]);
    // The same review in two directories, open in the journal for one of them.
    mkdirSync(join(home, ".sortie", id, "beta"));
    writeFileSync(join(home, ".sortie", id, "beta", ".gauntlet.lock"), note("b-review (claude)"));
    expect(await read(note("b-review (claude)"), [...first, start("b-review")])).toEqual([at, 1, 2]);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("two passes of one review in two lanes are two reviews in flight", () => {
  const pass = (e: string, lane: number) => ev({ ev: e, ts: iso(60), dir: "/x", review: "sec-review", loop: 1, lane, attempt: 1 });
  const inFlight = (...lines: string[]) => (parseJournal(`@@now\n${now}\n@@journal\n${lines.join("\n")}\n@@end\n`) as RunStats).inFlight;
  expect(inFlight(pass("review_start", 1), pass("review_start", 2))).toBe(2);
  expect(inFlight(pass("review_start", 1), pass("review_start", 2), pass("review_end", 1))).toBe(1);
});

test("an env file that moves gauntlet's state is an error, not an empty run", async () => {
  const r = await probeJournal([ev({ ev: "run_start", ts: iso(3600) })], "OTEL_EXPORTER_OTLP_ENDPOINT=http://x\nGAUNTLET_HOME=/srv/g\n");
  expect(r).toEqual({ error: "the run's env file sets GAUNTLET_HOME, which moves gauntlet's journal out of ~/.local/state/gauntlet" });
});

test("a string in a numeric journal field cannot corrupt the totals", () => {
  const line = ev({ ev: "review_end", ts: iso(60), review: "r", agent: "a", attempt: "2", status: "ok", tokens: "999", thinking: "5", ins: "7", del: 1, elapsed_s: "10" });
  const s = parseJournal(`@@now\n${now}\n@@journal\n${line}\n@@end\n`) as RunStats;
  expect([s.tokens, s.thinking, s.linesAdded, s.linesRemoved, s.tokPerAgentS]).toEqual([0, 0, null, 1, null]);
});

test("a review of zero tokens has a rate of 0, and one without a valid token count has none", () => {
  // Missing telemetry is null and shows as `n/a`, never as zero (AGENTS.md). A negative count is malformed:
  // `intCount` adds 0 to the total for it, and it gives no rate.
  const zero = parseJournal(`@@now\n${now}\n@@journal\n${ev({ ev: "review_end", ts: iso(0), review: "r", agent: "a", attempt: 1, status: "ok", tokens: 0, elapsed_s: 10 })}\n@@end\n`) as RunStats;
  expect(zero.tokPerAgentS).toBe(0);
  const missing = parseJournal(`@@now\n${now}\n@@journal\n${ev({ ev: "review_end", ts: iso(0), review: "r", agent: "a", attempt: 1, status: "ok", elapsed_s: 10 })}\n@@end\n`) as RunStats;
  expect(missing.tokPerAgentS).toBeNull();
  const malformed = parseJournal(`@@now\n${now}\n@@journal\n${ev({ ev: "review_end", ts: iso(0), review: "r", agent: "a", attempt: 1, status: "ok", tokens: -5, elapsed_s: 10 })}\n@@end\n`) as RunStats;
  expect(malformed.tokPerAgentS).toBeNull();
  // The measured zero dilutes a later timed review's mean: (0 + 100) / (10 + 10) = 5.
  const mixed = parseJournal(`@@now\n${now}\n@@journal\n${ev({ ev: "review_end", ts: iso(0), review: "r0", agent: "a", attempt: 1, status: "ok", tokens: 0, elapsed_s: 10 })}\n${ev({ ev: "review_end", ts: iso(0), review: "r1", agent: "a", attempt: 1, status: "ok", tokens: 100, elapsed_s: 10 })}\n@@end\n`) as RunStats;
  expect(mixed.tokPerAgentS).toBeCloseTo(5);
});

test("sums too large for a number still give a rate, from the running means of the reviews", () => {
  const mk = (review: string) => ev({ ev: "review_end", ts: iso(0), review, agent: "a", attempt: 1, status: "ok", tokens: 10, elapsed_s: 1e308 });
  const o = parseJournal(`@@now\n${now}\n@@journal\n${mk("r1")}\n${mk("r2")}\n@@end\n`) as RunStats;
  expect(o.tokens).toBe(20);
  // 20 tokens over 2e308 s: the seconds overflow to Infinity, the rate does not.
  expect(o.tokPerAgentS).toBe(1e-307);
  const huge = (review: string) => ev({ ev: "review_end", ts: iso(0), review, agent: "a", attempt: 1, status: "ok", tokens: 1e308, elapsed_s: 1e308 });
  const both = parseJournal(`@@now\n${now}\n@@journal\n${huge("r1")}\n${huge("r2")}\n@@end\n`) as RunStats;
  expect(both.tokPerAgentS).toBe(1);
});

test("journal fields that are strings, negative or overflowing never reach totals", () => {
  const bad = ev({ ev: "review_end", ts: iso(0), review: "r", agent: "a", attempt: 1, status: "ok", elapsed_s: 10, tokens: "500", thinking: -10, ins: -3, del: 2 });
  const s = parseJournal(`@@now\n${now}\n@@journal\n${bad}\n@@end\n`) as RunStats;
  expect([s.tokens, s.thinking, s.linesAdded, s.linesRemoved, s.tokPerS, s.tokPerAgentS]).toEqual([0, 0, 0, 2, 0, null]);
  const future = ev({ ev: "review_end", ts: new Date((now + 100000) * 1000).toISOString(), review: "r", agent: "a", attempt: 1, status: "ok", elapsed_s: 10, tokens: 600 });
  expect((parseJournal(`@@now\n${now}\n@@journal\n${future}\n@@end\n`) as RunStats).tokPerS).toBe(0);
  const huge = ev({ ev: "review_end", ts: iso(0), review: "h", agent: "a", attempt: 1, status: "ok", elapsed_s: 10, tokens: 1e308, thinking: 1e308, ins: 1e308 });
  const o = parseJournal(`@@now\n${now}\n@@journal\n${huge}\n${huge}\n@@end\n`) as RunStats;
  expect(Number.isFinite(o.tokens)).toBe(true);
  expect(Number.isFinite(o.tokPerS)).toBe(true);
  expect(JSON.stringify(o)).not.toContain("Infinity");
  expect(JSON.stringify(aggregate([o]))).not.toContain("Infinity");
  // Fleet sums saturate at the largest exact integer: two clamped machines must not read back past it.
  expect(aggregate([o, o]).tokens).toBe(Number.MAX_SAFE_INTEGER);
  expect(aggregate([o, o]).byAgent.a?.tokens).toBe(Number.MAX_SAFE_INTEGER);
});

test("review_start and review_end pair across NFC/NFD spellings of dir and review", () => {
  // One writer may spell them NFD (macOS) and another NFC. An end that closed no start would leave a review in flight.
  const dirNfd = "/work/cafe\u0301";
  const dirNfc = dirNfd.normalize("NFC");
  const reviewNfd = "rev-cafe\u0301";
  const lines = [
    JSON.stringify({ dir: dirNfd, loop: 1, attempt: 1, review: reviewNfd, ev: "review_start", agent: "a" }),
    JSON.stringify({ dir: dirNfc, loop: 1, attempt: 1, review: reviewNfd.normalize("NFC"), ev: "review_end", agent: "a", status: "ok", tokens: 1, elapsed_s: 1, ts: "2026-12-11T13:40:00Z" }),
  ].join("\n");
  const stats = parseJournal(`@@now\n1765460000\n@@journal\n${lines}\n@@end\n`);
  if (!stats || "error" in stats) throw new Error("expected run stats");
  expect(stats.inFlight).toBe(0);
});

test("review_start and review_end pair across lone-surrogate and U+FFFD spellings of dir and review", () => {
  // The escape `\ud800` in a journal parses to a lone surrogate, which other writers replace with U+FFFD.
  const lines = [
    JSON.stringify({ dir: "caf\ud800dir", loop: 1, attempt: 1, review: "r\ud8001", ev: "review_start", agent: "a" }),
    JSON.stringify({ dir: "caf\uFFFDdir", loop: 1, attempt: 1, review: "r\uFFFD1", ev: "review_end", agent: "a", status: "ok", tokens: 1, elapsed_s: 1, ts: "2026-12-11T13:40:00Z" }),
  ].join("\n");
  const stats = parseJournal(`@@now\n1765460000\n@@journal\n${lines}\n@@end\n`);
  if (!stats || "error" in stats) throw new Error("expected run stats");
  expect(stats.inFlight).toBe(0);
  expect(stats.reviews).toBe(1);
});

test("parseJournal backward @@reviews scan handles empty, blank, CRLF, missing @@end, and MAX_EVENTS boundary", () => {
  expect(parseJournal("@@now\n100\n@@reviews\n")).toBeNull();
  expect((parseJournal("@@end\n") as RunStats).reviews).toBe(0);
  expect((parseJournal("@@end\n") as RunStats).truncated).toBe(false);
  const emptyRev = parseJournal(`@@now\n${now}\n@@reviews\n@@end\n`) as RunStats;
  expect([emptyRev.reviews, emptyRev.truncated]).toEqual([0, false]);
  const r = (i: number) => ev({ ev: "review_end", ts: iso(0), review: `r${i}`, agent: "a", status: "ok", tokens: 1, elapsed_s: 1 });
  const exact = parseJournal(`@@now\n${now}\n@@reviews\n\n${Array.from({ length: 5000 }, (_, i) => r(i)).join("\n")}\n\n@@end\n`) as RunStats;
  expect([exact.reviews, exact.truncated]).toEqual([5000, false]);
  const over = parseJournal(`@@now\n${now}\r\n@@reviews\r\n${Array.from({ length: 5001 }, (_, i) => r(i)).join("\r\n")}\r\n@@lock\r\n@@end\r\n`) as RunStats;
  expect([over.reviews, over.truncated]).toEqual([5000, true]);
});
