import { monoClock, wallClock, type Config } from "./config.ts";
import { GROUP_SPAWN, collectOutput } from "./spawn.ts";
import { currentRegistry, currentRequestId, logLine, type LogField } from "./log.ts";
import { headChars, replaceLoneSurrogates, tailChars } from "./text.ts";

/** Upper bound on one sortie call; `rm` and the launch wait on a cloud API, everything else returns in seconds. */
const CALL_TIMEOUT_MS = 10 * 60_000;
/** UTF-16 code units (tailChars units), not bytes: astral text counts double here. */
const STDERR_TAIL_CHARS = 4096;
const PROTOCOL_PREVIEW_CHARS = 200;
/** Kept stdout per call. `ls`/`schema` answers are a few KB; a larger answer is not a document this server can use. */
const STDOUT_KEEP_BYTES = 16 * 1024 * 1024;

export type SortieOk = { ok: true; data: unknown };
export type SortieErr = { ok: false; kind: string; message: string; exitCode: number; stdout?: string };
export type SortieResult = SortieOk | SortieErr;

/** Parses the error line `-o json` writes on stderr: {"error":{"kind","message"}}. */
export function parseSortieError(stderr: string, exitCode: number): SortieErr {
  const lines = stderr.trim().split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]?.trim() ?? "";
    if (!line.startsWith("{")) continue;
    try {
      const e = (JSON.parse(line) as { error?: { kind?: unknown; message?: unknown } }).error;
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
  const tail = replaceLoneSurrogates(tailChars(stderr, STDERR_TAIL_CHARS)).trim();
  return { ok: false, kind: "error", message: tail || `sortie exited ${exitCode}`, exitCode };
}

/** Runs `sortie -o json ARGS` and returns its JSON document or its reported error. A spawn failure is a `spawn` error, never a throw: callers that fan out per copy or per machine report it per item. */
/**
 * Failure log for one sortie -o json call: which command, its exit code and how long it took,
 * so a spike in 5xx has a line that names the dependency. Success logs nothing: ls runs every
 * poll and a success line per poll would drown real failures. usage is the caller's fault and
 * is already answered 400 to the page, so it stays unlogged; everything else is warned once here,
 * since the HTTP layer only logs the response, never why sortie failed.
 */

export function logSortieFailure(started: number, args: string[], r: SortieResult, now: () => number = () => performance.now(), ts: () => number = () => Date.now(), rid?: string): void {
  if (r.ok || r.kind === "usage") return;
  // Explicit rid wins, else the bound request id (log.ts): the failure line then pivots
  // on the response's `x-request-id` like the access line. Null outside a request (startup schema).
  const bound = rid ?? currentRequestId();
  const fields: Record<string, LogField> = {
    ...(bound !== null ? { rid: bound } : {}),
    cmd: args[0] ?? null,
    kind: r.kind,
    exitCode: r.exitCode,
    durationMs: Math.round(now() - started),
    error: tailChars(r.message, 1000) || null,
  };
  logLine("warn", "sortie command failed", fields, undefined, ts);
}

