import type { Server, ServerWebSocket, Subprocess } from "bun";
import { createHash, timingSafeEqual } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { BIND_HOST, ConfigError, loadConfig, sessionEnv, type Config } from "./config.ts";
import { DESKTOP_SCRIPT, NOVNC_MODULE, NOVNC_ROOT, viewOnlyFilter } from "./desktop.ts";
import { launchArgv, LaunchError } from "./launch.ts";
import { copyCount, launchCopies } from "./copies.ts";
import { parseProbe, probeScript } from "./probes.ts";
import { GROUP_SPAWN, collectOutput, killGroup } from "./spawn.ts";
import { aggregate, journalScript, parseJournal, type RunStats } from "./gauntlet.ts";
import { addPage, addReading, counterSum, ratePerS, render, scrapeScript, type Page, type Reading } from "./metrics.ts";
import { deleteProfile, listProfiles, ProfileError, saveProfile } from "./profiles.ts";
import { parseSchema, SESSION_ID, sortieJSON, type Schema, type SortieResult } from "./sortie.ts";
import { collectorScript, parseInfo, parseSample, splitFrames, toMetrics, type Info, type Metrics, type Sample } from "./stats.ts";
import { lastLines, tailChars, truncateUtf8 } from "./text.ts";
import { errFields, logLine, Registry, requestId, routeOf, withRequestId } from "./log.ts";

const COOKIE = "sortie_manager";
const TOKEN_BYTES = 32;
/** Restart delay for failed telemetry streams with active watchers. */
const STATS_RETRY_MS = 5_000;
/** Upper bound on one ssh probe; the remote scripts' own curls carry shorter deadlines. */
const SSH_PROBE_TIMEOUT_MS = 60_000;
/** Kept output per probe. The scrape script caps its page at 2 MB remotely; a journal's 5,000 tail events are the largest answer. */
const SSH_STDOUT_KEEP_BYTES = 8 * 1024 * 1024;
const STDERR_KEEP = 2048;
/** A telemetry frame with no `@@end` yet may hold at most this much split tail; past it the stream is not the collector's and is dropped. */
const FRAME_TAIL_KEEP = 2 * 1024 * 1024;
const DEFAULT_COLS = 120;
const DEFAULT_ROWS = 32;
const MAX_DIM = 1000;
const MAX_BODY_BYTES = 512 * 1024;
/** Journal cache lifetime. Open pages share one SSH call per machine. */
const JOURNAL_TTL_MS = 45_000;
const MAX_FLEET_IDS = 512;
/** `sortie ssh` probes running at once: a 200-machine fleet asks for 400 per refresh, and each is an SSH handshake. */
const SSH_PARALLEL = 16;
/** Output tail shown for non-interactive component updates. */
const COMPONENTS_LINES = 20;
const COMPONENTS_BYTES = 4096;
/** Per-machine gauntlet metrics cache lifetime. The UI and Prometheus scrapes of /metrics share SSH calls. */
const SCRAPE_TTL_MS = 10_000;
/** `sortie ls` is reused this long by /metrics, which must not probe the whole fleet on every scrape. */
const LS_TTL_MS = 15_000;
/** Minimum interval between scrapes for live tok/s. */
const RATE_SPAN_MS = 60_000;
/** Token readings older than this are dropped. */
const RATE_KEEP_MS = 10 * 60_000;
const TOKENS_METRIC = "gauntlet_tokens_total";
/** Count output only. It already includes thinking tokens. */
const OUTPUT_TOKENS = { gauntlet_token_type: "output" };

/**
 * The registry of the most recently started server, kept module-level so
 * tests that hold only a `Server` handle can read it. Each `startServer`
 * installs its own; production runs one server per process.
 */
export let registry = new Registry();

/** One `sortie ssh` spawn that failed to start (binary missing): an answer the page can still show. */
function spawnFail(e: unknown): { out: string; err: string; code: number; spawn: true } {
  return { out: "", err: String(e), code: -1, spawn: true };
}

/** Precompressed variants of one asset, built once and served per encoding. Cached assets compress at level 9; the document at 6. Owned by `startServer`: keys are asset names, but a second server must not inherit another's variants. */
type Encoded = { etag: string; byEncoding: Map<string, Uint8Array> };
/** Above this, compression pays for its CPU; below it, the handshake costs more than the bytes saved. */
const COMPRESS_MIN_BYTES = 1024;
const IMMUTABLE_CC = "public, max-age=31536000, immutable";
const NOVNC_CC = "public, max-age=31536000";
/** Content hash for the ETag, so a changed file revalidates instead of serving stale bytes. */
function etagOf(bytes: Uint8Array): string {
  return `"${createHash("sha256").update(bytes).digest("hex").slice(0, 16)}"`;
}
/** The encodings the client accepts, best first: zstd, then br, then gzip. Width and quality defaults apply. */
function acceptedEncodings(req: Request): string[] {
  const header = req.headers.get("accept-encoding") ?? "";
  const offered: [string, number][] = [];
  for (const part of header.split(",")) {
    const [name, ...params] = part.trim().split(";");
    const n = (name ?? "").trim().toLowerCase();
    if (n !== "zstd" && n !== "br" && n !== "gzip") continue;
    let q = 1;
    for (const param of params) {
      const [k, v] = param.split("=").map((s) => s.trim());
      if (k?.toLowerCase() === "q") q = Number(v);
    }
    if (Number.isFinite(q) && q > 0) offered.push([n, q]);
  }
  const rank: Record<string, number> = { zstd: 3, br: 2, gzip: 1 };
  return offered.sort((a, b) => b[1] - a[1] || (rank[b[0]] ?? 0) - (rank[a[0]] ?? 0)).map(([n]) => n);
}
function compress(bytes: Uint8Array, encoding: string, level: number): Uint8Array {
  if (encoding === "gzip") return Bun.gzipSync(Buffer.from(bytes), { level: Math.max(0, Math.min(9, level)) as 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 });
  if (encoding === "zstd") return Bun.zstdCompressSync(Buffer.from(bytes), { level: Math.min(level, 19) });
  // Brotli has no Bun sync API; CompressionStream is async, so server code avoids it on the hot path (see assetResponse).
  return bytes;
}
type TermData = { kind: "term"; argv: string[]; cwd?: string; cols: number; rows: number; keepOnClose: boolean; proc?: Subprocess };
type StatsData = { kind: "stats"; id: string };
type DesktopData = { kind: "desktop"; id: string; viewOnly: boolean; carry: Uint8Array; proc?: Subprocess<"pipe", "pipe", "pipe"> };
type WSData = TermData | StatsData | DesktopData;
/** A WebSocket close reason holds at most 123 bytes of UTF-8 (RFC 6455, section 5.5). */
const CLOSE_REASON_MAX = 123;
const PID_MAX = 4194304;
const COMMIT_ID = /^[0-9a-f]{7,40}$/;

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: { "cache-control": "no-store" } });
}

