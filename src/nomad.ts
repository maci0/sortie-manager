import { codepoint } from "../codepoint.ts";
import { X509Certificate } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { createSecureContext } from "node:tls";
import { releaseReader } from "./spawn.ts";
import { REAL_TIMERS, type CollectTimers } from "./timers.ts";
import { mapJsonStrings, redact, withoutEscapes } from "./redact.ts";
import { SESSION_ID } from "./session.ts";
import { hasLoneSurrogate, truncateUtf8 } from "./text.ts";
import { errFields, logLine } from "./log.ts";
import { ridField } from "./requestctx.ts";

type Job = { ID: string; Namespace?: string | null; Region?: string | null; Stop?: boolean | null };
export type Nomad = { port: number; managed?: boolean; token?: string; tls?: BunFetchRequestInitTLS; jobs: Job[] };

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
/** Byte cap shared by the catalog file and every credential file it names: past it the file is not a catalog/key this server can use. */
const MAX_NOMAD_FILE_BYTES = 1_048_576;
/** Byte cap for `job/<id>/allocations`, matching `sortie` 0.29 (`64 MiB`, ~3 KiB per allocation so jobs with thousands of allocations stay readable). */
const MAX_NOMAD_ALLOCS_BYTES = 64 * MAX_NOMAD_FILE_BYTES;

function localCredential(path: string, limit = MAX_NOMAD_FILE_BYTES, secret = false): Buffer {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > limit || (secret && (st.mode & 0o077))) throw Error();
    const data = Buffer.alloc(st.size + 1);
    let size = 0;
    while (size < data.length) {
      const read = readSync(fd, data, size, data.length - size, null);
      if (read === 0) return data.subarray(0, size);
      size += read;
    }
    throw Error();
  } finally {
    closeSync(fd);
  }
}

