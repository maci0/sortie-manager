import { hasInvisible } from "../invisible.ts";
import { childEnv } from "./childenv.ts";
import { ageOf, durationMsOf, monoClock, wallClock } from "./clock.ts";
import { GROUP_SPAWN, collectOutput, killGroup } from "./spawn.ts";
import type { CollectTimers } from "./timers.ts";
import { logLine } from "./log.ts";
import type { LogField } from "./logtypes.ts";
import { currentRegistry, ridField } from "./requestctx.ts";
import { mapJsonStrings, redact } from "./redact.ts";
import { headChars, headGraphemes, replaceLoneSurrogates, tailChars } from "./text.ts";

/** Upper bound on one sortie call; `rm` and the launch wait on a cloud API, everything else returns in seconds. */
const CALL_TIMEOUT_MS = 10 * 60_000;
/** UTF-16 code units (tailChars units), not bytes: astral text counts double here. */
const STDERR_TAIL_CHARS = 4096;
const PROTOCOL_PREVIEW_CHARS = 200;
/** Kept stdout per call. `ls`/`schema` answers are a few KB; a larger answer is not a document this server can use. */
const STDOUT_KEEP_BYTES = 16 * 1024 * 1024;
/**
 * Nesting ceiling for one `sortie -o json` document. `JSON.parse` itself accepts a
 * document nested 1M deep, but `JSON.stringify` (every `Response.json` here) goes
 * recursive past roughly 30k and throws `RangeError` on the request path, so a
 * hostile or broken backend could nest a valid answer past stringification and
 * fail every request that echoes it. Real answers nest a handful of levels; 1000
 * is far above them and far below the stringify ceiling. Refused as a protocol
 * error, like a non-JSON document: one dead backend must not poison the fleet.
 */
export const MAX_JSON_DEPTH = 1000;

/** Nesting depth of a parsed JSON value, iterative (explicit stack): the ceiling `sortieJSON` refuses past. Scalars are 0. */
export function jsonDepth(v: unknown): number {
  let deepest = 0;
  const stack: [unknown, number][] = [[v, 0]];
  while (stack.length > 0) {
    const [value, depth] = stack.pop() as [unknown, number];
    if (depth > deepest) deepest = depth;
    // Early exit: this node already sits at the ceiling, so the true depth is
    // at least MAX_JSON_DEPTH + 1 (its container chain plus this level) -- the
    // only fact callers need. Exact depth below the ceiling is measured whole.
    if (depth >= MAX_JSON_DEPTH && value !== null && typeof value === "object") return MAX_JSON_DEPTH + 1;
    if (Array.isArray(value)) for (const item of value) stack.push([item, depth + 1]);
    else if (value !== null && typeof value === "object") for (const item of Object.values(value as Record<string, unknown>)) stack.push([item, depth + 1]);
  }
  return deepest;
}

type SortieOk = { ok: true; data: unknown };
type SortieErr = { ok: false; kind: string; message: string; exitCode: number; stdout?: string };
export type SortieResult = SortieOk | SortieErr;

/** The slice of `Config` (`config.ts`) `sortieJSON` reads — sortie path plus the injected clocks — named structurally so this low-level spawner never value-imports `config.ts` (its `bun:sqlite`/Nomad load chain). `clock.ts` already takes the same structural `{now?}`. */
export type SortieConfig = { sortie: string; now?: (() => number) | undefined; timers?: CollectTimers | undefined };

/** Characters read past a cut so a credential the cut would split is masked whole. Bounded, as `redact` stalls on large hostile text. */
const REDACT_MARGIN = 4096;

/**
 * Last `max` characters of `s`, redacted before the cut: cut first, a tail starting just past
 * `--token` shows its value. The margin itself is dropped again, since a value at its far edge may
 * have lost its name too; a tail masked down to less than the margin comes back shorter.
 */
export function redactedTail(s: string, max: number): string {
  const near = tailChars(s, max + REDACT_MARGIN);
  const clean = redact(near);
  return tailChars(clean, near.length < s.length ? Math.min(max, clean.length - REDACT_MARGIN) : max);
}