function fromSortie(r: SortieResult): Response {
  if (r.ok) return json(r.data);
  // usage errors are the caller's fault; everything else is sortie or the machine failing.
  return json({ error: { kind: r.kind, message: r.message } }, r.kind === "usage" ? 400 : 502);
}

function bad(message: string, status = 400): Response {
  return json({ error: { kind: "usage", message } }, status);
}

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

function cookieOf(req: Request, name: string): string | undefined {
  for (const part of (req.headers.get("cookie") ?? "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return v.join("=");
  }
  return undefined;
}

function dim(v: string | null, fallback: number): number {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 && n <= MAX_DIM ? n : fallback;
}

async function body(req: Request): Promise<unknown> {
  // Count bytes as they arrive: `req.text()` would buffer an unbounded body before any size check.
  // Bytes, not UTF-16 units: "é" × 300k is 300k units but 600k bytes of body.
  const reader = req.body?.getReader();
  if (!reader) return {};
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let text = "";
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > MAX_BODY_BYTES) {
      await reader.cancel().catch(() => {});
      throw new LaunchError("request body too large");
    }
    try {
      text += decoder.decode(value, { stream: true });
    } catch {
      await reader.cancel().catch(() => {});
      throw new LaunchError("request body is not valid UTF-8");
    }
  }
  try {
    text += decoder.decode();
  } catch {
    throw new LaunchError("request body is not valid UTF-8");
  }
  if (!text) return {};
  if (text.startsWith("\uFEFF")) throw new LaunchError("request body is not JSON");
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new LaunchError("request body is not JSON");
  }
}

/** All browsers watching a machine share one `sortie ssh` telemetry stream. */
class Collector {
  readonly subs = new Set<ServerWebSocket<WSData>>();
  info: Info | null = null;
  last: Metrics | null = null;
  private prev: Sample | null = null;
  private proc: Subprocess<"ignore", "pipe", "pipe"> | null = null;
  private retry: Timer | null = null;
  private stopped = false;

  constructor(
    private readonly cfg: Config,
    readonly id: string,
  ) {}

  private send(msg: unknown) {
    const s = JSON.stringify(msg);
    for (const ws of [...this.subs]) {
      try {
        ws.send(s);
      } catch {
        this.subs.delete(ws);
      }
    }
  }

  start() {
    // One live stream per machine: a retry must not overlap a running proc, or two
    // readers race on prev/info/last and the orphaned proc is never tracked or killed.
    if (this.proc) return;
    if (this.retry) {
      clearTimeout(this.retry);
      this.retry = null;
    }
    this.stopped = false;
    let proc: Subprocess<"ignore", "pipe", "pipe">;
    try {
      proc = Bun.spawn([this.cfg.sortie, "ssh", this.id, collectorScript(this.cfg.intervalS)], {
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        ...GROUP_SPAWN,
      });
    } catch (e) {
      // A spawn failure must not crash open(), which has already registered the watcher.
      logLine("error", "telemetry spawn failed", { id: this.id, ...errFields(e) });
      this.send({ t: "down", message: `cannot run ${this.cfg.sortie} ssh ${this.id}: ${(e as Error).message}`, retryMs: STATS_RETRY_MS });
      if (this.subs.size && !this.stopped) this.retry = setTimeout(() => this.subs.size && this.start(), STATS_RETRY_MS);
      return;
    }
    this.proc = proc;
    this.prev = null;
    let stderr = "";
    void (async () => {
      try {
        for await (const chunk of proc.stderr.pipeThrough(new TextDecoderStream())) stderr = tailChars(stderr + chunk, STDERR_KEEP);
      } catch (e) {
        // A stream torn down by stop() (or superseded) is expected; only a live stream's failure is news.
        if (this.proc === proc) console.error(`sortie-manager: telemetry stderr for ${this.id}:`, e);
      }
    })();
    void (async () => {
      let buf = "";
      try {
        for await (const chunk of proc.stdout.pipeThrough(new TextDecoderStream())) {
          if (this.proc !== proc) return; // superseded or stopped: a stale stream must not overwrite fresh state
          const { frames, rest } = splitFrames(buf + chunk);
          // A stream that never frames (a login banner, a hung ssh) must not buffer without bound.
          buf = rest.length > FRAME_TAIL_KEEP ? rest.slice(-FRAME_TAIL_KEEP) : rest;
          for (const f of frames) {
            const info = parseInfo(f);
            if (info) {
              this.info = info;
              this.send({ t: "info", info });
              continue;
            }
            const sample = parseSample(f, this.prev, this.info?.pageKiB ?? null);
            if (!sample) continue;
            this.last = toMetrics(sample, this.prev);
            this.prev = sample;
            this.send({ t: "m", m: this.last });
          }
        }
      } catch (e) {
        // A stream torn down by stop() (or superseded) is expected; the exited path below decides whether to retry.
        if (this.proc === proc) console.error(`sortie-manager: telemetry stream for ${this.id}:`, e);
      }
      const code = await proc.exited;
      if (this.stopped) return;
      // Only the stream that still owns the collector may schedule the retry; a superseded
      // one must not clear the current proc. The dead proc is detached before the wait so
      // the retry's start() is not blocked by its own guard, nor by a re-entrant start().
      if (this.proc === proc) this.proc = null;
      else return;
      const tail = lastLines(stderr, 3);
      logLine("warn", "telemetry stream ended", { id: this.id, exitCode: code, stderr: tail.slice(-STDERR_KEEP) || null });
      this.send({ t: "down", message: tail || `telemetry stream exited ${code}`, retryMs: STATS_RETRY_MS });
      if (this.retry) clearTimeout(this.retry);
      this.retry = setTimeout(() => {
        this.retry = null;
        if (this.subs.size && !this.stopped) this.start();
      }, STATS_RETRY_MS);
    })();
  }

  stop() {
    this.stopped = true;
    if (this.retry) clearTimeout(this.retry);
    this.retry = null;
    if (this.proc) killGroup(this.proc);
    this.proc = null;
  }
}

/** Terminal tabs supply only the kind. The server builds every argv. */
function termArgv(kind: string, id: string, mode: string | null): string[] | null {
  switch (kind) {
    case "attach":
      return ["attach", id];
    case "logs":
      return ["logs", id];
    case "shell":
      return ["ssh", id];
    case "components":
      return ["ssh", id, componentsScript(id, mode === "check")];
    case "dmesg":
      return ["ssh", id, "dmesg --follow"];
    case "show":
      // mode is a commit id from the machine's own log; sortie ssh starts in the checkout for gauntlet.
      return mode !== null && COMMIT_ID.test(mode) ? ["ssh", id, `git --no-pager show --stat --patch --color=always ${mode}`] : null;
    default:
      return null;
  }
}