export async function sortieJSON(cfg: Config, args: string[], cwd?: string, opts?: { logFailure?: boolean; rid?: string; metrics?: { sortieEnd(kind: string, outcome: string, seconds: number): void } }): Promise<SortieResult> {
  const now = monoClock(cfg);
  const ts = wallClock(cfg);
  const started = now();
  // The serving server's registry, bound by `runInRequest` (log.ts): every finished call counts
  // here, on success and failure alike, so a `ls`/`rm` outage shows in the counters even when
  // the HTTP layer only logs the 502 it answered. Null outside a server (startup, tests).
  const reg = currentRegistry();
  let proc: ReturnType<typeof Bun.spawn<"ignore", "pipe", "pipe">>;
  // ALS registry counts only when no explicit metrics sink was passed (server passes both
  // `reg` explicitly and via ALS; counting both would double-count one call).
  const observe = (r: SortieResult): SortieResult => {
    if (!opts?.metrics) reg?.sortieEnd(args[0] ?? "", r.ok ? "ok" : r.kind, (now() - started) / 1000);
    return r;
  };
  try {
    proc = Bun.spawn([cfg.sortie, "-o", "json", ...args], {
      ...(cwd !== undefined ? { cwd } : {}),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      ...GROUP_SPAWN,
    });
  } catch (e) {
    const r: SortieResult = { ok: false, kind: "spawn", message: `cannot run ${cfg.sortie}: ${e instanceof Error ? e.message : String(e)}`, exitCode: -1 };
    opts?.metrics?.sortieEnd(args[0] ?? "other", "spawn", (now() - started) / 1000);
    if (opts?.logFailure) logSortieFailure(started, args, r, now, ts, opts.rid);
    return observe(r);
  }
  const { out: stdout, err: stderr, code: exitCode, timedOut } = await collectOutput(proc, { timeoutMs: CALL_TIMEOUT_MS, maxBytes: STDOUT_KEEP_BYTES });
  const done = (r: SortieResult): SortieResult => {
    opts?.metrics?.sortieEnd(args[0] ?? "other", r.ok ? "ok" : timedOut ? "timeout" : r.kind, (now() - started) / 1000);
    if (opts?.logFailure) logSortieFailure(started, args, r, now, ts, opts.rid);
    return observe(r);
  };
  if (timedOut) {
    // A deadline kill, named for the counter: kind "error" would fold to the generic outcome
    // and a timeout storm would read as ordinary failures.
    const r: SortieResult = { ok: false, kind: "error", message: `sortie ${args.join(" ")} timed out after ${CALL_TIMEOUT_MS} ms`, exitCode: -1 };
    opts?.metrics?.sortieEnd(args[0] ?? "other", "timeout", (now() - started) / 1000);
    if (opts?.logFailure) logSortieFailure(started, args, r, now, ts, opts.rid);
    if (!opts?.metrics) reg?.sortieEnd(args[0] ?? "", "timeout", (now() - started) / 1000);
    return r;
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
    return done({ ok: true, data: mayHoldLoneEscape(stdout) ? cleanLoneSurrogates(data) : data });
  } catch {
    return done({ ok: false, kind: "protocol", message: `sortie printed no JSON document: ${headChars(stdout, PROTOCOL_PREVIEW_CHARS) || "(empty output)"}`, exitCode });
  }
}

/** `launch` is the installed sortie's launch command: `run PROFILE` (0.17 on) or `up --profile` (0.15, 0.16). */
export type Schema = { version: string; launch: "run" | "up"; profiles: string[]; backends: string[] };

type SchemaArg = { name?: unknown; enum?: unknown };
type SchemaCommand = { name?: unknown; args?: SchemaArg[] };
type SchemaDoc = { version?: unknown; commands?: SchemaCommand[] };

/**
 * Whether raw JSON text may hold a lone-surrogate escape (`\ud800` without its low partner,
 * or a stray `\udc00`-`\udfff`). Lone halves can only enter parsed strings through such
 * escapes, so a text with none provably parses clean and skips the tree rebuild. The scan
 * may false-positive (an escaped backslash before `u`, e.g. `\\ud800` in the text): the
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

/** Replace lone surrogates in every string in a parsed JSON value (keys and values, recursively). */
function cleanLoneSurrogates(v: unknown): unknown {
  if (typeof v === "string") return replaceLoneSurrogates(v);
  if (Array.isArray(v)) return v.map(cleanLoneSurrogates);
  if (typeof v === "object" && v !== null) {
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v)) {
      out[replaceLoneSurrogates(k)] = cleanLoneSurrogates(val);
    }
    return out;
  }
  return v;
}

function enumOf(doc: SchemaDoc, command: string, name: string): string[] {
  if (!Array.isArray(doc.commands)) throw new Error(`sortie schema: ${command} has no ${name} enum`);
  const values = doc.commands.find((c) => c?.name === command)?.args?.find((a) => a?.name === name)?.enum;
  if (!Array.isArray(values) || !values.every((v) => typeof v === "string")) {
    throw new Error(`sortie schema: ${command} has no ${name} enum`);
  }
  return values;
}

/**
 * Reads the launch command and the profile and backend lists from `sortie schema`, so a new sortie
 * profile shows up here unchanged. `run` takes its profile as a positional with no enum; `doctor
 * --profile` lists the same profiles.
 */
export function parseSchema(doc: unknown): Schema {
  // Narrow once at the boundary: a non-object document or a non-array `commands` is a malformed
  // schema, not a TypeError from dereferencing it.
  if (typeof doc !== "object" || doc === null) throw new Error("sortie schema: no version");
  const d = doc as SchemaDoc;
  if (typeof d.version !== "string") throw new Error("sortie schema: no version");
  const has = (name: string) => Array.isArray(d.commands) && d.commands.some((c) => c !== null && typeof c === "object" && c.name === name);
  if (has("run")) return { version: d.version, launch: "run", profiles: enumOf(d, "doctor", "--profile"), backends: enumOf(d, "run", "--backend") };
  if (has("up")) return { version: d.version, launch: "up", profiles: enumOf(d, "up", "--profile"), backends: enumOf(d, "up", "--backend") };
  throw new Error("sortie schema: no run or up command");
}
