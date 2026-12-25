/**
 * Read each machine's gauntlet journal at ~/.local/state/gauntlet/runs/DAY/RUN.jsonl.
 * The newest run of the session is read, not one of another session on the same server.
 * If its env file sets GAUNTLET_HOME or XDG_STATE_HOME, report the override and skip the read.
 * Reviews record outcome and tokens only at completion, so journal rates exclude live token ticks.
 */
import { codepoint } from "../codepoint.ts";
import { defined } from "../defined.ts";
import { redact } from "./redact.ts";
import { requireSessionId } from "./session.ts";
import { headGraphemes, replaceLoneSurrogates } from "./text.ts";
import { parseInstantMs } from "../instant.ts";
import { sumTrends, TREND_SPAN_S, TREND_SPANS } from "../trend.ts";

/** Newest review events kept per machine: bounds one probe's transfer. */
const MAX_EVENTS = 5000;
/** Window for the wall-clock token rate, and the length of one span of the trend. */
export const RATE_WINDOW_S: number = TREND_SPAN_S;
/** Graphemes kept of an agent's name, which is only displayed: a journal line can carry one as long as all
 * the output kept of a probe (8 MiB). `headGraphemes` never cuts inside a cluster or a surrogate pair. */
const MAX_AGENT_CHARS = 128;
/** Agent names kept per map. MAX_EVENTS reviews can name as many agents, and each is sent and drawn as a row.
 * Past the cap the names with the most tokens stay and the rest are summed under `other`, so the totals hold. */
const MAX_AGENTS = 32;
const OTHER_AGENT = "other";
const REVIEW_EVENTS = `'"ev":"(run_start|review_start|review_end)"'`;
// Journal numbers are untrusted: only finite numbers count, so a string or object cannot poison a total.
const finiteNum = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
/** Sums are clamped: JSON cannot carry Infinity, and past 2^53 a double no longer holds every integer. */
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
    // `LC_ALL=C`: the names match byte for byte, whatever the locale of the machine.
    `echo @@moved; LC_ALL=C awk -F= '/^(GAUNTLET_HOME|XDG_STATE_HOME)=./{print $1}' ~/.sortie/${id}/env 2>/dev/null;`,
    // Newest run first by name: DAY is YYYY-MM-DD and RUN begins with the start instant (20261211T120000Z-...). Not by
    // mtime, which a clock step on the machine or a touched or copied file puts out of order. `LC_ALL=C` keeps a locale
    // from sorting the separators in another way. `sort -r`, since BusyBox `ls` has no `-r` on common musl builds and
    // no journal would be read. `ls` prints nothing for a pattern without a match, so the pattern never passes as a file name.
    `echo @@journal; LC_ALL=C ls ~/.local/state/gauntlet/runs/*/*.jsonl 2>/dev/null | LC_ALL=C sort -r | head -n ${MAX_RUNS} | while IFS= read -r f; do _rs=$(sed -n '/"ev":"run_start"/{p;q;}' "$f"); d=$_rs; [ -n "$d" ] || { d=$(cd ~/.sortie && grep -l ${RUN_NOTE} */*/.gauntlet.lock 2>/dev/null); d=\${d:+"/.sortie/"$d}; }; case $d in *"/.sortie/${id}"[/\\"]*) ;; *"/.sortie/"*) continue;; esac;`,
    // Print the run_start captured above instead of scanning `$f` again. One event more than is kept shows that the journal was cut.
    `[ -z "$_rs" ] || printf '%s\\n' "$_rs"; echo @@reviews; grep -E ${REVIEW_EVENTS} "$f" | tail -n ${MAX_EVENTS + 1};`,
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
  /** The MAX_AGENTS agents with the most tokens; `capAgents` sums the others under `other`. */
  byAgent: Record<string, { reviews: number; tokens: number }>;
  /** The journal has more than MAX_EVENTS review events. All counts cover only the newest MAX_EVENTS. */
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