export function readNomad(path: string): Nomad {
  if (!isAbsolute(path)) throw Error();
  // Open once with O_NOFOLLOW and judge/read the fd, like `localCredential`:
  // the previous `statSync`-then-`readFileSync` pair followed a symlink (so a
  // catalog path restored as a link to a loose target read through the link's
  // mode verdict is moot — the target's mode is what counts, and a link swaps
  // it without touching the named path) and raced a same-instant rewrite
  // between the size/mode check and the read. One fd means the file whose
  // mode/size is judged is the file whose bytes are parsed, and a symlink
  // catalog refuses as ELOOP under the operator's own path, like every
  // credential file it names (`docs/recovery.md` backup unit).
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let file: ReturnType<typeof fstatSync>;
  let bytes: Buffer | undefined;
  try {
    file = fstatSync(fd);
    if (!file.isFile() || file.size > MAX_NOMAD_FILE_BYTES) throw Error();
    const data = Buffer.alloc(file.size + 1);
    let size = 0;
    while (size < data.length) {
      const read = readSync(fd, data, size, data.length - size, null);
      if (read === 0) { bytes = data.subarray(0, size); break; }
      size += read;
      if (size >= data.length) throw Error();
    }
  } finally {
    closeSync(fd);
  }
  if (bytes === undefined) throw Error();
  // Explicit encoding, fatal and BOM-tolerant: `readFileSync(path, "utf8")` silently replaced
  // invalid bytes with U+FFFD and kept a BOM, so both a corrupt catalog and a valid BOM-led
  // one failed as an opaque JSON error. The decoder strips one leading BOM (the WHATWG
  // default) and throws on invalid UTF-8; either way `readNomad` still throws.
  const cfg: Omit<Nomad, "tls"> & { tlsDir?: unknown; tokenFile?: unknown } =
    JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  // Unknown top-level keys fail like a misspelled SORTIE_MANAGER_* aborts startup: a
  // `tlsdir` typo read as absent and silently downgraded a managed catalog the
  // operator believes is HTTPS+pinning to plaintext HTTP on the same port, and a
  // `managd` typo dropped managed mode while keeping the inline token. A catalog
  // is hand-edited JSON (`docs/nomad.md` jq recipes), so the name is the config:
  // anything outside the documented six keys is a typo, not an extension point.
  const CATALOG_KEYS = new Set(["port", "managed", "token", "jobs", "tlsDir", "tokenFile"]);
  if (cfg === null || typeof cfg !== "object" || Array.isArray(cfg) ||
      Object.keys(cfg).some((k) => !CATALOG_KEYS.has(k))) throw Error();
  // A lone surrogate anywhere in the catalog (`"\ud800"` in a job name/key, at any depth)
  // parses fine but no UTF-8 encoder accepts it as-is: the run body reaching Nomad carries
  // U+FFFD where the operator wrote a character, silently rewriting the job. Refuse the
  // catalog at startup like the inline `token` check below, in keys and values alike;
  // `mapJsonStrings` walks iteratively, so a deeply nested catalog cannot overflow the
  // stack judging it (the rebuild it returns is discarded, the 1 MiB cap bounds it).
  let loneSurrogate = false;
  mapJsonStrings(cfg, (s) => { if (hasLoneSurrogate(s)) loneSurrogate = true; return s; });
  if (loneSurrogate) throw Error();
  // An inline `token` is the one secret that lives in the catalog file itself
  // (managed mode forces the 0600 `tokenFile` instead, below): readable by anyone
  // on the host, the catalog hands the ACL token to every local user while the
  // operator sees a working panel. Fail like `localCredential(..., secret)` and
  // the history DB do — group/other bits on a file carrying a token is a
  // misconfiguration to fix at startup, not at the first leak. Mode only, like
  // the size check above: the stat precedes the read, so a same-instant rewrite
  // is the operator's own edit, not an attacker swapping under a 0600 file.
  if (cfg.token !== undefined && (file.mode & 0o077) !== 0) throw Error();
  // Empty strings fail like absent ones here: `token: ""` would otherwise be stored and
  // sent as an `X-Nomad-Token: ` header (an unauthenticated request wearing a token's
  // shape), and `Namespace`/`Region: ""` slipped past `j.Namespace && !== "default"`
  // while Nomad rejects a submission naming an empty namespace/region downstream.
  // Loaded only via loadConfig's cause naming, so no catalog content rides the error.
  if (!Number.isInteger(cfg.port) || cfg.port < 1 || cfg.port > 65535 ||
      (cfg.managed !== undefined && typeof cfg.managed !== "boolean") ||
      (cfg.managed && (cfg.port !== 4646 || cfg.token !== undefined)) ||
      // A header value, so it must be one a header can carry: no controls (a newline would
      // throw TypeError at the first fetch, past startup) and no lone surrogate (JSON
      // `"\ud800"` reaches here as an unpaired half no UTF-8 encoder accepts as-is).
      // eslint-disable-next-line no-control-regex -- match control bytes explicitly at the input boundary
      (cfg.token !== undefined && (typeof cfg.token !== "string" || cfg.token === "" || /[\u0000-\u001f\u007f]/.test(cfg.token) || hasLoneSurrogate(cfg.token))) ||
      !Array.isArray(cfg.jobs) || !cfg.jobs.length || cfg.jobs.some(j =>
        typeof j !== "object" || j === null || Array.isArray(j) ||
        // Keys are case-folded for the dangerous ones: Nomad's JSON decoder is
        // case-insensitive, so `stop: true`, `STOP: true`, `namespace: prod`
        // and `region: eu` all reach Nomad as the guarded key while passing
        // the exact-spelling checks below — a stopped or non-default job the
        // operator believes refused. Any case variant is a typo, not a pass.
        // `token` likewise: a job-level `Token`/`token` would ride to Nomad
        // as job ACL material the catalog never declared, and a second `id` would replace
        // the validated `ID`, so Nomad registers a job the catalog does not list.
        Object.keys(j).some((k) => {
          // Full case fold (upper+lower rounds + NFC, as `web/app.ts`/`src/log-search.ts`),
          // not bare `toLowerCase()`: Go's decoder folds by `EqualFold`, where the long s
          // (U+017F) matches `s`, so `ſtop`/`nameſpace` reach Nomad as `Stop`/`Namespace`
          // while `toLowerCase()` kept them distinct and the guarded key slipped through.
          // Twice so capital ẞ folds to ss too; final sigma folds to σ. The fold also
          // covers the ordinary ASCII/Unicode case variants this check exists to refuse.
          const folded = k.toWellFormed().normalize("NFC").toUpperCase().toLowerCase().toUpperCase().toLowerCase().replaceAll("ς", "σ");
          return folded === "token" || (folded === "id" && k !== "ID") || (folded === "stop" && k !== "Stop") ||
            ((folded === "namespace" && k !== "Namespace") || (folded === "region" && k !== "Region"));
        }) ||
        typeof j.ID !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(j.ID) ||
        // `nomad job run -output` (docs/nomad.md) prints every unset field as null, which Nomad reads as absent.
        (j.Namespace ?? "default") !== "default" || (j.Region ?? "global") !== "global" || j.Stop) ||
      new Set(cfg.jobs.map(j => j.ID)).size !== cfg.jobs.length) throw Error();
  const { tlsDir, tokenFile } = cfg;
  const result: Nomad = { port: cfg.port, jobs: cfg.jobs, ...(cfg.managed !== undefined ? { managed: cfg.managed } : {}),
    ...(cfg.token !== undefined ? { token: cfg.token } : {}) };
  if (tlsDir === undefined && tokenFile === undefined) return result;
  if (!cfg.managed || typeof tlsDir !== "string" || !isAbsolute(tlsDir) ||
      (tokenFile !== undefined && (typeof tokenFile !== "string" || !isAbsolute(tokenFile)))) throw Error();

  const ca = localCredential(join(tlsDir, "ca.pem"));
  new X509Certificate(ca);
  const cert = localCredential(join(tlsDir, "cli.pem"));
  const key = localCredential(join(tlsDir, "cli-key.pem"), MAX_NOMAD_FILE_BYTES, true);
  const server = new X509Certificate(localCredential(join(tlsDir, "server.pem")));
  if (!server.checkIP("127.0.0.1") || !server.checkHost("server.global.nomad", { subject: "never", wildcards: false })) throw Error();
  createSecureContext({ ca, cert, key });
  result.tls = { ca, cert, key, rejectUnauthorized: true,
    checkServerIdentity: (_host, peer) => server.raw.equals(peer.raw) ? undefined : Error("unexpected managed Nomad server certificate") };
  if (tokenFile !== undefined) {
    // Fatal UTF-8 like the catalog read above: a torn or latin-1 token file must
    // fail the uuid check as unreadable bytes, not decode through U+FFFD
    // replacements whose answer depends on where the damage fell. A leading BOM
    // is stripped by the decoder (the WHATWG default), as `trim` did before.
    const token = new TextDecoder("utf-8", { fatal: true }).decode(localCredential(tokenFile, 128, true)).trim();
    if (!uuid.test(token)) throw Error();
    result.token = token;
  }
  return result;
}