/**
 * gauntlet and microagent both update themselves (checksum-verified, atomic rename);
 * a running gauntlet loop hot-reloads the new binary at its next review boundary.
 * Both always run; the exit status is non-zero when either failed.
 */
function componentsScript(id: string, check: boolean): string {
  const c = check ? " --check" : "";
  const d = `~/.sortie/${id}/bin`;
  return `${d}/gauntlet update${c}; g=$?; ${d}/microagent update${c} && exit $g`;
}

/**
 * The built document and its chunks by file name. Built once at startup so the first request pays nothing.
 *
 * Bun's chunk hash is not a content hash: the same source built from a different
 * directory gets different chunk names (verified by building from two paths and
 * diffing: contents equal modulo the embedded names). Rename every chunk to
 * `chunk-<sha256(canonical content)[:8]>.<ext>`, where canonical content has every
 * chunk reference (file name or bare hash in the preload table) replaced by one
 * placeholder, so names depend only on source content. Two chunks with identical
 * canonical content get one name; their final contents are then also identical.
 */
async function buildPage(): Promise<{ html: string; assets: Map<string, Uint8Array> }> {
  const result = await Bun.build({
    entrypoints: [join(import.meta.dir, "..", "web", "index.html")],
    target: "browser",
    minify: true,
    splitting: true,
  });
  if (!result.success) throw new Error(`page build failed: ${result.logs.map((l) => l.message).join("; ")}`);
  const fontFiles: Record<number, string> = { 21160: "b612-latin-400-normal.woff2", 13244: "b612-latin-700-normal.woff2", 19048: "b612-mono-latin-400-normal.woff2" };
  const raw = new Map<string, string>();
  for (const out of result.outputs) {
    const name = out.path.split("/").pop()!;
    let text = await out.text();
    if (name.endsWith(".css")) {
      // Bun inlines small font url()s as base64; serve the woff2 files instead so the CSS stays cacheable text and fonts cache separately.
      text = text.replace(/url\(data:font\/woff2;base64,([A-Za-z0-9+/=]+)\)/g, (m, b64: string) => {
        const padding = b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0;
        const file = fontFiles[Math.ceil((b64.length * 3) / 4) - padding];
        return file ? `url(/fonts/${file})` : m;
      });
    }
    raw.set(name, text);
  }
  if (!raw.has("index.html")) throw new Error("page build produced no index.html");
  const REF = "__REF__";
  const hash8 = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 8);
  const bareHash = (name: string) => name.match(/-([a-z0-9]+)\./)?.[1];
  const canonical = (text: string): string => {
    let t = text;
    for (const name of raw.keys()) t = t.split(name).join(REF);
    for (const name of raw.keys()) {
      const h = bareHash(name);
      if (h) t = t.split(`"${h}"`).join(`"${REF}"`);
    }
    return t;
  };
  const names = new Map<string, string>([["index.html", "index.html"]]);
  for (const name of raw.keys()) {
    if (name === "index.html") continue;
    names.set(name, `chunk-${hash8(canonical(raw.get(name)!))}.${name.split(".").pop()}`);
  }
  if (new Set(names.values()).size !== names.size) throw new Error("page build produced colliding chunk names");
  const rewrite = (text: string): string => {
    let t = text;
    // Longest names first, so a shorter name can never be a prefix the split eats first.
    for (const name of [...raw.keys()].sort((a, b) => b.length - a.length)) t = t.split(name).join(names.get(name)!);
    for (const name of raw.keys()) {
      const from = bareHash(name);
      const to = names.get(name) === name ? undefined : bareHash(names.get(name)!);
      if (from && to && from !== to) t = t.split(`"${from}"`).join(`"${to}"`);
    }
    return t;
  };
  const assets = new Map<string, Uint8Array>();
  for (const name of raw.keys()) {
    if (name === "index.html") continue;
    assets.set(names.get(name)!, new TextEncoder().encode(rewrite(raw.get(name)!)));
  }
  return { html: rewrite(raw.get("index.html")!), assets };
}