/** NFC, grapheme-capped, lone-surrogate-replaced and redacted agent key. */
const cleanAgentKey = (name: string): string => redact(replaceLoneSurrogates(headGraphemes(name, MAX_AGENT_CHARS).normalize("NFC")));

/** Scan the first frame, keeping only the last `MAX_EVENTS` `@@reviews` lines via a backward scan so earlier lines are never touched. */
function readJournalFrame(output: string): { sections: Map<string, string[]>; truncated: boolean } | null {
  const buf = output.includes("\r") && output.includes("\r\n") ? output.replaceAll("\r\n", "\n") : output;
  let end: number;
  for (let from = 0; ;) {
    const at = buf.indexOf("@@end\n", from);
    if (at < 0) return null;
    if (at === 0 || buf[at - 1] === "\n") { end = at; break; }
    from = at + 1;
  }
  const sections = new Map<string, string[]>();
  let cur: string[] | undefined;
  let revStart = -1;
  let revEnd = -1;
  let pos = 0;
  while (pos < end) {
    const nl = buf.indexOf("\n", pos);
    const lineEnd = nl < 0 || nl > end ? end : nl;
    if (buf.charCodeAt(pos) === 64 && buf.charCodeAt(pos + 1) === 64) {
      const name = buf.slice(pos + 2, lineEnd).trim();
      if (name === "reviews") {
        cur = undefined;
        revStart = lineEnd + 1;
        if (revStart >= end || (buf.charCodeAt(revStart) === 64 && buf.charCodeAt(revStart + 1) === 64)) {
          revEnd = revStart;
        } else {
          const next = buf.indexOf("\n@@", revStart);
          revEnd = next < 0 || next + 1 > end ? end : next + 1;
        }
        pos = revEnd;
        continue;
      }
      cur = [];
      sections.set(name, cur);
    } else if (cur && lineEnd > pos) {
      cur.push(buf.slice(pos, lineEnd));
    }
    pos = lineEnd + 1;
  }
  let truncated = false;
  if (revStart >= 0 && revEnd > revStart) {
    const reviews: string[] = [];
    let cursor = revEnd;
    let count = 0;
    while (cursor > revStart) {
      const lineEnd = buf.charCodeAt(cursor - 1) === 10 ? cursor - 1 : cursor;
      if (lineEnd <= revStart) break;
      const prevNl = buf.lastIndexOf("\n", lineEnd - 1);
      const lineStart = prevNl < revStart ? revStart : prevNl + 1;
      if (lineEnd > lineStart) {
        count++;
        if (count > MAX_EVENTS) { truncated = true; break; }
        reviews.push(buf.slice(lineStart, lineEnd));
      }
      if (prevNl < revStart) break;
      cursor = prevNl;
    }
    reviews.reverse();
    sections.set("reviews", reviews);
  }
  return { sections, truncated };
}

