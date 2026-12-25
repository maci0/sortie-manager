/**
 * Read each machine's gauntlet journal at ~/.local/state/gauntlet/runs/DAY/RUN.jsonl.
 * The newest run of the session is read, not one of another session on the same server.
 * If its env file sets GAUNTLET_HOME or XDG_STATE_HOME, report the override and skip the read.
 * Reviews record outcome and tokens only at completion, so journal rates exclude live token ticks.
 */
import { codepoint } from "../codepoint.ts";
import { defined } from "../defined.ts";
import { splitFrames } from "./frames.ts";
import { redact } from "./redact.ts";
import { requireSessionId } from "./session.ts";
import { headGraphemes, replaceLoneSurrogates } from "./text.ts";
import { parseInstantMs } from "../instant.ts";
import { sumTrends, TREND_SPAN_S, TREND_SPANS } from "../trend.ts";

/** Newest review events kept per machine: bounds one probe's transfer. */
const MAX_EVENTS = 5000;
/** Window for the wall-clock token rate, and the length of one span of the trend. */
export const RATE_WINDOW_S: number = TREND_SPAN_S;
/** Agent-name cap in graphemes (the character unit every other "characters" cap names,
 * `src/launch.ts`): the name is a display identity (web/gauntlet.ts rows), never a key other
 * code matches on, so a journal line carrying an 8 MiB `agent` (the probe's kept tail) is cut
 * with `headGraphemes`, never inside a grapheme cluster or surrogate pair. */
const MAX_AGENT_CHARS = 128;
/** Distinct agent names kept per map: a journal's 5,000-event tail can spell 5,000 distinct
 * `agent` strings (each already cut to MAX_AGENT_CHARS), and every one rides the wire and
 * renders as a row. Past the cap only the top names by tokens survive and the rest fold into
 * the one `other` bucket, so the map stays bounded and its sums still total. */
const MAX_AGENTS = 32;
const OTHER_AGENT = "other";
const REVIEW_EVENTS = `'"ev":"(run_start|review_start|review_end)"'`;
// Journal numbers are untrusted: only finite numbers count, so a string or object cannot poison a total.
const finiteNum = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
/** Sums are clamped: JSON cannot carry Infinity, and a sum past 2^53 invents precision (MAX + MAX reads back 2^54 - 2). */
const fin = (v: number): number => (Number.isFinite(v) ? Math.min(v, Number.MAX_SAFE_INTEGER) : Number.MAX_SAFE_INTEGER);

/** Newest journals looked at for one that is not another session's: bounds the reads on a server with years of runs. */
const MAX_RUNS = 100;

