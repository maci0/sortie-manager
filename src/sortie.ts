import { hasInvisible } from "../invisible.ts";
import { childEnv } from "./childenv.ts";
import { ageOf, durationMsOf, monoClock, wallClock } from "./clock.ts";
import { GROUP_SPAWN, collectOutput, killGroup } from "./spawn.ts";
import type { CollectTimers } from "./timers.ts";
import { logLine } from "./log.ts";
import type { LogField } from "./logtypes.ts";
import { currentRegistry, ridField } from "./requestctx.ts";
import { mapJsonStrings, redact, redactedHead, redactedTail } from "./redact.ts";
import { headGraphemes, replaceLoneSurrogates } from "./text.ts";

/** Upper bound on one sortie call; `rm` and the launch wait on a cloud API, everything else returns in seconds. */
const CALL_TIMEOUT_MS = 10 * 60_000;
/** UTF-16 code units (redactedTail units), not bytes: astral text counts double here. */
const STDERR_TAIL_CHARS = 4096;
const PROTOCOL_PREVIEW_CHARS = 200;
const WARNING_PREFIX = "warning: ";
const WARNING_CHARS = 1000;
/** Kept stdout per call. `ls`/`schema` answers are a few KB; a larger answer is not a document this server can use. */
const STDOUT_KEEP_BYTES = 16 * 1024 * 1024;
/**
 * Nesting ceiling for one `sortie -o json` document. `JSON.parse` accepts a document
 * nested 1M deep, but `JSON.stringify` (every `Response.json` here) throws `RangeError`
 * past roughly 30k levels, so such an answer would fail every request that echoes it.
 * Real answers nest a handful of levels. A deeper document is refused as a protocol
 * error, like one that is not JSON.
 */
export const MAX_JSON_DEPTH = 1000;

/** Nesting depth of a parsed JSON value, iterative (explicit stack): the ceiling `sortieJSON` refuses past. Scalars are 0. */
export function jsonDepth(v: unknown): number {
  let deepest = 0;
  const stack: [unknown, number][] = [[v, 0]];
  while (stack.length > 0) {
    const [value, depth] = stack.pop() as [unknown, number];
    if (depth > deepest) deepest = depth;
    // Callers only need to know that the depth is past the ceiling, not by how much.
    if (depth >= MAX_JSON_DEPTH && value !== null && typeof value === "object") return MAX_JSON_DEPTH + 1;
    if (Array.isArray(value)) for (const item of value) stack.push([item, depth + 1]);
    else if (value !== null && typeof value === "object") for (const item of Object.values(value as Record<string, unknown>)) stack.push([item, depth + 1]);
  }
  return deepest;
}

/** `warnings`: the `warning: ` lines a command that succeeded put on stderr, redacted; absent when it put none. `ls` names there the session files it could not read, which its answer leaves out. */
type SortieOk = { ok: true; data: unknown; warnings?: string[] };
type SortieErr = { ok: false; kind: string; message: string; exitCode: number; stdout?: string };
export type SortieResult = SortieOk | SortieErr;

/** The part of `Config` that `sortieJSON` reads: the sortie path and the injected clocks. A structural type, so this module does not load `config.ts` and with it `bun:sqlite` and `nomad.ts`. */
export type SortieConfig = { sortie: string; now?: (() => number) | undefined; timers?: CollectTimers | undefined };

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
  // Remote text too: clean lone surrogates as in the structured answer above.
  const tail = replaceLoneSurrogates(redactedTail(stderr, STDERR_TAIL_CHARS)).trim();
  return { ok: false, kind: "error", message: tail || `sortie exited ${exitCode}`, exitCode };
}

/** Bounded metric kind for one `sortie -o json` call: the command is the first non-flag argv element, so the metric stays named instead of folding every flagged launch to `other`. */
function metricKind(args: string[]): string {
  const cmd = args.find((a) => !a.startsWith("-"));
  return cmd ?? "";
}

/**
 * One warning per failed `sortie -o json` call: the command, its exit code and how long it took.
 * The HTTP layer logs only the response, never why sortie failed. Success logs nothing, since `ls`
 * runs every poll. `usage` is the caller's fault and is already answered 400 to the page.
 */