type Allocation = {
  ID: string;
  ClientStatus: string;
  ClientDescription?: unknown;
  NodeID?: string;
  CreateIndex: number;
  TaskStates?: Record<string, { Events?: { DisplayMessage?: unknown; Time?: number }[] }>;
};
type Evaluation = {
  CreateIndex: number;
  Status: string;
  StatusDescription?: unknown;
  FailedTGAllocs?: Record<string, {
    NodesExhausted?: number;
    ConstraintFiltered?: Record<string, number>;
    DimensionExhausted?: Record<string, number>;
  }>;
};
type Stats = { ResourceUsage?: { CpuStats?: { Percent?: number }; MemoryStats?: { RSS?: number } } };
type PlacementCount = { reason: string; count: number | null };
type Status = {
  total: number;
  allocations: {
    id: string; node: string | null; session: string | null; tasks: string[];
    state: string; reason: string; cpu: number | null; rss: number | null;
  }[];
  scheduling: {
    reason: string;
    failures: { group: string; exhausted: number | null; constraints: PlacementCount[]; resources: PlacementCount[] }[];
  } | null;
};
type Log = { allocation: string; task: string; stream: "stdout" | "stderr" };
const taskName = /^[a-zA-Z0-9_.-]{1,128}$/;
const finite = (x: unknown) => typeof x === "number" && Number.isFinite(x) ? x : null;
/** Descending order key for a remote index/time: a non-finite or absent value (`1e999` parses to Infinity) sorts as oldest instead of making the comparator NaN, which sort reads as equal and leaves stale rows first. */
const indexOfDesc = (x: unknown): number => typeof x === "number" && Number.isFinite(x) ? x : Number.NEGATIVE_INFINITY;
const byIndexDesc = (a: unknown, b: unknown): number => {
  const ka = indexOfDesc(a);
  const kb = indexOfDesc(b);
  return kb > ka ? 1 : kb < ka ? -1 : 0;
};
// Equal-index id order: the 32-allocation cap must cut the same rows on every
// replay, so ties break on the codepoint-sorted id, never on the API's row order.
const byAllocDesc = (a: { CreateIndex: number; ID: string }, b: { CreateIndex: number; ID: string }): number =>
  byIndexDesc(a.CreateIndex, b.CreateIndex) || codepoint(a.ID, b.ID);