/** Shell pattern for the note in the directory lock that the run of journal `$f` holds: `gauntlet 1.69.0 (pid 47, run ID): a-review (claude), …`. */
const RUN_NOTE = '"run $(basename "$f" .jsonl)[^0-9a-f]"';
/** Stands in for the note of a gauntlet that was killed: it leaves the note behind. */
const DEAD = "dead";
/** That note's start instant, from the run id, and the reviews in progress. gauntlet cuts it at 120 characters. */
const LOCK_NOTE = /^gauntlet \S+ \(pid \d+, run (\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z-[0-9a-f]+\): (.{0,240})$/;

/** Shell test on the journal `$f`: true when its run started in another session's directory. Sessions on one SSH server
 *  each check out under `~/.sortie/<id>/` but share gauntlet's state directory and its default metrics port. gauntlet
 *  writes no journal line until the first review ends: until then the lock in the checkout names the run. A run outside
 *  any session directory (a Grok VM's `/workspace`) counts as this session's. */
export function otherSessionsRun(id: string): string {
  requireSessionId(id);
  return `{ d=$(sed -n '/"ev":"run_start"/{p;q;}' "$f"); [ -n "$d" ] || { d=$(cd ~/.sortie && grep -l ${RUN_NOTE} */*/.gauntlet.lock 2>/dev/null); d=\${d:+"/.sortie/"$d}; }; case $d in *"/.sortie/${id}"[/\\"]*) false ;; *"/.sortie/"*) true ;; *) false ;; esac; }`;
}

/**
 * The run's start, its newest review events and one overflow sentinel. `moved` names (never values)
 * any env file key that moves gauntlet's state root.
 */
export function journalScript(id: string): string {
  requireSessionId(id);
  return [
    "echo @@now; date -u +%s;",
    // `LC_ALL=C` on the awk leg (the pslist pin in probes.ts): under a UTF-8
    // login locale `[A-Z]` is a collation range, so an env line naming a
    // GAUNTLET_HOME lookalike past Z could match (or a true name could miss)
    // depending on the remote locale instead of the ASCII key shape.
    `echo @@moved; LC_ALL=C awk -F= '/^(GAUNTLET_HOME|XDG_STATE_HOME)=./{print $1}' ~/.sortie/${id}/env 2>/dev/null;`,
    // Latest run by name, not mtime (`ls -t`): DAY is YYYY-MM-DD and RUN.jsonl names sort by start instant (20261211T120000Z-...), so reverse name order is chronological and immune to a remote clock step (fall-back repeat, NTP) or a touched/copied file reordering mtimes to pick a stale run. LC_ALL=C pins byte order, so a remote locale collation cannot reorder the name separators. Reverse with `sort -r`, not `ls -r`: BusyBox `ls` on common musl/Alpine builds has no `-r`, which would empty the pick (and the whole journal leg) instead of degrading; `sort -r` is POSIX and present in BSD/GNU/BusyBox alike. `ls` still guards the unexpanded-glob case (no match: error suppressed, no stdout to sort), so a literal pattern never reaches `sort` as a fake filename.
    `echo @@journal; LC_ALL=C ls ~/.local/state/gauntlet/runs/*/*.jsonl 2>/dev/null | LC_ALL=C sort -r | head -n ${MAX_RUNS} | while IFS= read -r f; do ${otherSessionsRun(id)} && continue;`,
    // One extra event detects truncation without scanning the entire journal again.
    // `grep | head -n 1`, not `grep -m 1`: BusyBox grep (musl/remotes that stock it) rejects `-m`
    // on common builds, which would fail the whole journal leg; `head` is the portable cap already
    // used for the `ls` pick above and the tail below.
    `grep '"ev":"run_start"' "$f" | head -n 1; echo @@reviews; grep -E ${REVIEW_EVENTS} "$f" | tail -n ${MAX_EVENTS + 1};`,
    // In a subshell: zsh ends the script over a pattern that matches no file. A Grok VM checks out at /workspace.
    `echo @@lock; (grep -h ${RUN_NOTE} ~/.sortie/${id}/*/.gauntlet.lock /workspace/.gauntlet.lock 2>/dev/null | while IFS= read -r n; do p=\${n#*"(pid "}; kill -0 "\${p%%,*}" 2>/dev/null || n=${DEAD}; printf '%s\\n' "$n"; done); break; done;`,
    "echo @@end",
  ].join(" ");
}

// Journal lines are untrusted remote JSON: every field stays `unknown` and is rechecked at its use below.
type Event = {
  ev?: unknown;
  ts?: unknown;
  dir?: unknown;
  review?: unknown;
  agent?: unknown;
  loop?: unknown;
  lane?: unknown;
  attempt?: unknown;
  status?: unknown;
  elapsed_s?: unknown;
  tokens?: unknown;
  thinking?: unknown;
  ins?: unknown;
  del?: unknown;
};

export type RunStats = {
  /** Null when the machine has no gauntlet journal yet. */
  started: string | null;
  reviews: number;
  ok: number;
  failed: number;
  timeouts: number;
  skipped: number;
  other: number;
  inFlight: number;
  tokens: number;
  thinking: number;
  /** Tokens of reviews that ended in the last RATE_WINDOW_S, per second of wall clock. */
  tokPerS: number;
  /** The same rate in each of the last 36 spans of RATE_WINDOW_S before the machine's own clock, oldest first, so the
   *  last value is `tokPerS`. Null before the run started and where a truncated journal no longer reaches. */
  trend: (number | null)[];
  /** How many of these spans, from the newest, the run was running in, or the longest of a fleet's runs. A null among them is a cut journal's. */
  trendSpans: number;
  /** Tokens per second of agent time, over every finished review that reported tokens. */
  tokPerAgentS: number | null;
  linesAdded: number | null;
  linesRemoved: number | null;
  /** Top MAX_AGENTS agents by tokens plus an `other` overflow bucket (`capAgents`). */
  byAgent: Record<string, { reviews: number; tokens: number }>;
  /** Journal exceeds MAX_EVENTS. All counts cover only the newest MAX_EVENTS review events. */
  truncated: boolean;
};

/** Finite non-negative journal number; 0 for missing, non-number, negative or non-finite. */
function count(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0;
}

/** Non-negative integer count (tokens, lines): a fractional read is malformed, never a fraction of a token. */
function intCount(v: unknown): number {
  return Math.floor(count(v));
}

/** Null when the probe answered no frame. */
export function parseJournal(output: string): RunStats | { error: string } | null {
  const s = splitFrames(output).frames[0];
  if (!s) return null;
  const moved = s.get("moved") ?? [];
  if (moved.length) return { error: `the run's env file sets ${[...new Set(moved)].join(" and ")}, which moves gauntlet's journal from ~/.local/state/gauntlet; not read` };
  const now = Number(s.get("now")?.[0]); // `date -u +%s`
  const lines = s.get("journal") ?? [];
  const reviews = s.get("reviews") ?? [];
  for (let i = Math.max(0, reviews.length - MAX_EVENTS); i < reviews.length; i++) lines.push(defined(reviews[i]));
  const st: RunStats = {
    started: null,
    reviews: 0,
    ok: 0,
    failed: 0,
    timeouts: 0,
    skipped: 0,
    other: 0,
    inFlight: 0,
    tokens: 0,
    thinking: 0,
    tokPerS: 0,
    trend: [],
    trendSpans: 0,
    tokPerAgentS: null,
    linesAdded: null,
    linesRemoved: null,
    // Null prototype: an agent named __proto__ or constructor is data, not a prototype to mutate.
    byAgent: Object.create(null) as Record<string, AgentCounts>,
    // The script tails MAX_EVENTS + 1 review events (journalScript), so a length past
    // MAX_EVENTS is exactly the overflow sentinel's signal; no second count exists.
    truncated: reviews.length > MAX_EVENTS,
  };
  // A retried attempt starts again without an end, so only a review's latest start can be open.
  const open = new Map<string, number>();
  /** Tokens by span of RATE_WINDOW_S, newest first. */
  const spans = Array.from({ length: TREND_SPANS }, () => 0);
  /** Seconds since the first review that ended, and since the first the journal lists. */
  let oldest = Number.NEGATIVE_INFINITY;
  let listed: number | null = null;
  let agentSeconds = 0;
  let tokensTimed = 0;
  // Running means of the timed reviews' tokens/elapsed, folded alongside the
  // sums: when a sum overflows (two 1e308 elapsed values) the means stay
  // finite per review, so their quotient still names the rate (see below).
  let timedCount = 0;
  let meanTokens = 0;
  let meanElapsed = 0;
  for (const line of lines) {
    let e: Event;
    try {
      e = JSON.parse(line) as Event;
    } catch {
      continue; // a line cut by tail or a concurrent write
    }
    if (typeof e !== "object" || e === null) continue;
    // NFC-fold the identity parts, like the agent name below: one writer spelling a path or
    // review name NFD (macOS) and another NFC would otherwise leave a phantom in-flight review
    // whose end never matches its start. Lone surrogates (from a `\ud800` journal escape) clean
    // to U+FFFD first, as `agentKey` does, so the lone and replacement spellings key alike.
    const keyDir = typeof e.dir === "string" ? replaceLoneSurrogates(e.dir).normalize("NFC") : "";
    const keyReview = typeof e.review === "string" ? replaceLoneSurrogates(e.review).normalize("NFC") : "";
    // The lane tells two passes of one review apart: `-r sec,sec --jobs 2` runs both at once.
    const key = `${keyDir}|${finiteNum(e.loop)}|${finiteNum(e.lane)}|${keyReview}`;
    const attempt = typeof e.attempt === "number" && Number.isFinite(e.attempt) ? e.attempt : 1;
    if (e.ev === "run_start") {
      // Only a zone-bearing stamp names an instant; a naive one would be read in the browser's zone downstream.
      // Store the trimmed stamp parseInstantMs accepted: it trims before matching, so the raw value
      // (padding included) is not the instant it proved, and Date.parse downstream would read the pad as-is.
      const ts = typeof e.ts === "string" ? e.ts.trim() : null;
      st.started ??= ts !== null && parseInstantMs(ts) !== null ? ts : null;
      // `gauntlet resume` continues the journal of a killed run: what that process had open in this directory is over.
      for (const k of open.keys()) if (k.startsWith(`${keyDir}|`)) open.delete(k);
    } else if (e.ev === "review_start") {
      open.set(key, Math.max(open.get(key) ?? 0, attempt));
    } else if (e.ev === "review_end") {
      if ((open.get(key) ?? 0) <= attempt) open.delete(key);
      st.reviews++;
      if (e.status === "ok") st.ok++;
      else if (e.status === "fail") st.failed++;
      else if (e.status === "timeout") st.timeouts++;
      else if (e.status === "skipped") st.skipped++;
      else st.other++;
      // A string in a numeric field would concatenate into the totals; only finite non-negative numbers count.
      const t = intCount(e.tokens);
      st.tokens += t;
      st.thinking += intCount(e.thinking);
      const elapsed = count(e.elapsed_s);
      // A reported 0 is measured: it belongs in the timed mean (0 tok/s), while a
      // missing/non-numeric field reads 0 through `intCount` alike but is unmeasured
      // and must stay out — missing telemetry stays null/`n/a`, never coerced to a
      // measured zero (AGENTS.md invariant). Only a finite numeric tokens field counts.
      if (typeof e.tokens === "number" && Number.isFinite(e.tokens) && e.tokens >= 0 && elapsed > 0) {
        tokensTimed += t;
        agentSeconds += elapsed;
        timedCount++;
        meanTokens += (t - meanTokens) / timedCount;
        meanElapsed += (elapsed - meanElapsed) / timedCount;
      }
      if (typeof e.ins === "number" && Number.isFinite(e.ins)) st.linesAdded = (st.linesAdded ?? 0) + Math.floor(Math.max(0, e.ins));
      if (typeof e.del === "number" && Number.isFinite(e.del)) st.linesRemoved = (st.linesRemoved ?? 0) + Math.floor(Math.max(0, e.del));
      // Agent names are identities: one NFC form, so NFD and NFC spellings of one agent total together.
      // Cut before NFC/redact: the probe tail can carry an 8 MiB agent string, unredacted its bytes
      // ride the wire per machine and again in the fleet map; the cap also shrinks unredacted.
      // Redacted like every other displayed remote string: an agent name is journal text a
      // workload controls, and a credential-shaped name (`Bearer …`, `token=…`) must not ride
      // to the page as a byAgent key — the wire keys are displayed verbatim (`web/app.ts`).
      const rawAgent = typeof e.agent === "string" && e.agent ? e.agent : "unknown";
      const agentKey = redact(replaceLoneSurrogates(headGraphemes(rawAgent, MAX_AGENT_CHARS).normalize("NFC")));
      st.byAgent[agentKey] ??= { reviews: 0, tokens: 0 };
      const a = st.byAgent[agentKey];
      a.reviews++;
      a.tokens += t;
      const atMs = parseInstantMs(e.ts);
      const at = atMs === null ? NaN : atMs / 1000;
      // A future stamp (machine clock ahead) is outside the window, not recent: without the lower bound it would count at every probe.
      const age = now - at;
      if (age >= 0) { // false for NaN: no clock or no stamp
        const span = Math.max(0, Math.ceil(age / RATE_WINDOW_S) - 1);
        if (span < TREND_SPANS) spans[span] = defined(spans[span]) + t;
        oldest = Math.max(oldest, age);
        listed ??= age;
      }
    }
  }
  // gauntlet writes `run_start` and each `review_start` only once a review ends: until then the lock alone knows of them.
  // Its note is cut, so with many lanes the count is a lower bound. Sixteen notes: one per directory of the run.
  // One process holds every lock of a run, so one dead note ends all its reviews.
  const notes = s.get("lock")?.slice(0, 16) ?? [];
  if (notes.includes(DEAD)) open.clear();
  const known = [...open.keys()].map((k) => k.slice(k.lastIndexOf("|") + 1));
  let unknown = 0;
  for (const line of notes) {
    const [, y, mo, d, h, mi, sec, doing = ""] = LOCK_NOTE.exec(line) ?? [];
    if (y === undefined) continue;
    const ts = `${y}-${mo}-${d}T${h}:${mi}:${sec}Z`;
    st.started ??= parseInstantMs(ts) !== null ? ts : null;
    if (doing === "starting" || doing === "idle") continue;
    for (const name of doing.split(", ").map((r) => r.replace(/ \(.*|…$/, ""))) {
      const same = known.indexOf(name);
      const at = same < 0 ? known.findIndex((k) => k.startsWith(name)) : same; // the last name can be cut
      if (at < 0) unknown++;
      else known.splice(at, 1); // another directory can run the same review
    }
  }
  st.inFlight = open.size + unknown;
  st.tokens = fin(st.tokens);
  st.thinking = fin(st.thinking);
  if (st.linesAdded !== null) st.linesAdded = fin(st.linesAdded);
  if (st.linesRemoved !== null) st.linesRemoved = fin(st.linesRemoved);
  for (const a of Object.values(st.byAgent)) a.tokens = fin(a.tokens);
  // Emit agents in name order, not journal encounter order: concurrent reviews end in
  // varying order, so encounter order would make one run's replay differ byte-for-byte
  // (the browser sorts for display either way; the wire map is the replay surface).
  st.byAgent = capAgents(st.byAgent);
  st.tokPerS = fin(defined(spans[0]) / RATE_WINDOW_S);
  const startMs = parseInstantMs(st.started);
  const ran = Math.max(oldest, startMs === null ? Number.NEGATIVE_INFINITY : now - startMs / 1000);
  // Reviews are listed by the instant they end: a cut journal holds all of a span once its first review is older.
  const covers = st.truncated ? listed ?? 0 : Number.POSITIVE_INFINITY;
  const running = (i: number) => Number.isFinite(now) && (i === 0 ? st.started !== null || st.reviews > 0 : ran > i * RATE_WINDOW_S);
  st.trendSpans = spans.filter((_, i) => running(i)).length;
  st.trend = spans.map((sum, i) => (running(i) && (i === 0 || covers >= (i + 1) * RATE_WINDOW_S) ? fin(sum / RATE_WINDOW_S) : null)).reverse();
  // Both sums must be finite: an overflowing agentSeconds (two 1e308 elapsed values) would otherwise read as a false 0 rate.
  // When a sum overflows but the rate itself is representable (two reviews of
  // 1e308 tokens in 1e308 s each rate 1 tok/s; two of 10 tokens in 1e308 s
  // each rate 1e-307), the per-review running means recover it: the rate is
  // meanTokens/meanElapsed, and neither mean overflows for finite reviews
  // (scaling an already-Infinity sum by its count cannot).
  st.tokPerAgentS = Number.isFinite(agentSeconds) && agentSeconds > 0 && Number.isFinite(tokensTimed) ? tokensTimed / agentSeconds : timedCount > 0 && Number.isFinite(meanTokens) && Number.isFinite(meanElapsed) && meanElapsed > 0 ? meanTokens / meanElapsed : null;
  if (st.tokPerAgentS !== null && !Number.isFinite(st.tokPerAgentS)) st.tokPerAgentS = null;
  return st;
}

export type FleetStats = Omit<RunStats, "started" | "tokPerAgentS"> & { machines: number };

type AgentCounts = RunStats["byAgent"][string];

/** Name-sorted agents on a null-prototype record: an agent named `__proto__` or `constructor` is data, not a prototype, and wire order must not depend on encounter/scrape order (a replay replays byte-for-byte). */
function sortedByAgent(byAgent: Record<string, AgentCounts>): RunStats["byAgent"] {
  const sorted: Record<string, AgentCounts> = Object.create(null) as Record<string, AgentCounts>;
  for (const agent of Object.keys(byAgent).sort(codepoint)) sorted[agent] = defined(byAgent[agent]);
  return sorted;
}

/** Bound one map to MAX_AGENTS named agents plus the overflow bucket. Ranking is by tokens
 * (the fleet panel's own order) with a name tiebreak, so which names survive and the summed
 * `other` bucket are pure functions of the counts, never of journal or scrape encounter
 * order. A real agent named `other` keeps its own entry; overflow folds into it. */
function capAgents(byAgent: Record<string, AgentCounts>): RunStats["byAgent"] {
  const names = Object.keys(byAgent);
  if (names.length <= MAX_AGENTS + 1) return sortedByAgent(byAgent);
  const ranked = names.filter((n) => n !== OTHER_AGENT).sort((a, b) => (defined(byAgent[b]).tokens - defined(byAgent[a]).tokens) || codepoint(a, b));
  const keep = new Set(ranked.slice(0, MAX_AGENTS));
  const capped: Record<string, AgentCounts> = Object.create(null) as Record<string, AgentCounts>;
  for (const name of keep) capped[name] = defined(byAgent[name]);
  let folded: AgentCounts | undefined;
  for (const name of names) {
    if (keep.has(name)) continue;
    const counts = defined(byAgent[name]);
    folded = folded ? { reviews: folded.reviews + counts.reviews, tokens: folded.tokens + counts.tokens } : { ...counts };
  }
  if (folded) {
    const prior = capped[OTHER_AGENT];
    capped[OTHER_AGENT] = prior ? { reviews: prior.reviews + folded.reviews, tokens: prior.tokens + folded.tokens } : folded;
  }
  return sortedByAgent(capped);
}

/** Fleet totals over every machine; unmeasured lines stay null. */
export function aggregate(runs: RunStats[]): FleetStats {
  const f: FleetStats = {
    machines: runs.length,
    reviews: 0,
    ok: 0,
    failed: 0,
    timeouts: 0,
    skipped: 0,
    other: 0,
    inFlight: 0,
    tokens: 0,
    thinking: 0,
    tokPerS: 0,
    trend: sumTrends(runs),
    trendSpans: 0,
    linesAdded: null,
    linesRemoved: null,
    byAgent: Object.create(null) as Record<string, AgentCounts>,
    truncated: false,
  };
  for (const r of runs) {
    f.truncated ||= r.truncated;
    // `count`/`intCount`, not `finiteNum`: a crafted record's negative or fractional
    // counts must not sum into negative (or fractional) fleet totals on the wire.
    // `tokPerS` is a rate, so it keeps its fraction; every count floors like parseJournal's.
    for (const k of ["reviews", "ok", "failed", "timeouts", "skipped", "other", "inFlight", "tokens", "thinking"] as const) f[k] += intCount(r[k]);
    f.tokPerS += count(r.tokPerS);
    f.trendSpans = Math.max(f.trendSpans, Math.min(TREND_SPANS, intCount(r.trendSpans)));
    if (typeof r.linesAdded === "number" && Number.isFinite(r.linesAdded)) f.linesAdded = (f.linesAdded ?? 0) + Math.max(0, Math.floor(r.linesAdded));
    if (typeof r.linesRemoved === "number" && Number.isFinite(r.linesRemoved)) f.linesRemoved = (f.linesRemoved ?? 0) + Math.max(0, Math.floor(r.linesRemoved));
    for (const [agent, a] of Object.entries(r.byAgent ?? {})) {
      // Same cap as parseJournal's agentKey: a crafted record's over-long name must not ride
      // the fleet wire either (cut before NFC/redact, surrogate-safe).
      const agentKey = redact(replaceLoneSurrogates(headGraphemes(agent, MAX_AGENT_CHARS).normalize("NFC")));
      f.byAgent[agentKey] ??= { reviews: 0, tokens: 0 };
      const t = f.byAgent[agentKey];
      t.reviews += intCount(a?.reviews);
      t.tokens += intCount(a?.tokens);
    }
  }
  for (const k of ["reviews", "ok", "failed", "timeouts", "skipped", "other", "inFlight", "tokens", "thinking", "tokPerS"] as const) f[k] = fin(f[k]);
  if (f.linesAdded !== null) f.linesAdded = fin(f.linesAdded);
  if (f.linesRemoved !== null) f.linesRemoved = fin(f.linesRemoved);
  for (const a of Object.values(f.byAgent)) {
    a.reviews = fin(Math.max(0, Math.floor(a.reviews)));
    a.tokens = fin(a.tokens);
  }
  // Same wire-order rule as parseJournal: fleet totals must not depend on scrape/machine order.
  f.byAgent = capAgents(f.byAgent);
  return f;
}
