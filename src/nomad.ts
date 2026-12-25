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
/** Byte cap for the catalog file and for every credential file it names. */
const MAX_NOMAD_FILE_BYTES = 1_048_576;
/** Byte cap for `job/<id>/allocations`, matching `sortie` 0.29 (`64 MiB`, ~3 KiB per allocation so jobs with thousands of allocations stay readable). */
const MAX_NOMAD_ALLOCS_BYTES = 64 * MAX_NOMAD_FILE_BYTES;

function readRegularFile(path: string, limit = MAX_NOMAD_FILE_BYTES, secret = false): { bytes: Buffer; mode: number } {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > limit || (secret && (st.mode & 0o077))) throw Error();
    const data = Buffer.alloc(st.size + 1);
    let size = 0;
    while (size < data.length) {
      const read = readSync(fd, data, size, data.length - size, null);
      if (read === 0) return { bytes: data.subarray(0, size), mode: st.mode };
      size += read;
    }
    throw Error();
  } finally {
    closeSync(fd);
  }
}

const localCredential = (path: string, limit = MAX_NOMAD_FILE_BYTES, secret = false): Buffer =>
  readRegularFile(path, limit, secret).bytes;

export function readNomad(path: string): Nomad {
  if (!isAbsolute(path)) throw Error();
  // Check and read one fd, like `localCredential`: the file whose mode and size are checked is
  // then the file whose bytes are parsed. A catalog that is a symlink is refused (ELOOP), like
  // every credential file it names (`docs/recovery.md`).
  const { bytes, mode } = readRegularFile(path);
  // The decoder strips a leading BOM, which JSON.parse refuses, and throws on invalid UTF-8.
  const cfg: Omit<Nomad, "tls"> & { tlsDir?: unknown; tokenFile?: unknown } =
    JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  // The catalog is edited by hand, so an unknown top-level key is a typo and is refused. Read as
  // absent, `tlsdir` would silently take a managed catalog from pinned HTTPS to plaintext HTTP on
  // the same port, and `managd` would drop managed mode and keep the inline token.
  const CATALOG_KEYS = new Set(["port", "managed", "token", "jobs", "tlsDir", "tokenFile"]);
  if (cfg === null || typeof cfg !== "object" || Array.isArray(cfg) ||
      Object.keys(cfg).some((k) => !CATALOG_KEYS.has(k))) throw Error();
  // A lone surrogate (`"\ud800"`) in any key or value would reach Nomad as U+FFFD and silently
  // change the job. `mapJsonStrings` is iterative, so a deeply nested catalog cannot overflow the
  // stack; the copy it returns is not used.
  let loneSurrogate = false;
  mapJsonStrings(cfg, (s) => { if (hasLoneSurrogate(s)) loneSurrogate = true; return s; });
  if (loneSurrogate) throw Error();
  // With an inline `token` the catalog is a secret: any group or other permission bit is refused,
  // as for `tokenFile`, or every local user could read the ACL token while the panel works.
  if (cfg.token !== undefined && (mode & 0o077) !== 0) throw Error();
  // Empty strings are refused: `token: ""` would go out as an empty `X-Nomad-Token` header, and
  // Nomad rejects a job that names an empty namespace or region. The errors thrown here have no
  // message: no catalog content may reach the startup error.
  if (!Number.isInteger(cfg.port) || cfg.port < 1 || cfg.port > 65535 ||
      (cfg.managed !== undefined && typeof cfg.managed !== "boolean") ||
      (cfg.managed && (cfg.port !== 4646 || cfg.token !== undefined)) ||
      // The token is a header value: a control character such as a newline would throw at the
      // first fetch, long after startup.
      // eslint-disable-next-line no-control-regex -- match control bytes explicitly at the input boundary
      (cfg.token !== undefined && (typeof cfg.token !== "string" || cfg.token === "" || /[\u0000-\u001f\u007f]/.test(cfg.token) || hasLoneSurrogate(cfg.token))) ||
      !Array.isArray(cfg.jobs) || !cfg.jobs.length || cfg.jobs.some(j =>
        typeof j !== "object" || j === null || Array.isArray(j) ||
        // Nomad's JSON decoder ignores case: `STOP: true`, `namespace: prod` or `region: eu` would
        // pass the exact-spelling checks below and still reach Nomad as `Stop`, `Namespace` and
        // `Region`. A second `id` would replace the validated `ID`, so Nomad would register a job
        // the catalog does not list. A job-level `token`, however spelled, is never allowed: it
        // would reach Nomad as ACL material.
        Object.keys(j).some((k) => {
          // Full case fold, not a bare `toLowerCase()`: Go's `EqualFold` matches the long s
          // (U+017F) with `s`, so `ſtop` and `nameſpace` reach Nomad as `Stop` and `Namespace`.
          // Two rounds, so capital ẞ folds to ss as well; final sigma folds to σ.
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
    // As for the catalog: strips a BOM and throws on invalid UTF-8.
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
/** Descending order key for a remote index or time. A missing or non-finite value (`1e999` parses to Infinity) sorts as oldest: a NaN from the comparator would read as equal and leave old rows first. */
const indexOfDesc = (x: unknown): number => typeof x === "number" && Number.isFinite(x) ? x : Number.NEGATIVE_INFINITY;
const byIndexDesc = (a: unknown, b: unknown): number => {
  const ka = indexOfDesc(a);
  const kb = indexOfDesc(b);
  return kb > ka ? 1 : kb < ka ? -1 : 0;
};
// Ties break on the id, so the 32-allocation cap cuts the same rows whatever the API's row order.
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

/** `ts` stamps failure log lines. `timers` drives the 8 s deadline of each read, so a replay can fire it on simulated time, which `AbortSignal.timeout` cannot. */
export async function nomad(cfg: Nomad, job: Job, action: "run" | "stop" | "status" | Log, sessions: ReadonlySet<string> = new Set<string>(), ts: () => number = () => Date.now(), timers: CollectTimers = REAL_TIMERS): Promise<Status | { evaluation: string | null } | { text: string; truncated: boolean } | null> {
  const origin = `${cfg.tls ? "https" : "http"}://127.0.0.1:${cfg.port}`;
  function clean(value: string): string {
    // eslint-disable-next-line no-control-regex -- match control bytes explicitly at the input boundary
    const text = withoutEscapes(value).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
    return redact(cfg.token ? text.replaceAll(cfg.token, "[redacted]") : text);
  }
  const description = (value: unknown) => typeof value === "string" ? truncateUtf8(clean(value), 512) : "";
  // Evaluations, node sessions and allocation stats are optional: a failure leaves them out of the
  // status answer and is logged, or a dead endpoint would read as "no scheduling data".
  function optional<T>(what: string, run: () => Promise<T>): Promise<T | undefined> {
    return run().catch((e: unknown) => {
      logLine("warn", "nomad optional read failed", { ...ridField(), job: job.ID, what, ...errFields(e) }, undefined, ts);
      return undefined;
    });
  }
  async function read(path: string, limit: number, method = "GET", body?: string) {
    // Each read has its own deadline: reads follow one another, so one shared deadline would cut
    // the later ones at 8 s from the first. It stays armed through the body, since a peer that
    // sends headers and then nothing would hold a socket forever, one per status poll. Every
    // chunk arms it again: only 8 s without a byte aborts, not a large slow reply.
    const READ_IDLE_MS = 8000;
    const ctl = new AbortController();
    let sawByte = false;
    let lastByteAt = timers === REAL_TIMERS ? performance.now() : 0;
    let deadline: ReturnType<typeof setTimeout>;
    const onDeadline = () => {
      if (sawByte) {
        sawByte = false;
        if (timers === REAL_TIMERS) {
          const remaining = READ_IDLE_MS - (performance.now() - lastByteAt);
          if (remaining <= 0) { ctl.abort(); return; }
          deadline = timers.setTimeout(onDeadline, Math.ceil(remaining));
        } else {
          deadline = timers.setTimeout(onDeadline, READ_IDLE_MS);
        }
        return;
      }
      ctl.abort();
    };
    deadline = timers.setTimeout(onDeadline, READ_IDLE_MS);
    const markByte = () => {
      sawByte = true;
      if (timers === REAL_TIMERS) lastByteAt = performance.now();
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
      const decoder = new TextDecoder("utf-8");
      let data = "", size = 0;
      // A reader, so that an oversized reply can be cancelled: leaving a for-await loop keeps the
      // stream locked and its connection open until the deadline.
      const reader = res.body.getReader();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          markByte();
          if (value.length > limit - size) {
            data += decoder.decode(value.subarray(0, limit - size), { stream: true });
            await reader.cancel();
            return { data, size: limit, truncated: true };
          }
          size += value.length;
          data += decoder.decode(value, { stream: true });
        }
      } catch (e) {
        // Cancel the rest after a read error or the abort, or the socket stays open until GC.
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
    // Name order: Nomad may give TaskStates in any order.
    const tasks = Object.keys(a.TaskStates ?? {}).filter(task => taskName.test(task)).sort(codepoint);
    let event: { DisplayMessage?: unknown; Time?: number } | undefined;
    let eventKey = Number.NEGATIVE_INFINITY;
    let eventMsg = "";
    for (const task of tasks) {
      const events = a.TaskStates?.[task]?.Events;
      if (!events) continue;
      for (const e of events) {
        if (typeof e.DisplayMessage !== "string" || !e.DisplayMessage) continue;
        const key = indexOfDesc(e.Time);
        if (!event || key > eventKey || (key === eventKey && codepoint(e.DisplayMessage, eventMsg) < 0)) {
          event = e;
          eventKey = key;
          eventMsg = e.DisplayMessage;
        }
      }
    }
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
  // Name order before the caps: which 32 groups and 8 reasons stay must not depend on the order
  // Nomad gives them in.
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