/** First `max` characters of `s`, redacted before the cut like `redactedTail`: a cut ahead of the `@` or closing quote that marks a value would leave it readable. */
function redactedHead(s: string, max: number): string {
  const near = headChars(s, max + REDACT_MARGIN);
  const clean = redact(near);
  return headChars(clean, near.length < s.length ? Math.min(max, clean.length - REDACT_MARGIN) : max);
}

/** Parses the error line `-o json` writes on stderr: {"error":{"kind","message"}}. */
export function parseSortieError(stderr: string, exitCode: number): SortieErr {
  // `\r?\n`: a CRLF-writing host (or a sortie shim under a Windows-style
  // wrapper) must not glue `\r` onto the JSON line this scan keys on.
  const lines = stderr.trim().split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]?.trim() ?? "";
    if (!line.startsWith("{")) continue;
    try {
      const e = (JSON.parse(line) as { error?: { kind?: unknown; message?: unknown } | null }).error;
      if (e && typeof e.message === "string") {
        return { ok: false, kind: typeof e.kind === "string" ? replaceLoneSurrogates(e.kind) : "error", message: replaceLoneSurrogates(e.message), exitCode };
      }
    } catch {
      // Earlier progress line beginning with "{", before the JSON error.
    }
  }
  // The tail is remote text too: a lone surrogate there is not valid Unicode scalar
  // text and no UTF-8 encoder can emit it, so clean it like the structured arm above
  // (and like the stdout document in `sortieJSON`).
  const tail = replaceLoneSurrogates(redactedTail(stderr, STDERR_TAIL_CHARS)).trim();
  return { ok: false, kind: "error", message: tail || `sortie exited ${exitCode}`, exitCode };
}

/**
 * Failure log for one sortie -o json call: which command, its exit code and how long it took,
 * so a spike in 5xx has a line that names the dependency. Success logs nothing: ls runs every
 * poll and a success line per poll would drown real failures. usage is the caller's fault and
 * is already answered 400 to the page, so it stays unlogged; everything else is warned once here,
 * since the HTTP layer only logs the response, never why sortie failed.
 */

/** Bounded metric kind for one `sortie -o json` call: the command is the first non-flag argv element, so the metric stays named instead of folding every flagged launch to `other`. */
function metricKind(args: string[]): string {
  const cmd = args.find((a) => !a.startsWith("-"));
  return cmd ?? "";
}

function logSortieFailure(started: number, args: string[], r: SortieResult, now: () => number = () => performance.now(), ts: () => number = () => Date.now()): void {
  // `cancelled` is a shutdown abort, not a dependency failure: logging it at warn would
  // fill the log with a drain storm that reads as an outage. The counter still moves.
  if (r.ok || r.kind === "usage" || r.kind === "cancelled") return;
  const fields: Record<string, LogField> = {
    ...ridField(),
    cmd: metricKind(args) || null,
    kind: r.kind,
    exitCode: r.exitCode,
    durationMs: durationMsOf(now(), started),
    error: redactedTail(r.message, 1000) || null,
  };
  logLine("warn", "sortie command failed", fields, undefined, ts);
}