/** Null when the probe answered no frame. */
export function parseJournal(output: string): RunStats | { error: string } | null {
  const frame = readJournalFrame(output);
  if (!frame) return null;
  const { sections: s, truncated } = frame;
  const moved = s.get("moved") ?? [];
  if (moved.length) return { error: `the run's env file sets ${[...new Set(moved)].join(" and ")}, which moves gauntlet's journal out of ~/.local/state/gauntlet` };
  const now = Number(s.get("now")?.[0]); // `date -u +%s`
  const lines = s.get("journal") ?? [];
  const reviews = s.get("reviews") ?? [];
  for (const r of reviews) lines.push(r);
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
    // `journalScript` sends one event more than is kept when the journal has more.
    truncated,
  };
  // A retried attempt starts again without an end, so only a review's latest start can be open.
  const open = new Map<string, number>();
  // Per-call memos: runs typically repeat a handful of dir, review, agent, and timestamp strings.
  const dirMemo = new Map<string, string>();
  const reviewMemo = new Map<string, string>();
  const agentMemo = new Map<string, string>();
  const tsMemo = new Map<string, number | null>();
  /** Tokens by span of RATE_WINDOW_S, newest first. */
  const spans = Array.from({ length: TREND_SPANS }, () => 0);
  /** Seconds since the first review that ended, and since the first the journal lists. */
  let oldest = Number.NEGATIVE_INFINITY;
  let listed: number | null = null;
  let agentSeconds = 0;
  let tokensTimed = 0;
  // Running means beside the sums: they stay finite where a sum overflows, and give the same rate (`tokPerAgentS` below).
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
    // Path and review name in NFC: a start in one spelling and its end in another (macOS writes NFD) would not
    // match, and the review would stay in flight. A lone surrogate (a `\ud800` escape in the journal) becomes
    // U+FFFD first, as in `agentKey`, so both spellings give one key.
    let keyDir = "";
    if (typeof e.dir === "string") {
      let cached = dirMemo.get(e.dir);
      if (cached === undefined) {
        cached = replaceLoneSurrogates(e.dir).normalize("NFC");
        dirMemo.set(e.dir, cached);
      }
      keyDir = cached;
    }
    let keyReview = "";
    if (typeof e.review === "string") {
      let cached = reviewMemo.get(e.review);
      if (cached === undefined) {
        cached = replaceLoneSurrogates(e.review).normalize("NFC");
        reviewMemo.set(e.review, cached);
      }
      keyReview = cached;
    }
    // The lane tells two passes of one review apart: `-r sec,sec --jobs 2` runs both at once.
    const key = `${keyDir}|${finiteNum(e.loop)}|${finiteNum(e.lane)}|${keyReview}`;
    const attempt = typeof e.attempt === "number" && Number.isFinite(e.attempt) ? e.attempt : 1;
    if (e.ev === "run_start") {
      // Only a stamp with a zone names an instant: the browser would read one without in its own zone. It is stored
      // trimmed, as `parseInstantMs` read it: `Date.parse` does not trim.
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
      // A reported 0 is a measurement and counts in the timed mean. A missing or malformed field, which `intCount`
      // also reads as 0, is none and stays out.
      if (typeof e.tokens === "number" && Number.isFinite(e.tokens) && e.tokens >= 0 && elapsed > 0) {
        tokensTimed += t;
        agentSeconds += elapsed;
        timedCount++;
        meanTokens += (t - meanTokens) / timedCount;
        meanElapsed += (elapsed - meanElapsed) / timedCount;
      }
      if (typeof e.ins === "number" && Number.isFinite(e.ins)) st.linesAdded = (st.linesAdded ?? 0) + Math.floor(Math.max(0, e.ins));
      if (typeof e.del === "number" && Number.isFinite(e.del)) st.linesRemoved = (st.linesRemoved ?? 0) + Math.floor(Math.max(0, e.del));
      // NFC, so both spellings of one name are summed together. Cut first (MAX_AGENT_CHARS), so the rest works on a
      // short text. Redacted like all displayed remote text: the workload writes the journal, and the page shows
      // these keys as they come, a name shaped like a credential (`Bearer …`, `token=…`) included.
      const rawAgent = typeof e.agent === "string" && e.agent ? e.agent : "unknown";
      let cachedAgent = agentMemo.get(rawAgent);
      if (cachedAgent === undefined) {
        cachedAgent = cleanAgentKey(rawAgent);
        agentMemo.set(rawAgent, cachedAgent);
      }
      const agentKey = cachedAgent;
      const a = (st.byAgent[agentKey] ??= { reviews: 0, tokens: 0 });
      a.reviews++;
      a.tokens += t;
      let atMs: number | null = null;
      if (typeof e.ts === "string") {
        const cachedTs = tsMemo.get(e.ts);
        if (cachedTs !== undefined) {
          atMs = cachedTs;
        } else {
          atMs = parseInstantMs(e.ts);
          tsMemo.set(e.ts, atMs);
        }
      }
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
  st.byAgent = capAgents(st.byAgent);
  st.tokPerS = fin(defined(spans[0]) / RATE_WINDOW_S);
  const startMs = parseInstantMs(st.started);
  const ran = Math.max(oldest, startMs === null ? Number.NEGATIVE_INFINITY : now - startMs / 1000);
  // Reviews are listed by the instant they end: a cut journal holds all of a span once its first review is older.
  const covers = st.truncated ? listed ?? 0 : Number.POSITIVE_INFINITY;
  const running = (i: number) => Number.isFinite(now) && (i === 0 ? st.started !== null || st.reviews > 0 : ran > i * RATE_WINDOW_S);
  st.trendSpans = spans.filter((_, i) => running(i)).length;
  st.trend = spans.map((sum, i) => (running(i) && (i === 0 || covers >= (i + 1) * RATE_WINDOW_S) ? fin(sum / RATE_WINDOW_S) : null)).reverse();
  // A sum of finite readings can overflow: with `agentSeconds` at Infinity (two reviews of 1e308 s) the rate would
  // read 0. The means do not overflow, and their quotient is the same rate.
  st.tokPerAgentS = Number.isFinite(agentSeconds) && agentSeconds > 0 && Number.isFinite(tokensTimed) ? tokensTimed / agentSeconds : timedCount > 0 && Number.isFinite(meanTokens) && Number.isFinite(meanElapsed) && meanElapsed > 0 ? meanTokens / meanElapsed : null;
  if (st.tokPerAgentS !== null && !Number.isFinite(st.tokPerAgentS)) st.tokPerAgentS = null;
  return st;
}