export function startServer(cfg: Config, schema: Schema, token: string): Server<WSData> {
  const reg = new Registry();
  registry = reg;
  // Cache lifetimes and token-rate spans measure elapsed time, so the default clock is monotonic:
  // a wall-clock step (NTP, suspend, manual fix) would stretch a 45 s journal TTL by the step, or void it.
  const now = cfg.now ?? (() => performance.now());
  const collectors = new Map<string, Collector>();
  const journals = new Map<string, { at: number; answer: Promise<RunStats | { error: string }> }>();

  let sshFree = SSH_PARALLEL;
  const sshWaiting: (() => void)[] = [];
  /** One `sortie ssh ID SCRIPT` run to completion, at most SSH_PARALLEL at a time. Never rejects: a failed spawn or a timeout is a result, so one machine cannot poison a cached fleet answer or strand a semaphore slot. Failures log once here, at warn. */
  async function sshProbe(id: string, script: string): Promise<{ out: string; err: string; code: number; spawn?: boolean }> {
    if (sshFree > 0 && sshWaiting.length === 0) sshFree--;
    else {
      // FIFO: a caller arriving while waiters exist queues behind them instead of stealing a freed slot.
      reg.sshQueued();
      await new Promise<void>((go) => sshWaiting.push(go));
      reg.sshDequeued();
    }
    const started = performance.now();
    reg.sshStart();
    try {
      let proc: Subprocess<"ignore", "pipe", "pipe">;
      try {
        proc = Bun.spawn([cfg.sortie, "ssh", id, script], { stdin: "ignore", stdout: "pipe", stderr: "pipe", ...GROUP_SPAWN });
      } catch (e) {
        // A missing sortie binary is an answer, not a crash: callers already render a failed probe.
        reg.sshEnd("spawn", (performance.now() - started) / 1000);
        return spawnFail(e);
      }
      const { out, err, code, timedOut } = await collectOutput(proc, { timeoutMs: SSH_PROBE_TIMEOUT_MS, maxBytes: SSH_STDOUT_KEEP_BYTES });
      const outcome = timedOut ? "timeout" : code === 0 ? "ok" : `exit_${code}`;
      reg.sshEnd(outcome, (performance.now() - started) / 1000);
      if (timedOut || code !== 0) logLine("warn", "ssh probe failed", { id, exitCode: code, stderr: lastLines(err, 1).slice(-500) || null });
      return timedOut ? { out, err: err || `ssh probe for ${id} timed out after ${SSH_PROBE_TIMEOUT_MS} ms`, code: -1 } : { out, err, code };
    } catch (e) {
      reg.sshEnd("error", (performance.now() - started) / 1000);
      logLine("warn", "ssh probe failed", { id, exitCode: -1, ...errFields(e) });
      return { out: "", err: `ssh probe for ${id} failed: ${(e as Error).message}`, code: -1 };
    } finally {
      const next = sshWaiting.shift(); // hand the slot straight to the next waiter; it stays dequeued, so the queue never grows stale
      if (next) next();
      else sshFree++;
    }
  }

  /** Drops expired cache entries, so machines that left the fleet do not accumulate for the server's lifetime. */
  function pruneExpired<K>(cache: Map<K, { at: number }>, ttlMs: number): void {
    const t = now();
    for (const [k, v] of cache) if (t - v.at >= ttlMs) cache.delete(k);
  }

  /** One machine's gauntlet journal stats; concurrent and recent asks share one SSH call. */
  function journal(id: string): Promise<RunStats | { error: string; spawn?: boolean }> {
    const hit = journals.get(id);
    if (hit && now() - hit.at < JOURNAL_TTL_MS) return hit.answer;
    pruneExpired(journals, JOURNAL_TTL_MS);
    let answer!: Promise<RunStats | { error: string; spawn?: boolean }>;
    answer = (async (): Promise<RunStats | { error: string; spawn?: boolean }> => {
      const { out, err, code, spawn } = await sshProbe(id, journalScript(id));
      const stats = parseJournal(out);
      if (stats) return stats;
      // A missing sortie binary must not poison the cache for the TTL (sshProbe never rejects): evict this entry so the next ask retries at once.
      if (spawn && journals.get(id)?.answer === answer) journals.delete(id);
      const error = lastLines(err, 1) || `journal probe exited ${code}`;
      return spawn ? { error, spawn: true } : { error };
    })();
    const entry = { at: now(), answer };
    journals.set(id, entry);
    // A failed probe (e.g. sortie missing) must not poison the cache for the whole TTL: evict it so the next ask retries.
    // Evict only this entry: a release/re-probe may already have replaced it with a fresh one.
    void answer.then(
      (r) => {
        if ("error" in r && journals.get(id) === entry) journals.delete(id);
      },
      () => {
        if (journals.get(id) === entry) journals.delete(id);
      },
    );
    return answer;
  }
  type Scrape = { ok: true; text: string } | { ok: false; error: string; spawn?: boolean };
  const scrapes = new Map<string, { at: number; answer: Promise<Scrape> }>();
  /** Output tokens per machine at each scrape, oldest first. */
  const readings = new Map<string, Reading[]>();

  /** One machine's gauntlet Prometheus page over `sortie ssh`; concurrent and recent asks share one call. */
  function scrape(id: string): Promise<Scrape> {
    const hit = scrapes.get(id);
    if (hit && now() - hit.at < SCRAPE_TTL_MS) return hit.answer;
    const at = now();
    pruneExpired(scrapes, SCRAPE_TTL_MS);
    for (const [rid, r] of readings) if (!r.length || at - r.at(-1)!.at >= RATE_KEEP_MS) readings.delete(rid);
    let answer!: Promise<Scrape>;
    answer = (async (): Promise<Scrape> => {
      const { out, err, code, spawn } = await sshProbe(id, scrapeScript(id));
      // Record only if this scrape is still the cached one: a superseded scrape must not write stale readings.
      if (scrapes.get(id)?.answer === answer) {
        // A missing sortie binary must not poison the cache for the TTL (sshProbe never rejects): evict so the next ask retries at once.
        if (spawn) scrapes.delete(id);
        const next = addReading(readings.get(id) ?? [], at, code === 0 ? counterSum(out, TOKENS_METRIC, OUTPUT_TOKENS) : null, RATE_KEEP_MS);
        if (next.length) readings.set(id, next);
        else readings.delete(id);
      }
      if (code !== 0) {
        // As in journal(): a failed probe answers this caller only; the next
        // ask retries instead of serving the failure for the scrape TTL.
        if (scrapes.get(id)?.answer === answer) scrapes.delete(id);
        const error = lastLines(err, 1) || `metrics scrape exited ${code}`;
        return spawn ? { ok: false, error, spawn: true } : { ok: false, error };
      }
      return { ok: true, text: out };
    })();
    const entry = { at, answer };
    scrapes.set(id, entry);
    // As in journal(): never retain a failed scrape for the TTL, and evict only this entry.
    void answer.then(
      (r) => {
        if (!r.ok && scrapes.get(id) === entry) scrapes.delete(id);
      },
      () => {
        if (scrapes.get(id) === entry) scrapes.delete(id);
      },
    );
    return answer;
  }

  const liveRate = (id: string) => ratePerS(readings.get(id) ?? [], RATE_SPAN_MS);

  let lsCache: { at: number; answer: Promise<SortieResult> } | null = null;
  function lsCached(): Promise<SortieResult> {
    if (!lsCache || now() - lsCache.at >= LS_TTL_MS) {
      let entry!: { at: number; answer: Promise<SortieResult> };
      const answer = (async (): Promise<SortieResult> => {
        const r = await sortieJSON(cfg, ["ls"]);
        // A spawn failure is this caller's answer only: drop the cache entry
        // so the next scrape retries at once. Other failures (nonzero exit,
        // protocol) stay cached for the TTL, so a broken remote cannot turn
        // every Prometheus scrape into a fresh `ls`.
        if (!r.ok && r.kind === "spawn" && lsCache === entry) lsCache = null;
        return r;
      })();
      entry = { at: now(), answer };
      lsCache = entry;
      // Why an attached eviction handler, not only the in-function one above: the in-function check
      // runs before `entry` is assigned (entry is set after the async fn starts), so a fast failure
      // can miss it; the attached .then runs after lsCache is set.
      // A spawn failure is a resolved {ok:false} (sortieJSON never rejects): evict it at once so /metrics retries on the next scrape. A failed (nonzero) one retries after the TTL, not per scrape.
      void entry.answer.then(
        (r) => {
          if (!r.ok && r.kind === "spawn" && lsCache === entry) lsCache = null;
        },
        () => {
          if (lsCache === entry) lsCache = null;
        },
      );
    }
    return lsCache.answer;
  }

  /** Every running gauntlet machine's page, labelled with machine and repo, plus whether each answered. */
  async function fleetMetrics(): Promise<string> {
    const ls = await lsCached();
    if (!ls.ok) throw new Error(`sortie ls: ${ls.message}`);
    type LsItem = { id: string; profile: string; machine: string; repo: string | null };
    const items = ((ls.data as { items?: LsItem[] }).items ?? []).filter((i) => i.profile === "gauntlet" && i.machine === "running");
    const pages = await Promise.all(items.map((i) => scrape(i.id)));
    const page: Page = new Map([["sortie_manager_scrape_up", { help: "Whether the machine's gauntlet metrics answered the last scrape.", type: "gauge", samples: [] }]]);
    items.forEach((i, n) => {
      const labels = { machine: i.id, repo: i.repo ?? "" };
      const p = pages[n];
      addPage(page, `# TYPE sortie_manager_scrape_up gauge\nsortie_manager_scrape_up ${p?.ok ? 1 : 0}\n`, labels);
      if (p?.ok) addPage(page, p.text, labels);
    });
    // This process's own series ride the same page, unlabelled: RED and SSH outcomes (log.ts).
    const self: string[] = [];
    reg.renderInto(self);
    return render(page) + self.join("\n") + (self.length ? "\n" : "");
  }

  const encodedCache = new Map<string, Encoded>();
  /** One asset's precompressed variants; brotli is compressed once on first ask (its API is async) and then cached. */
  async function encoded(key: string, bytes: Uint8Array, level: number): Promise<Encoded> {
    const hit = encodedCache.get(key);
    if (hit) return hit;
    const byEncoding = new Map<string, Uint8Array>([["identity", bytes]]);
    for (const enc of ["gzip", "zstd"]) {
      try {
        byEncoding.set(enc, compress(bytes, enc, level));
      } catch {
        // Unsupported here: identity is still correct.
      }
    }
    try {
      const cs = new CompressionStream("brotli" as CompressionFormat); // @types/web has no brotli, Bun does
      const w = cs.writable.getWriter();
      void w.write(bytes as BufferSource);
      void w.close();
      byEncoding.set("br", new Uint8Array(await new Response(cs.readable).arrayBuffer()));
    } catch {
      // No brotli here: gzip and zstd still cover the clients that accept them.
    }
    const entry: Encoded = { etag: etagOf(bytes), byEncoding };
    encodedCache.set(key, entry);
    return entry;
  }

  /** Serves `bytes` with content negotiation, a strong ETag, and 304 on a match. `level` 9 is for cached assets, 6 for the document. */
  async function assetResponse(req: Request, bytes: Uint8Array, contentType: string, cacheControl: string, level: number, key: string): Promise<Response> {
    const compressible = bytes.byteLength >= COMPRESS_MIN_BYTES && !contentType.startsWith("font/");
    const entry = compressible ? await encoded(key, bytes, level) : null;
    const headers = new Headers({ "content-type": contentType, "cache-control": cacheControl });
    if (compressible) headers.set("vary", "Accept-Encoding");
    if (entry) headers.set("etag", entry.etag);
    if (req.headers.get("if-none-match") === entry?.etag && entry) return new Response(null, { status: 304, headers });
    if (entry) {
      for (const enc of acceptedEncodings(req)) {
        const bodyBytes = entry.byEncoding.get(enc);
        if (bodyBytes) {
          headers.set("content-encoding", enc);
          return new Response(Buffer.from(bodyBytes), { headers });
        }
      }
      return new Response(Buffer.from(entry.byEncoding.get("identity")!), { headers });
    }
    return new Response(Buffer.from(bytes), { headers });
  }

  /** B612 latin woff2 from the pinned @fontsource packages; the file name is the version of the bytes, so it caches forever. */
  const FONTS: Record<string, string> = {
    "/fonts/b612-latin-400-normal.woff2": "b612-latin-400-normal.woff2",
    "/fonts/b612-latin-700-normal.woff2": "b612-latin-700-normal.woff2",
    "/fonts/b612-mono-latin-400-normal.woff2": "b612-mono-latin-400-normal.woff2",
  };
  // Bun rewrites a bundled url() to a hashed asset path; accept those too, by file name.
  const fontByName = new Map(Object.values(FONTS).map((f) => [f, f]));
  const fontBytes = new Map<string, Uint8Array>();
  function fontFile(pathname: string): Uint8Array | null {
    const cached = fontBytes.get(pathname);
    if (cached) return cached;
    const base = pathname.split("/").pop() ?? "";
    const file = fontByName.get(base) ?? (FONTS[pathname] ? FONTS[pathname]!.split("/").pop()! : null);
    if (!file) return null;
    const dir = file.includes("mono") ? "b612-mono" : "b612";
    try {
      const bytes = readFileSync(join(import.meta.dir, "..", "node_modules", "@fontsource", dir, "files", file));
      fontBytes.set(pathname, bytes);
      return bytes;
    } catch {
      return null;
    }
  }

  /** Built page assets by URL name, from the in-memory bundle. */
  async function pageAssets(): Promise<Map<string, Uint8Array>> {
    return (await bundle()).assets;
  }
  async function pageHtml(): Promise<string> {
    // Bundle HTML references chunks relatively ("./chunk-x.js"); the page is served at "/", so make them absolute.
    return (await bundle()).html.replaceAll('href="./chunk-', 'href="/chunk-').replaceAll('src="./chunk-', 'src="/chunk-');
  }

  const allowedHosts = new Set([`${BIND_HOST}:${cfg.port}`, `localhost:${cfg.port}`]);
  const allowedOrigins = new Set([...allowedHosts].map((h) => `http://${h}`));

  /** Loopback Host (DNS rebinding), same-origin for anything that acts, and the session cookie. */
  function denied(req: Request, acts: boolean): Response | null {
    if (!allowedHosts.has(req.headers.get("host") ?? "")) return bad("unexpected Host header", 421);
    if (acts && !allowedOrigins.has(req.headers.get("origin") ?? "")) return bad("cross-origin request refused", 403);
    const c = cookieOf(req, COOKIE);
    if (!c || !safeEqual(c, token)) return json({ error: { kind: "auth", message: "open the link sortie-manager printed at startup" } }, 401);
    return null;
  }

  async function api(req: Request, url: URL): Promise<Response> {
    const p = url.pathname.split("/").filter(Boolean).slice(1); // after "api"
    const m = req.method;
    const id = p[1] ?? "";
    if (p[0] === "sessions" && p.length >= 2 && !SESSION_ID.test(id)) return bad("invalid session id");
    if (m === "GET" && p.join("/") === "meta") {
      return json({ ...schema, intervalS: cfg.intervalS, profilesDir: cfg.profilesDir });
    }
    if (m === "GET" && p.length === 1 && p[0] === "sessions") return fromSortie(await sortieJSON(cfg, ["ls"]));
    if (m === "GET" && p.length === 2 && p[0] === "sessions") return fromSortie(await sortieJSON(cfg, ["status", id]));
    if (m === "GET" && p.length === 3 && p[0] === "sessions" && p[2] === "probe") {
      const profile = url.searchParams.get("profile") ?? "";
      const script = probeScript(profile, id);
      if (script === null) return json({ cards: [] });
      const { out, err, code } = await sshProbe(id, script);
      if (code !== 0 && !out.includes("@@end")) return json({ error: { kind: "remote", message: tailChars(err.trim(), 500) || `probe exited ${code}` } }, 502);
      return json({ cards: parseProbe(profile, out) });
    }
    if (m === "POST" && p.length === 3 && p[0] === "sessions" && p[2] === "pull") return fromSortie(await sortieJSON(cfg, ["pull", id]));
    if (m === "POST" && p.length === 3 && p[0] === "sessions" && p[2] === "release") {
      const b = (await body(req)) as { force?: unknown };
      collectors.get(id)?.stop();
      collectors.delete(id);
      // Drop cached probe answers too: a scrape finishing after release must not resurrect readings for a gone machine.
      journals.delete(id);
      scrapes.delete(id);
      readings.delete(id);
      return fromSortie(await sortieJSON(cfg, ["rm", ...(b.force === true ? ["--force"] : []), id]));
    }
    if (m === "POST" && p.length === 3 && p[0] === "sessions" && p[2] === "components") {
      const mode = ((await body(req)) as { mode?: unknown }).mode;
      if (mode !== "check" && mode !== "update") return bad('mode must be "check" or "update"');
      const { out, err, code } = await sshProbe(id, componentsScript(id, mode === "check"));
      // Bytes, not code units, and never a split character at the cut.
      const output = truncateUtf8(lastLines(`${out}${err}`, COMPONENTS_LINES), COMPONENTS_BYTES);
      return json({ ok: code === 0, output });
    }
    if (m === "POST" && p.length === 3 && p[0] === "sessions" && p[2] === "kill") {
      const pid = ((await body(req)) as { pid?: unknown }).pid;
      // pid 1 is init; the kernel's ceiling for pid_max is 2^22.
      if (typeof pid !== "number" || !Number.isInteger(pid) || pid < 2 || pid > PID_MAX) return bad(`pid must be an integer from 2 to ${PID_MAX}`);
      const { err, code } = await sshProbe(id, `kill ${pid}`);
      return code === 0 ? json({ ok: true }) : bad(lastLines(err, 1) || `kill exited ${code}`, 502);
    }
    if (m === "POST" && p.join("/") === "prune") return fromSortie(await sortieJSON(cfg, ["prune"]));
    if (m === "GET" && p.join("/") === "gauntlet") {
      const ids = (url.searchParams.get("ids") ?? "").split(",").filter(Boolean);
      if (ids.length > MAX_FLEET_IDS || !ids.every((x) => SESSION_ID.test(x))) return bad(`ids must be up to ${MAX_FLEET_IDS} session ids`);
      const [runs, scrapesForIds] = await Promise.all([Promise.all(ids.map((x) => journal(x))), Promise.all(ids.map((x) => scrape(x)))]);
      // A missing sortie binary is not a per-machine answer: when every probe failed to spawn, say so as 502.
      if (ids.length > 0 && runs.every((r) => "error" in r && "spawn" in r && r.spawn) && scrapesForIds.every((s) => !s.ok && s.spawn)) {
        return json({ error: { kind: "spawn", message: `cannot run ${cfg.sortie}` } }, 502);
      }
      const machines: Record<string, (RunStats & { live: number | null }) | { error: string }> = {};
      ids.forEach((x, i) => {
        const r = runs[i] ?? { error: "no answer" };
        machines[x] = "error" in r ? { error: r.error } : { ...r, live: liveRate(x) };
      });
      const rates = ids.map((x) => liveRate(x));
      // A fleet live rate only when every machine has one: a partial sum reads as a slow fleet.
      const live = ids.length && rates.every((r) => r !== null && Number.isFinite(r)) ? rates.reduce<number>((a, r) => a + (r ?? 0), 0) : null;
      return json({ machines, fleet: { ...aggregate(runs.filter((r): r is RunStats => !("error" in r))), live } });
    }
    if (m === "GET" && p.join("/") === "doctor") {
      const args = ["doctor"];
      const backend = url.searchParams.get("backend");
      if (backend) {
        if (!schema.backends.includes(backend)) return bad("unknown backend");
        args.push(`--backend=${backend}`);
      }
      const profile = url.searchParams.get("profile");
      if (profile) {
        if (!schema.profiles.includes(profile)) return bad("unknown profile");
        args.push(`--profile=${profile}`);
      }
      // doctor checks the checkout it runs in; without one it checks the server's cwd.
      const dir = url.searchParams.get("dir") || undefined;
      if (dir !== undefined && (!isAbsolute(dir) || !statSync(dir, { throwIfNoEntry: false })?.isDirectory())) {
        return bad("dir must be an existing absolute directory");
      }
      const r = await sortieJSON(cfg, args, dir);
      // doctor exits 1 for a failed check and still prints its report; only a report-less failure is an error.
      if (r.ok) return json(r.data);
      if (r.exitCode === 1 && r.kind === "error" && r.stdout) {
        try {
          return json(JSON.parse(r.stdout) as unknown);
        } catch {
          // No report on stdout: fall through to the error envelope.
        }
      }
      return fromSortie(r);
    }
    if (m === "POST" && p.join("/") === "launch") {
      // N copies of one spec without terminals; a single launch keeps its terminal on /ws/launch.
      const b = ((await body(req)) ?? {}) as { spec?: unknown; count?: unknown };
      const count = copyCount(b.count);
      const { argv, cwd } = launchArgv(b.spec, schema);
      return json({ results: await launchCopies(cfg, argv, cwd, count) });
    }
    if (p[0] === "profiles") {
      if (m === "GET" && p.length === 1) return json({ builtin: schema.profiles, custom: await listProfiles(cfg.profilesDir) });
      const name = p[1] ?? "";
      if (m === "PUT" && p.length === 2) return json(await saveProfile(cfg.profilesDir, name, ((await body(req)) as { script?: unknown }).script));
      if (m === "DELETE" && p.length === 2) {
        await deleteProfile(cfg.profilesDir, name);
        return json({ deleted: name });
      }
    }
    return bad("no such endpoint", 404);
  }

  // The page is built once, in memory, with code splitting: the entry chunk paints, terminals and GPU load on demand.
  // Building is async, so it runs lazily on the first page request and is shared by every later one.
  let bundlePromise: Promise<{ html: string; assets: Map<string, Uint8Array> }> | null = null;
  const bundle = (): Promise<{ html: string; assets: Map<string, Uint8Array> }> => (bundlePromise ??= buildPage());
  const server = Bun.serve<WSData>({
    hostname: BIND_HOST,
    port: cfg.port,
    async fetch(req, srv) {
      // One handler for the access log and RED metrics: every /api and /metrics reply carries
      // x-request-id, and its access/error lines carry the same id (log.ts). WebSockets and the
      // page bundle are not requests in that sense and stay unlogged.
      const started = performance.now();
      const rid = requestId(req.headers);
      const url = new URL(req.url);
      const route = routeOf(url.pathname);
      const tracked = url.pathname.startsWith("/api/") || url.pathname === "/metrics";
      const finish = (res: Response): Response => {
        if (!tracked) return res;
        const seconds = (performance.now() - started) / 1000;
        reg.observeHttp(route, res.status, seconds);
        logLine(res.status >= 500 ? "error" : "info", "request", { rid, method: req.method, route, status: res.status, durationMs: Math.round(seconds * 1000) });
        return withRequestId(res, rid);
      };
      const fail500 = (what: string, e: unknown): Response => {
        logLine("error", what, { rid, method: req.method, route, ...errFields(e) });
        return finish(new Response("sortie-manager: unavailable; see its log\n", { status: 503 }));
      };
      const failApi500 = (what: string, e: unknown): Response => {
        logLine("error", what, { rid, method: req.method, route, ...errFields(e) });
        return finish(json({ error: { kind: "internal", message: "internal error; see the sortie-manager log" } }, 500));
      };
      if (url.pathname === "/login") {
        if (!allowedHosts.has(req.headers.get("host") ?? "")) return bad("unexpected Host header", 421);
        if (!safeEqual(url.searchParams.get("t") ?? "", token)) return bad("wrong or missing token", 401);
        return new Response(null, {
          status: 303,
          headers: { location: "/", "set-cookie": `${COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/` },
        });
      }
      if (url.pathname === "/" && req.method === "GET") {
        const no = denied(req, false);
        if (no) return no;
        const html = await pageHtml();
        return assetResponse(req, new TextEncoder().encode(html), "text/html; charset=utf-8", "no-cache", 6, "document");
      }
      if (req.method === "GET" && url.pathname === "/xterm.css") {
        const no = denied(req, false);
        if (no) return no;
        try {
          const css = readFileSync(join(import.meta.dir, "..", "web", "xterm.css"));
          return assetResponse(req, css, "text/css; charset=utf-8", "public, max-age=31536000", 9, "xterm.css");
        } catch {
          return bad("not found", 404);
        }
      }
      if (req.method === "GET" && /^\/(?:chunk-[A-Za-z0-9_-]+\.(?:js|css)|fonts\/[^/]+\.woff2)$/.test(url.pathname)) {
        const no = denied(req, false);
        if (no) return no;
        const name = url.pathname.slice(1);
        const bytes = (await pageAssets()).get(name) ?? fontFile(url.pathname);
        if (!bytes) return bad("not found", 404);
        const type = name.endsWith(".css") ? "text/css; charset=utf-8" : name.endsWith(".woff2") ? "font/woff2" : "text/javascript; charset=utf-8";
        return assetResponse(req, bytes, type, IMMUTABLE_CC, 9, name);
      }
      if (req.method === "GET" && (FONTS[url.pathname] || fontByName.has(url.pathname.split("/").pop() ?? ""))) {
        const no = denied(req, false);
        if (no) return no;
        const bytes = fontFile(url.pathname);
        if (!bytes) return bad("not found", 404);
        return assetResponse(req, bytes, "font/woff2", IMMUTABLE_CC, 9, url.pathname);
      }
      // noVNC is served as its own ES modules: its top-level await breaks inside the page bundle.
      const novnc = NOVNC_MODULE.exec(url.pathname);
      if (novnc && req.method === "GET") {
        const no = denied(req, false);
        if (no) return no;
        const file = Bun.file(`${NOVNC_ROOT}/${novnc[1]}`);
        if (!(await file.exists())) return bad("not found", 404);
        const version = readFileSync(join(NOVNC_ROOT, "package.json"), "utf8").match(/"version":\s*"([^"]+)"/)?.[1] ?? "unknown";
        return assetResponse(req, await file.bytes(), "text/javascript; charset=utf-8", NOVNC_CC, 9, `novnc@${version}:${novnc[1]}`);
      }
      if (url.pathname.startsWith("/ws/")) {
        const no = denied(req, true);
        if (no) return no;
        const id = url.searchParams.get("id") ?? "";
        const cols = dim(url.searchParams.get("cols"), DEFAULT_COLS);
        const rows = dim(url.searchParams.get("rows"), DEFAULT_ROWS);
        let data: WSData;
        if (url.pathname === "/ws/stats") {
          if (!SESSION_ID.test(id)) return bad("invalid session id");
          data = { kind: "stats", id };
        } else if (url.pathname === "/ws/desktop") {
          if (!SESSION_ID.test(id)) return bad("invalid session id");
          // viewOnly=1 (thumbnails) drops RFB input server-side; absent means full input.
          data = { kind: "desktop", id, viewOnly: url.searchParams.get("viewOnly") === "1", carry: new Uint8Array(0) };
        } else if (url.pathname === "/ws/launch") {
          // WebSocket upgrades have no body, so the query carries the spec.
          let spec: { argv: string[]; cwd: string };
          try {
            spec = launchArgv(JSON.parse(url.searchParams.get("spec") ?? "null") as unknown, schema);
          } catch (e) {
            return bad(e instanceof LaunchError ? e.message : "launch spec is not JSON");
          }
          // Always detached: closing the tab must not interrupt `run`/`up`, which would roll the launch back.
          // argv[0] is the command and options precede the profile in both forms, so --detach goes second.
          data = { kind: "term", argv: [...spec.argv.slice(0, 1), "--detach", ...spec.argv.slice(1)], cwd: spec.cwd, cols, rows, keepOnClose: true };
        } else if (url.pathname === "/ws/term") {
          if (!SESSION_ID.test(id)) return bad("invalid session id");
          const argv = termArgv(url.searchParams.get("kind") ?? "", id, url.searchParams.get("mode"));
          if (!argv) return bad("unknown terminal kind");
          data = { kind: "term", argv, cols, rows, keepOnClose: url.searchParams.get("kind") === "components" && url.searchParams.get("mode") !== "check" };
        } else {
          return bad("no such endpoint", 404);
        }
        return srv.upgrade(req, { data }) ? undefined : bad("websocket upgrade failed");
      }
      // Prometheus scrapes without the session cookie; the page is read-only counts, on loopback, behind the Host check.
      if (url.pathname === "/metrics" && req.method === "GET") {
        if (!allowedHosts.has(req.headers.get("host") ?? "")) return finish(bad("unexpected Host header", 421));
        srv.timeout(req, 0);
        try {
          return finish(new Response(await fleetMetrics(), { headers: { "content-type": "text/plain; version=0.0.4; charset=utf-8", "cache-control": "no-store" } }));
        } catch (e) {
          return fail500("fleet metrics failed", e);
        }
      }
      if (url.pathname.startsWith("/api/")) {
        const no = denied(req, req.method !== "GET");
        if (no) return finish(no);
        // `ls` probes every machine and `rm` waits on a cloud API: sortieJSON bounds them instead.
        srv.timeout(req, 0);
        try {
          return finish(await api(req, url));
        } catch (e) {
          if (e instanceof LaunchError || e instanceof ProfileError) return finish(bad(e.message));
          if ((e as NodeJS.ErrnoException).code === "ENOENT") return finish(bad("not found", 404));
          return failApi500("request failed", e);
        }
      }
      return finish(bad("no such endpoint", 404));
    },
    websocket: {
      open(ws) {
        const d = ws.data;
        if (d.kind === "stats") {
          let c = collectors.get(d.id);
          if (!c) {
            c = new Collector(cfg, d.id);
            collectors.set(d.id, c);
            c.start();
          }
          c.subs.add(ws);
          if (c.info) ws.send(JSON.stringify({ t: "info", info: c.info }));
          if (c.last) ws.send(JSON.stringify({ t: "m", m: c.last }));
          return;
        }
        if (d.kind === "desktop") {
          // Raw RFB both ways: the page's VNC client talks to the machine's server through this pipe.
          let vnc: Subprocess<"pipe", "pipe", "pipe">;
          try {
            vnc = Bun.spawn([cfg.sortie, "ssh", d.id, DESKTOP_SCRIPT], { stdin: "pipe", stdout: "pipe", stderr: "pipe", ...GROUP_SPAWN });
          } catch (e) {
            logLine("error", "desktop spawn failed", { id: d.id, ...errFields(e) });
            if (ws.readyState === WebSocket.OPEN) ws.close(1011, truncateUtf8(`cannot run ${cfg.sortie} ssh ${d.id}`, CLOSE_REASON_MAX));
            return;
          }
          d.proc = vnc;
          let stderr = "";
          void (async () => {
            for await (const chunk of vnc.stderr.pipeThrough(new TextDecoderStream())) stderr = tailChars(stderr + chunk, STDERR_KEEP);
          })().catch((e) => logLine("error", "desktop stderr read failed", { id: d.id, ...errFields(e) }));
          void (async () => {
            try {
              for await (const chunk of vnc.stdout) if (ws.readyState === WebSocket.OPEN) ws.sendBinary(chunk);
            } catch (e) {
              console.error(`sortie-manager: desktop stream for ${d.id}:`, e);
            }
          })();
          void (async () => {
            // Only the last line is reported; cap stderr so a streaming VNC error cannot buffer without bound.
            const code = await vnc.exited;
            const last = lastLines(stderr, 1);
            logLine(code === 0 ? "info" : "warn", "desktop stream ended", { id: d.id, exitCode: code, stderr: last.slice(-500) || null });
            if (ws.readyState === WebSocket.OPEN) ws.close(1011, truncateUtf8(last, CLOSE_REASON_MAX) || "desktop stream ended");
          })();
          return;
        }
        let proc: Subprocess;
        try {
          proc = Bun.spawn([cfg.sortie, ...d.argv], {
            ...(d.cwd !== undefined ? { cwd: d.cwd } : {}),
            ...GROUP_SPAWN,
            env: sessionEnv(process.env, token),
            terminal: {
              cols: d.cols,
              rows: d.rows,
              data(_t, bytes) {
                if (ws.readyState === WebSocket.OPEN) ws.sendBinary(bytes);
              },
            },
          });
        } catch (e) {
          logLine("error", "terminal spawn failed", { argv0: d.argv[0] ?? null, ...errFields(e) });
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ t: "exit", code: -1 }));
            ws.close(1011, `cannot run ${cfg.sortie}`);
          }
          return;
        }
        d.proc = proc;
        void proc.exited.then((code) => {
          if (ws.readyState !== WebSocket.OPEN) return;
          ws.send(JSON.stringify({ t: "exit", code }));
          ws.close(1000, "process exited");
        });
      },
      message(ws, msg) {
        const d = ws.data;
        if (d.kind === "desktop") {
          if (typeof msg === "string" || !d.proc) return;
          if (d.viewOnly) {
            // Thumbnails are view-only: drop RFB input (keys, pointer, clipboard) before the pipe.
            const { fwd, carry } = viewOnlyFilter(msg, d.carry);
            d.carry = carry;
            if (!fwd.length) return;
            d.proc.stdin.write(fwd);
          } else {
            d.proc.stdin.write(msg);
          }
          d.proc.stdin.flush();
          return;
        }
        if (d.kind !== "term" || !d.proc?.terminal || typeof msg !== "string") return;
        let m: { t?: unknown; d?: unknown; c?: unknown; r?: unknown };
        try {
          m = JSON.parse(msg) as typeof m;
        } catch {
          return; // malformed frame from the page: nothing to type
        }
        if (typeof m !== "object" || m === null) return; // a JSON scalar carries no command; reading .t would throw
        if (m.t === "i" && typeof m.d === "string") d.proc.terminal.write(m.d);
        else if (m.t === "r") d.proc.terminal.resize(dim(String(m.c), d.cols), dim(String(m.r), d.rows));
      },
      close(ws) {
        const d = ws.data;
        if (d.kind === "stats") {
          const c = collectors.get(d.id);
          c?.subs.delete(ws);
          if (c && c.subs.size === 0) {
            c.stop();
            collectors.delete(d.id);
          }
          return;
        }
        if (d.kind === "desktop") {
          if (d.proc) killGroup(d.proc);
          return;
        }
        // attach/logs/shell end with their tab (the remote run keeps going in tmux).
        if (!d.keepOnClose && d.proc) killGroup(d.proc);
      },
    },
  });
  return server;
}