/** Runs `sortie -o json ARGS` and returns its JSON document or its reported error. A spawn failure is a `spawn` error, never a throw: callers that fan out per copy or per machine report it per item. */
export async function sortieJSON(cfg: SortieConfig, args: string[], cwd?: string, opts?: { logFailure?: boolean; signal?: AbortSignal; timeoutMs?: number; maxBytes?: number }): Promise<SortieResult> {
  const now = monoClock(cfg);
  const ts = wallClock(cfg);
  const started = now();
  // The serving server's registry, bound by `enterRequest` (requestctx.ts): every finished call counts
  // here, on success and failure alike, so a `ls`/`rm` outage shows in the counters even when
  // the HTTP layer only logs the 502 it answered. Null outside a server (startup, tests). The ALS
  // rid likewise supplies failure-log correlation, so neither is threaded through opts.
  const reg = currentRegistry();
  let proc: ReturnType<typeof Bun.spawn<"ignore", "pipe", "pipe">>;
  const observe = (r: SortieResult, outcome: string): SortieResult => {
    reg?.sortieEnd(metricKind(args), outcome, ageOf(now(), started) / 1000);
    if (opts?.logFailure) logSortieFailure(started, args, r, now, ts);
    return r;
  };
  if (opts?.signal?.aborted) return observe({ ok: false, kind: "cancelled", message: "Manager is shutting down", exitCode: -1 }, "cancelled");
  try {
    proc = Bun.spawn([cfg.sortie, "-o", "json", ...args], {
      ...(cwd !== undefined ? { cwd } : {}),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      ...GROUP_SPAWN,
      env: childEnv(process.env),
    });
  } catch (e) {
    const r: SortieResult = { ok: false, kind: "spawn", message: `cannot run ${cfg.sortie}: ${e instanceof Error ? e.message : String(e)}`, exitCode: -1 };
    return observe(r, "spawn");
  }
  const abort = () => { if (proc.exitCode === null) killGroup(proc); };
  opts?.signal?.addEventListener("abort", abort, { once: true });
  const timeoutMs = opts?.timeoutMs ?? CALL_TIMEOUT_MS;
  const { out: stdout, err: stderr, code: exitCode, timedOut } = await collectOutput(proc, { timeoutMs, maxBytes: opts?.maxBytes ?? STDOUT_KEEP_BYTES, ...(cfg.timers ? { timers: cfg.timers } : {}) })
    .finally(() => opts?.signal?.removeEventListener("abort", abort));
  const done = (r: SortieResult): SortieResult => observe(r, r.ok ? "ok" : timedOut ? "timeout" : r.kind);
  if (timedOut) {
    // A deadline kill, named for the counter: kind "error" would fold to the generic outcome
    // and a timeout storm would read as ordinary failures.
    // Command name only, never the joined argv: a launch argv carries operator-supplied
    // values (message, env, paths) that this message rides to the page and the log tail.
    return observe({ ok: false, kind: "error", message: `sortie ${args[0] ?? ""} timed out after ${timeoutMs} ms`, exitCode: -1 }, "timeout");
  }
  if (exitCode !== 0) {
    const err = parseSortieError(stderr, exitCode);
    return stdout ? done({ ...err, stdout }) : done(err);
  }
  try {
    // JSON text can carry a lone surrogate: it is not valid Unicode scalar text and no
    // UTF-8 encoder can emit it, so it would become U+FFFD (or invalid bytes) on the wire.
    // Clean at ingestion, the one boundary every sortie answer crosses. The raw-text scan
    // (`mayHoldLoneEscape`) keeps the clean path at parse cost alone (~4x on a 512-item
    // `ls` document); a hit still rebuilds the parsed tree.
    const data = JSON.parse(stdout) as unknown;
    if (jsonDepth(data) > MAX_JSON_DEPTH) {
      return done({ ok: false, kind: "protocol", message: `sortie printed a document nested past ${MAX_JSON_DEPTH} levels`, exitCode });
    }
    return done({ ok: true, data: mayHoldLoneEscape(stdout) ? cleanLoneSurrogates(data) : data });
  } catch (e) {
    // Name the parse cause beside the preview: two different corruptions (truncated
    // mid-string, trailing garbage) otherwise read identically from the preview
    // alone, and `logSortieFailure` logs only this message — the SyntaxError's
    // position/reason would be discarded exactly where the operator needs it.
    return done({ ok: false, kind: "protocol", message: `sortie printed no JSON document (${e instanceof Error ? e.message : String(e)}): ${stdout ? redactedHead(stdout, PROTOCOL_PREVIEW_CHARS) : "(empty output)"}`, exitCode });
  }
}

/** Launch schema read from `sortie schema`. */
export type Schema = {
  version: string;
  launch: "run";
  workloadTTL?: boolean;
  sessionName?: boolean;
  labels?: boolean;
  rendezvous?: string[];
  /** `prune` lists `--yes` (0.32.0 and later): without it, it only previews. Older builds refuse the flag. */
  pruneYes?: boolean;
  profiles: string[];
  backends: string[];
};