export type FleetStats = Omit<RunStats, "started" | "tokPerAgentS"> & { machines: number };

type AgentCounts = RunStats["byAgent"][string];

/** `byAgent` in name order, so the answer is the same bytes whatever order reviews ended or machines answered in. Null prototype: see `parseJournal`. */
function sortedByAgent(byAgent: Record<string, AgentCounts>): RunStats["byAgent"] {
  const sorted: Record<string, AgentCounts> = Object.create(null) as Record<string, AgentCounts>;
  for (const agent of Object.keys(byAgent).sort(codepoint)) sorted[agent] = defined(byAgent[agent]);
  return sorted;
}

/** At most MAX_AGENTS named agents, and the rest summed under `other`. Ranked by tokens, as the fleet panel
 * lists them, then by name, so the order of the journal or of the machines never decides which names stay.
 * The rest is added to an agent that is really called `other`. */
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
  const agentMemo = new Map<string, string>();
  for (const r of runs) {
    f.truncated ||= r.truncated;
    // `intCount`, so a malformed record cannot make a total negative or fractional. `tokPerS` is a rate and keeps its fraction.
    for (const k of ["reviews", "ok", "failed", "timeouts", "skipped", "other", "inFlight", "tokens", "thinking"] as const) f[k] += intCount(r[k]);
    f.tokPerS += count(r.tokPerS);
    f.trendSpans = Math.max(f.trendSpans, Math.min(TREND_SPANS, intCount(r.trendSpans)));
    if (typeof r.linesAdded === "number" && Number.isFinite(r.linesAdded)) f.linesAdded = (f.linesAdded ?? 0) + Math.max(0, Math.floor(r.linesAdded));
    if (typeof r.linesRemoved === "number" && Number.isFinite(r.linesRemoved)) f.linesRemoved = (f.linesRemoved ?? 0) + Math.max(0, Math.floor(r.linesRemoved));
    for (const [agent, a] of Object.entries(r.byAgent ?? {})) {
      // The same rules as for `agentKey` in `parseJournal`.
      let cachedAgent = agentMemo.get(agent);
      if (cachedAgent === undefined) {
        cachedAgent = cleanAgentKey(agent);
        agentMemo.set(agent, cachedAgent);
      }
      const agentKey = cachedAgent;
      const t = (f.byAgent[agentKey] ??= { reviews: 0, tokens: 0 });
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
  f.byAgent = capAgents(f.byAgent);
  return f;
}