/** The end of a log that is shown, and what is read of it. */
const logLimit = 16_384;
const LOG_READ = 2 * logLimit;
/** Not shown of a longer log: here a private key, or a value cut off from its name, can look like plain text. */
const LOG_EDGE = logLimit / 2;

/** `s` from its next whole line on, or in a text of one line from its next word: a cut may have split what stood there. */
function nextLine(s: string): string {
  const at = s.indexOf("\n");
  if (at >= 0 && at < s.length - 1) return s.slice(at + 1);
  const word = s.search(/[\s"']/);
  return word < 0 ? "" : s.slice(word + 1);
}

export function nomadLog(query: URLSearchParams): Log | null {
  const allocation = query.get("allocation") ?? "";
  const task = query.get("task") ?? "";
  const stream = query.get("stream");
  return uuid.test(allocation) && taskName.test(task) && (stream === "stdout" || stream === "stderr")
    ? { allocation, task, stream } : null;
}

/** `ts` stamps failure log lines with the server's injected wall clock (ALS-bound per-request clock still wins inside a request via logLine); default is the real clock. `timers` drives the per-read 8 s deadline: a simulated queue fires it off simulated time, so one seed replays a stalled-endpoint run (a bare `AbortSignal.timeout` would run on the real clock no replay can advance). */
export async function nomad(cfg: Nomad, job: Job, action: "run" | "stop" | "status" | Log, sessions: ReadonlySet<string> = new Set<string>(), ts: () => number = () => Date.now(), timers: CollectTimers = REAL_TIMERS): Promise<Status | { evaluation: string | null } | { text: string; truncated: boolean } | null> {
  // Per-read deadline, not one signal shared by every fetch in this call: status
  // runs its primary read and then three optionals sequentially (and a log read
  // resolves an allocation first), so a single 8 s signal aborted later reads
  // at 8 s from the first call even when each read is fast — slow-but-healthy
  // tails read as a dead endpoint. Each `read` mints its own timeout signal.
  const origin = `${cfg.tls ? "https" : "http"}://127.0.0.1:${cfg.port}`;
  function clean(value: string): string {
    // eslint-disable-next-line no-control-regex -- match control bytes explicitly at the input boundary
    const text = withoutEscapes(value).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
    return redact(cfg.token ? text.replaceAll(cfg.token, "[redacted]") : text);
  }
  const description = (value: unknown) => typeof value === "string" ? truncateUtf8(clean(value), 512) : "";
  // Optional status enrichment (evaluations, node session, per-allocation stats) degrades
  // to null/undefined instead of failing the whole status answer — but a failure must not
  // vanish: a dead Nomad endpoint otherwise reads as "no scheduling data" with no trace.
  function optional<T>(what: string, run: () => Promise<T>): Promise<T | undefined> {
    return run().catch((e: unknown) => {
      logLine("warn", "nomad optional read failed", { ...ridField(), job: job.ID, what, ...errFields(e) }, undefined, ts);
      return undefined;
    });
  }
  async function read(path: string, limit: number, method = "GET", body?: string) {
    // Fresh controller + injected-timer deadline per read (see the `nomad` doc):
    // the timer is cleared in `finally` below once this read settles, so a fast
    // read leaves no stray abort armed on a simulated queue. The deadline stays
    // armed through the body read, not only until headers: a stalled body (peer
    // sends headers, then nothing) otherwise pins the reader's socket forever,
    // one per status poll, with no exit path. It is an idle deadline, re-armed
    // on every chunk, so a slow-but-progressing large reply is not cut at 8 s
    // total; only 8 s without a byte aborts.
    const ctl = new AbortController();
    let deadline = timers.setTimeout(() => ctl.abort(), 8000);
    const rearm = () => {
      timers.clearTimeout(deadline);
      deadline = timers.setTimeout(() => ctl.abort(), 8000);
    };
    let res: Response;
    try {
      res = await fetch(`${origin}/v1/${path}`, {
        ...(cfg.tls ? { tls: cfg.tls } : {}), method, signal: ctl.signal, redirect: "error", proxy: "", headers: {
          "Content-Type": "application/json", ...(cfg.token ? { "X-Nomad-Token": cfg.token } : {}),
        }, ...(body ? { body } : {}),
      });
      if (!res.ok || !res.body) {
        await res.body?.cancel();
        throw Error(`Nomad ${method} ${path} failed: HTTP ${res.status}`);
      }
      const decoder = new TextDecoder("utf-8"); // Nomad API text is UTF-8 by contract; explicit like `spawn.ts`
      let data = "", size = 0;
      // Reader (not for-await) so the oversized-reply bail can cancel the unread
      // tail: abandoning an async iterator alone leaves the stream locked and
      // its connection pinned until the fetch timeout, one socket per reply.
      const reader = res.body.getReader();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          rearm();
          if (value.length > limit - size) {
            data += decoder.decode(value.subarray(0, limit - size), { stream: true });
            await reader.cancel();
            return { data, size: limit, truncated: true };
          }
          size += value.length;
          data += decoder.decode(value, { stream: true });
        }
      } catch (e) {
        // A read error or the 8 s idle abort must not leave the body stream
        // locked with its socket pinned until GC: cancel the unread tail, then
        // rethrow the original cause (a cancel failure is secondary).
        await reader.cancel().catch((cancelErr: unknown) => {
          logLine("warn", "nomad read cancel failed", { ...ridField(), job: job.ID, what: `${method} ${path}`, ...errFields(cancelErr), cause: errFields(e).error }, undefined, ts);
        });
        throw e;
      } finally {
        releaseReader(reader);
      }
      return { data: data + decoder.decode(), size, truncated: false };
    } finally {
      timers.clearTimeout(deadline);
    }
  }
  async function call<T>(path: string, method = "GET", body?: string, limit = 2 * MAX_NOMAD_FILE_BYTES): Promise<T> {
    const { data, truncated } = await read(path, limit, method, body);
    if (truncated) throw Error(`Nomad ${method} ${path} reply exceeds ${limit} bytes`);
    return JSON.parse(data);
  }
  const path = `job/${job.ID}`;
  if (action === "run" || action === "stop") {
    const result = action === "run"
      ? await call<{ EvalID: string }>("jobs", "POST", JSON.stringify({ Job: job }))
      : await call<{ EvalID: string }>(path, "DELETE");
    return { evaluation: typeof result.EvalID === "string" && uuid.test(result.EvalID) ? result.EvalID : null };
  }
  const list = await call<Allocation[] | null>(`${path}/allocations`, "GET", undefined, MAX_NOMAD_ALLOCS_BYTES);
  if (action !== "status") {
    const allocation = list?.find(a => a.ID === action.allocation);
    if (!allocation?.TaskStates || !Object.hasOwn(allocation.TaskStates, action.task)) return null;
    const query = new URLSearchParams({ task: action.task, type: action.stream, origin: "end", offset: String(LOG_READ), plain: "true", follow: "false" });
    // It can grow while it is read. Cut there, its last line goes, or of one line the last word: a credential may have been split.
    const { data: all, size, truncated } = await read(`client/fs/logs/${action.allocation}?${query}`, 2 * LOG_READ);
    const data = truncated ? all.slice(0, all.lastIndexOf("\n") + 1 || all.search(/[\s"'][^\s"']*$/) + 1) : all;
    let text = clean(data);
    const longer = size >= LOG_READ;
    if (longer) text = nextLine(text.slice(clean(data.slice(0, LOG_EDGE)).length));
    const bytes = Buffer.from(text);
    if (bytes.length > logLimit) text = nextLine(bytes.subarray(-logLimit).toString());
    return { text, truncated: longer || bytes.length > logLimit };
  }
  const evaluations = optional("evaluations", () => call<Evaluation[] | null>(`${path}/evaluations`));
  const rows = (list ?? []).filter(a => typeof a.ID === "string" && uuid.test(a.ID))
    .sort(byAllocDesc).slice(0, 32);
  const nodes = new Map<string, Promise<string | null>>();
  function sessionFor(node: string) {
    let result = nodes.get(node);
    if (!result) {
      result = optional(`node ${node}`, () => call<{ Meta?: Record<string, unknown> }>(`node/${node}`)).then(n => {
        const id = n?.Meta?.sortie_session_id;
        return typeof id === "string" && SESSION_ID.test(id) && sessions.has(id) ? id : null;
      });
      nodes.set(node, result);
    }
    return result;
  }
  // All at once: a worker that stopped answering then costs one read deadline, not one per batch.
  const allocations = await Promise.all(rows.map(async a => {
    const node = typeof a.NodeID === "string" && uuid.test(a.NodeID) ? a.NodeID : null;
    const [stats, session] = await Promise.all([
      a.ClientStatus === "running" ? optional(`allocation ${a.ID} stats`, () => call<Stats>(`client/allocation/${a.ID}/stats`)) : null,
      node && sessions.size ? sessionFor(node) : null,
    ]);
    const usage = stats?.ResourceUsage;
    // Name order, not JSON key order: Nomad may spell TaskStates in any order, so a replay
    // of the same status must list tasks byte-for-byte regardless of key order (like
    // `byAgent` in gauntlet.ts and the sorted Registry/metrics pages).
    const tasks = Object.keys(a.TaskStates ?? {}).filter(task => taskName.test(task)).sort(codepoint);
    const event = tasks.flatMap(task => a.TaskStates?.[task]?.Events ?? [])
      .filter(e => typeof e.DisplayMessage === "string" && e.DisplayMessage)
      .sort((a, b) => byIndexDesc(a.Time, b.Time) || codepoint(String(a.DisplayMessage ?? ""), String(b.DisplayMessage ?? "")))[0];
    return {
      id: a.ID, node, session, tasks,
      state: ["running", "pending", "complete", "failed", "lost", "unknown"].includes(a.ClientStatus) ? a.ClientStatus : "unknown",
      reason: a.ClientStatus === "running" ? "" : description(event?.DisplayMessage) || description(a.ClientDescription),
      cpu: finite(usage?.CpuStats?.Percent), rss: finite(usage?.MemoryStats?.RSS),
    };
  }));
  const history = await evaluations;
  const sorted = history?.sort((a, b) => byIndexDesc(a.CreateIndex, b.CreateIndex)) ?? [];
  const latest = sorted[0];
  const placement = latest?.FailedTGAllocs ?? (latest?.Status === "blocked"
    ? sorted.find(e => e.Status !== "blocked")?.FailedTGAllocs : undefined);
  // Name order before the caps, not JSON key order: which groups/reasons survive the
  // 32/8 cuts (and their wire order) must not depend on Nomad key spelling. Sorting the
  // raw keys keeps the cut deterministic; descriptions are derived after.
  const byKey = <T>(entries: [string, T][]): [string, T][] => entries.sort(([a], [b]) => codepoint(a, b));
  const failures = placement && byKey(Object.entries(placement)).slice(0, 32).map(([group, metrics]) => ({
    group: description(group),
    exhausted: finite(metrics.NodesExhausted),
    constraints: byKey(Object.entries(metrics.ConstraintFiltered ?? {})).slice(0, 8)
      .map(([reason, count]) => ({ reason: description(reason), count: finite(count) })),
    resources: byKey(Object.entries(metrics.DimensionExhausted ?? {})).slice(0, 8)
      .map(([reason, count]) => ({ reason: description(reason), count: finite(count) })),
  }));
  return {
    allocations, total: list?.length ?? 0,
    scheduling: history === undefined ? null : { reason: description(latest?.StatusDescription), failures: failures ?? [] },
  };
}