type SchemaArg = { name?: unknown; enum?: unknown };
type SchemaCommand = { name?: unknown; args?: SchemaArg[] };
type SchemaDoc = { version?: unknown; commands?: SchemaCommand[] };

/**
 * Whether raw JSON text may hold a lone-surrogate escape (`\ud800` without its low partner,
 * or a stray `\udc00`-`\udfff`). Lone halves can only enter parsed strings through such
 * escapes, so a text with none provably parses clean and skips the tree rebuild. The scan
 * may false-positive (an escaped backslash before `u`, for example, `\\ud800` in the text): the
 * caller then rebuilds and `replaceLoneSurrogates` leaves the clean strings untouched, so
 * the result is identical either way — only the walk is paid.
 */
function mayHoldLoneEscape(text: string): boolean {
  let i = text.indexOf("\\u");
  while (i >= 0) {
    const cp = hex4At(text, i + 2);
    if (cp !== null && cp >= 0xd800 && cp <= 0xdfff) {
      if (cp >= 0xdc00) return true;
      // A high half is clean only as the first half of an immediately following pair.
      if (text[i + 6] !== "\\" || text[i + 7] !== "u") return true;
      const lo = hex4At(text, i + 8);
      if (lo === null || lo < 0xdc00 || lo > 0xdfff) return true;
      i = text.indexOf("\\u", i + 12);
      continue;
    }
    i = text.indexOf("\\u", i + 1);
  }
  return false;
}

/** The 4 code units at `pos` read as hex, or `null` when any is not a hex digit (or absent). */
function hex4At(text: string, pos: number): number | null {
  let cp = 0;
  for (let j = 0; j < 4; j++) {
    const c = text.charCodeAt(pos + j);
    let d: number;
    if (c >= 48 && c <= 57) d = c - 48;
    else if (c >= 65 && c <= 70) d = c - 55;
    else if (c >= 97 && c <= 102) d = c - 87;
    else return null;
    cp = cp * 16 + d;
  }
  return cp;
}

/**
 * Replace lone surrogates in every string in a parsed JSON value (keys and values,
 * recursively), via the iterative `mapJsonStrings` (`src/redact.ts`) so a byte-capped
 * but deeply nested answer cannot overflow the stack. `Object.fromEntries` underneath
 * defines each key as an own property: a `__proto__` key stays data instead of
 * mutating the result's prototype and vanishing from the wire. Keys take the
 * lone-surrogate clean only; the `redactDeep` composed around the doctor path in the
 * server redacts keys as well.
 */
export function cleanLoneSurrogates(v: unknown): unknown {
  return mapJsonStrings(v, replaceLoneSurrogates, replaceLoneSurrogates);
}

/** `cleanLoneSurrogates` plus credential redaction, for a `sortie doctor` report: its check messages are remote text like every other displayed tail, so a credential-shaped value there is masked the same way (the `r.ok` report included: both take this path). */
export function cleanDoctorReport(v: unknown): unknown {
  return mapJsonStrings(v, (s) => redact(replaceLoneSurrogates(s)), replaceLoneSurrogates);
}

export function cleanLaunchResult(r: SortieResult): SortieResult {
  if (r.ok) return r;
  // Spawn failures name the configured binary path (`cannot run <path>: …`): collapse to the bare form like `fromSortie` (`src/server.ts`) and the `launchCopy` catch (`src/copies.ts`), so `/api/launch` and provisioning views never carry the local install path.
  const message = r.kind === "spawn" && r.message.startsWith("cannot run ") ? "cannot run sortie" : r.message;
  return { ...r, message: redact(message) };
}

/** A `sortie prune` answer without its `removed` list is an error, never a finished prune: a build replaced since the schema was read may only have previewed. */
export function prunedOrError(r: SortieResult): SortieResult {
  if (!r.ok) return r;
  const data = r.data as { removed?: unknown; dry_run?: unknown } | null;
  if (Array.isArray(data?.removed)) return r;
  const message = data?.dry_run === true
    ? "sortie only previewed the prune and removed nothing; restart sortie-manager if sortie was updated while it ran"
    : "sortie prune answered without the list of removed sessions, so what it removed is unknown";
  return { ok: false, kind: "protocol", message, exitCode: 0 };
}