function logSortieFailure(started: number, args: string[], r: SortieResult, now: () => number = () => performance.now(), ts: () => number = () => Date.now()): void {
  // `cancelled` is a shutdown abort: a warning for each would read as an outage. The counter still moves.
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

/** Runs `sortie -o json ARGS` and returns its JSON document or its reported error. `signal` kills it; with `abortWith` it gets that signal instead and can clean up. A spawn failure is a `spawn` error, never a throw: callers that fan out per copy or per machine report it per item. */
export async function sortieJSON(cfg: SortieConfig, args: string[], cwd?: string, opts?: { logFailure?: boolean; signal?: AbortSignal; abortWith?: "SIGTERM"; timeoutMs?: number; maxBytes?: number }): Promise<SortieResult> {
  const now = monoClock(cfg);
  const ts = wallClock(cfg);
  const started = now();
  // The serving server's registry (requestctx.ts), null outside a server (startup, tests). Every
  // finished call counts here, failed or not, so an outage of `ls` or `rm` shows in the counters.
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
  const abort = () => { if (proc.exitCode === null) killGroup(proc, opts?.abortWith); };
  opts?.signal?.addEventListener("abort", abort, { once: true });
  const timeoutMs = opts?.timeoutMs ?? CALL_TIMEOUT_MS;
  const { out: stdout, err: stderr, code: exitCode, timedOut } = await collectOutput(proc, { timeoutMs, maxBytes: opts?.maxBytes ?? STDOUT_KEEP_BYTES, ...(cfg.timers ? { timers: cfg.timers } : {}) })
    .finally(() => opts?.signal?.removeEventListener("abort", abort));
  const done = (r: SortieResult): SortieResult => observe(r, r.ok ? "ok" : r.kind);
  if (timedOut) {
    // Counted as `timeout`: as `error`, a run of timeouts would read as ordinary failures.
    // The message names the command only, never the joined argv: a launch argv carries
    // operator-supplied values (message, env, paths), and this text reaches the page and the log.
    return observe({ ok: false, kind: "error", message: `sortie ${args[0] ?? ""} timed out after ${timeoutMs} ms`, exitCode: -1 }, "timeout");
  }
  if (exitCode !== 0) {
    const err = parseSortieError(stderr, exitCode);
    return stdout ? done({ ...err, stdout }) : done(err);
  }
  try {
    // JSON text can carry a lone surrogate, which no UTF-8 encoder can emit: it would become
    // U+FFFD or invalid bytes on the wire. Every sortie answer passes here, so clean it here.
    // Cleaning rebuilds the parsed tree (~4x the parse cost on a 512-item `ls` document), so
    // `mayHoldLoneEscape` scans the raw text first.
    const data = JSON.parse(stdout) as unknown;
    if (jsonDepth(data) > MAX_JSON_DEPTH) {
      return done({ ok: false, kind: "protocol", message: `sortie printed a document nested past ${MAX_JSON_DEPTH} levels`, exitCode });
    }
    const warnings = stderr.split(/\r?\n/).filter((l) => l.startsWith(WARNING_PREFIX)).map((l) => redactedHead(l.slice(WARNING_PREFIX.length), WARNING_CHARS));
    return done({ ok: true, data: mayHoldLoneEscape(stdout) ? cleanLoneSurrogates(data) : data, ...(warnings.length ? { warnings } : {}) });
  } catch (e) {
    // Name the parse error beside the preview: a document cut mid-string and one with trailing
    // garbage look the same in the preview, and `logSortieFailure` logs only this message.
    return done({ ok: false, kind: "protocol", message: `sortie printed no JSON document (${e instanceof Error ? e.message : String(e)}): ${stdout ? redactedHead(stdout, PROTOCOL_PREVIEW_CHARS) : "(empty output)"}`, exitCode });
  }
}

/** Launch schema read from `sortie schema`. */
export type Schema = {
  version: string;
  workloadTTL?: boolean;
  sessionName?: boolean;
  labels?: boolean;
  rendezvous?: string[];
  noHold?: boolean;
  hold?: boolean;
  pause?: boolean;
  resume?: boolean;
  usage?: boolean;
  rename?: boolean;
  recover?: boolean;
  doctorAll?: boolean;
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
 * or a stray `\udc00`-`\udfff`). Lone halves enter parsed strings only through such escapes,
 * so a text without one needs no cleaning. An escaped backslash before `u` (`\\ud800` in the
 * text) is a false hit: it costs a tree rebuild that changes nothing.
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

/** Replace lone surrogates in every key and string value of a parsed JSON value. `mapJsonStrings` (`src/redact.ts`) is iterative, so a deeply nested answer cannot overflow the stack, and it keeps a `__proto__` key as data. */
export function cleanLoneSurrogates(v: unknown): unknown {
  return mapJsonStrings(v, replaceLoneSurrogates, replaceLoneSurrogates);
}

/** `cleanLoneSurrogates` plus credential redaction of the values, for a `sortie doctor` report: its check messages are remote text. Keys get the surrogate clean only; the `redactDeep` around this call in the server redacts them. */
export function cleanDoctorReport(v: unknown): unknown {
  return mapJsonStrings(v, (s) => redact(replaceLoneSurrogates(s)), replaceLoneSurrogates);
}

export function cleanLaunchResult(r: SortieResult): SortieResult {
  if (r.ok) return r;
  // A spawn failure names the configured binary path (`cannot run <path>: …`). `/api/launch` and the provisioning views must not carry it, so shorten it as `fromSortie` (`src/server.ts`) and `launchCopy` (`src/copies.ts`) do.
  const message = r.kind === "spawn" && r.message.startsWith("cannot run ") ? "cannot run sortie" : r.message;
  return { ...r, message: redact(message) };
}

/**
 * A `sortie prune` answer without its `removed` list is an error, never a finished prune: a build replaced since the schema was read may only have previewed.
 * One bad session makes `prune` exit 1 after it removed the others: that is an answer with the reason (`failed`) beside the list.
 */
export function prunedOrError(r: SortieResult): SortieResult {
  if (!r.ok) {
    try {
      const { removed } = JSON.parse(r.stdout ?? "") as { removed?: unknown };
      if (Array.isArray(removed) && removed.length) return { ok: true, data: cleanLoneSurrogates({ removed, failed: r.message }) };
    } catch { /* no list */ }
    return r;
  }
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
  // Every member must be a name a launch can use, or the form would offer a broken option:
  // - An empty member reads as absent in `text()` (`src/launch.ts`), so the launch would silently
  //   take the default. `" "` reads as present there and would launch `--backend= `.
  // - An invisible character, or more than the 4096 graphemes `text()` admits, always answers 400.
  // - A space-padded member would launch as a second backend (`--backend= bench` beside `--backend=bench`).
  // - Members equal after NFC are one name twice: a launch resolves every spelling to the first.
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
 * Reads the version, the profile and backend lists and which optional flags exist from `sortie schema`,
 * so a new sortie profile shows up here unchanged. On `run` the profile is a positional with no enum, so profiles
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
  const doctorArgs = commands.find((c) => c?.name === "doctor")?.args;
  const doctorAll = Array.isArray(doctorArgs) && doctorArgs.some((a) => a?.name === "--all");
  const runArgs = Array.isArray(run.args) ? run.args : [];
  const workloadTTL = runArgs.some((a) => a?.name === "--ttl");
  const sessionName = runArgs.some((a) => a?.name === "--name");
  const labels = runArgs.some((a) => a?.name === "--label");
  const noHold = runArgs.some((a) => a?.name === "--no-hold");
  const hold = runArgs.some((a) => a?.name === "--hold");
  const rendezvous = runArgs.some((a) => a?.name === "--rendezvous") ? enumOf(d, "run", "--rendezvous") : undefined;
  const hasCmd = (name: string) => commands.some((c) => c?.name === name);
  const pause = hasCmd("pause");
  const resume = hasCmd("resume");
  const usage = hasCmd("usage");
  const rename = hasCmd("rename");
  const recover = hasCmd("recover");
  return {
    version: d.version,
    ...(workloadTTL ? { workloadTTL } : {}),
    ...(sessionName ? { sessionName } : {}),
    ...(labels ? { labels } : {}),
    ...(rendezvous ? { rendezvous } : {}),
    ...(noHold ? { noHold } : {}),
    ...(hold ? { hold } : {}),
    ...(pause ? { pause } : {}),
    ...(resume ? { resume } : {}),
    ...(usage ? { usage } : {}),
    ...(rename ? { rename } : {}),
    ...(recover ? { recover } : {}),
    ...(doctorAll ? { doctorAll } : {}),
    ...(pruneYes ? { pruneYes } : {}),
    profiles: enumOf(d, "doctor", "--profile"),
    backends: enumOf(d, "run", "--backend"),
  };
}