async function main() {
  let cfg: Config;
  try {
    cfg = loadConfig(process.env);
  } catch (e) {
    if (e instanceof ConfigError) {
      logLine("error", "invalid configuration", { ...errFields(e) });
      process.exit(2);
    }
    throw e;
  }
  const r = await sortieJSON(cfg, ["schema"]);
  if (!r.ok) {
    logLine("error", "cannot run sortie schema", { sortie: cfg.sortie, kind: r.kind, exitCode: r.exitCode, error: `${r.message} (install sortie on PATH or set SORTIE_MANAGER_SORTIE; make demo runs without one)`, stack: null });
    process.exit(1);
  }
  let schema: Schema;
  try {
    schema = parseSchema(r.data);
  } catch (e) {
    logLine("error", "cannot read sortie schema", { sortie: cfg.sortie, ...errFields(e) });
    process.exit(1);
  }
  const token = Buffer.from(crypto.getRandomValues(new Uint8Array(TOKEN_BYTES))).toString("base64url");
  let server: Server<WSData>;
  try {
    server = startServer(cfg, schema, token);
  } catch (e) {
    // A taken port is the common start failure: name the configured port, not just Bun's EADDRINUSE.
    logLine("error", "cannot bind", { host: BIND_HOST, port: cfg.port, ...errFields(e) });
    process.exit(1);
  }
  // The login link stays a bare stdout line: it is the operator's entry point, not a log record.
  // The ready line carries the full effective config (token excluded) so a misconfigured
  // start — wrong sortie, unexpected profiles dir — is visible in the log, not downstream.
  logLine("info", "ready", { version: schema.version, profiles: schema.profiles.join(","), port: server.port ?? cfg.port, sortie: cfg.sortie, intervalS: cfg.intervalS, profilesDir: cfg.profilesDir });
  console.log(`open http://${BIND_HOST}:${server.port}/login?t=${token}`);
}

if (import.meta.main) await main();