function enumOf(doc: SchemaDoc, command: string, name: string): string[] {
  if (!Array.isArray(doc.commands)) throw new Error(`sortie schema: ${command} has no ${name} enum`);
  // Non-array `args` on the matched command reads as no arg list (like the `workloadTTL`
  // check below), never a TypeError from calling `.find` on a string/object.
  const found = doc.commands.find((c) => c?.name === command);
  const values = (Array.isArray(found?.args) ? found.args.find((a) => a?.name === name) : undefined)?.enum;
  // An empty enum, or a blank member launch validation reads as absent, is no enum for launch:
  // the form would offer no (or a silently defaulted) profile/backend. Whitespace-only counts
  // as blank here: launch validation keeps `" "` as a present profile/backend, so a schema
  // offering it would launch `--backend= ` / a `" "` positional instead of defaulting.
  // The same launchability rule covers the rest of `text()` (`src/launch.ts`):
  // a member carrying an invisible character or past its 4096-grapheme ceiling reads
  // as a name no launch can ever submit, so the form would offer an option that
  // always answers 400; and a space-padded member is a distinct identity from its
  // trimmed twin, so the padded spelling and the plain one would both launch
  // (`--backend= bench` beside `--backend=bench`) as if they were two backends.
  // A member that collides with an earlier one after the NFC fold launch identity
  // uses is the same profile/backend twice: the fold resolves every spelling to
  // the first, so the second option could never name a different machine kind.
  if (!Array.isArray(values) || values.length === 0) {
    throw new Error(`sortie schema: ${command} has no ${name} enum`);
  }
  const seen = new Set<string>();
  for (const v of values) {
    if (typeof v !== "string" || v.trim() === "" || v !== v.trim() || hasInvisible(v) || (v.length > 4096 && headGraphemes(v, 4096).length !== v.length) || seen.has(v.normalize("NFC"))) {
      throw new Error(`sortie schema: ${command} has no ${name} enum`);
    }
    seen.add(v.normalize("NFC"));
  }
  return values;
}

/**
 * Reads the launch command and the profile and backend lists from `sortie schema`, so a new sortie
 * profile shows up here unchanged. On `run` the profile is a positional with no enum, so profiles
 * come from `doctor --profile`.
 */
export function parseSchema(doc: unknown): Schema {
  // Narrow once at the boundary: a non-object document or a non-array `commands` is a malformed
  // schema, not a TypeError from dereferencing it.
  if (typeof doc !== "object" || doc === null) throw new Error("sortie schema: no version");
  const d = doc as SchemaDoc;
  if (typeof d.version !== "string" || d.version.trim() === "") throw new Error("sortie schema: no version");
  const commands = Array.isArray(d.commands) ? d.commands : [];
  const run = commands.find((c) => c?.name === "run");
  if (!run) throw new Error("sortie schema: no run command");
  const pruneArgs = commands.find((c) => c?.name === "prune")?.args;
  const pruneYes = Array.isArray(pruneArgs) && pruneArgs.some((a) => a?.name === "--yes");
  const runArgs = Array.isArray(run.args) ? run.args : [];
  const workloadTTL = runArgs.some((a) => a?.name === "--ttl");
  const sessionName = runArgs.some((a) => a?.name === "--name");
  const labels = runArgs.some((a) => a?.name === "--label");
  const rendezvous = runArgs.some((a) => a?.name === "--rendezvous") ? enumOf(d, "run", "--rendezvous") : undefined;
  return {
    version: d.version,
    launch: "run",
    ...(workloadTTL ? { workloadTTL } : {}),
    ...(sessionName ? { sessionName } : {}),
    ...(labels ? { labels } : {}),
    ...(rendezvous ? { rendezvous } : {}),
    ...(pruneYes ? { pruneYes } : {}),
    profiles: enumOf(d, "doctor", "--profile"),
    backends: enumOf(d, "run", "--backend"),
  };
}
