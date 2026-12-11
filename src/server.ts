import type { Server, ServerWebSocket, Subprocess } from "bun";
import { timingSafeEqual } from "node:crypto";
import { statSync } from "node:fs";
import { isAbsolute } from "node:path";
import index from "../web/index.html";
import { BIND_HOST, ConfigError, loadConfig, sessionEnv, type Config } from "./config.ts";
import { DESKTOP_SCRIPT, NOVNC_MODULE, NOVNC_ROOT } from "./desktop.ts";
import { launchArgv, LaunchError } from "./launch.ts";
import { copyCount, launchCopies } from "./copies.ts";
import { parseProbe, probeScript } from "./probes.ts";
import { aggregate, journalScript, parseJournal, type RunStats } from "./gauntlet.ts";
import { addPage, addReading, counterSum, ratePerS, render, scrapeScript, type Page, type Reading } from "./metrics.ts";
import { deleteProfile, listProfiles, ProfileError, saveProfile } from "./profiles.ts";
import { parseSchema, SESSION_ID, sortieJSON, type Schema, type SortieResult } from "./sortie.ts";
import { collectorScript, parseInfo, parseSample, splitFrames, toMetrics, type Info, type Metrics, type Sample } from "./stats.ts";
import { tailChars, truncateUtf8 } from "./text.ts";
import { errFields, logLine, Registry, requestId, routeOf, withRequestId } from "./log.ts";

const COOKIE = "sortie_manager";
const TOKEN_BYTES = 32;
/** Restart delay for failed telemetry streams with active watchers. */
const STATS_RETRY_MS = 5_000;
/** Upper bound on one ssh probe; the remote scripts' own curls carry shorter deadlines. */
const SSH_PROBE_TIMEOUT_MS = 60_000;
const STDERR_KEEP = 2048;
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

/** This process's RED and SSH series for `/metrics` (log.ts); kept module-level so tests can read it. */
export const registry = new Registry();

/** One `sortie ssh` spawn that failed to start (binary missing): an answer the page can still show. */
function spawnFail(e: unknown): { out: string; err: string; code: number } {
  return { out: "", err: String(e), code: -1 };
}

type TermData = { kind: "term"; argv: string[]; cwd?: string; cols: number; rows: number; keepOnClose: boolean; proc?: Subprocess };
type StatsData = { kind: "stats"; id: string };
type DesktopData = { kind: "desktop"; id: string; proc?: Subprocess<"pipe", "pipe", "pipe"> };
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
          buf = rest;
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
      logLine("warn", "telemetry stream ended", { id: this.id, exitCode: code, stderr: stderr.trim().split("\n").slice(-3).join("\n").slice(-STDERR_KEEP) || null });
      this.send({ t: "down", message: stderr.trim().split("\n").slice(-3).join("\n") || `telemetry stream exited ${code}`, retryMs: STATS_RETRY_MS });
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
    this.proc?.kill();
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

export function startServer(cfg: Config, schema: Schema, token: string): Server<WSData> {
  const now = cfg.now ?? Date.now;
  const collectors = new Map<string, Collector>();
  const journals = new Map<string, { at: number; answer: Promise<RunStats | { error: string }> }>();

  let sshFree = SSH_PARALLEL;
  const sshWaiting: (() => void)[] = [];
  /** One `sortie ssh ID SCRIPT` run to completion, at most SSH_PARALLEL at a time. Never rejects: a failed spawn or a timeout is a result, so one machine cannot poison a cached fleet answer or strand a semaphore slot. Failures log once here, at warn. */
  async function sshProbe(id: string, script: string): Promise<{ out: string; err: string; code: number }> {
    if (sshFree > 0 && sshWaiting.length === 0) sshFree--;
    else {
      // FIFO: a caller arriving while waiters exist queues behind them instead of stealing a freed slot.
      registry.sshQueued();
      await new Promise<void>((go) => sshWaiting.push(go));
      registry.sshDequeued();
    }
    const started = performance.now();
    registry.sshStart();
    try {
      let proc: Subprocess<"ignore", "pipe", "pipe">;
      try {
        proc = Bun.spawn([cfg.sortie, "ssh", id, script], { stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: SSH_PROBE_TIMEOUT_MS });
      } catch (e) {
        // A missing sortie binary is an answer, not a crash: callers already render a failed probe.
        registry.sshEnd("spawn", (performance.now() - started) / 1000);
        return spawnFail(e);
      }
      const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
      const outcome = code === 0 ? "ok" : `exit_${code}`;
      registry.sshEnd(outcome, (performance.now() - started) / 1000);
      if (code !== 0) logLine("warn", "ssh probe failed", { id, exitCode: code, stderr: err.trim().split("\n").at(-1)?.slice(-500) ?? null });
      return code === -1 ? { out, err: err || `ssh probe for ${id} timed out after ${SSH_PROBE_TIMEOUT_MS} ms`, code } : { out, err, code };
    } catch (e) {
      registry.sshEnd("error", (performance.now() - started) / 1000);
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
  function journal(id: string): Promise<RunStats | { error: string }> {
    const hit = journals.get(id);
    if (hit && now() - hit.at < JOURNAL_TTL_MS) return hit.answer;
    pruneExpired(journals, JOURNAL_TTL_MS);
    const answer = (async () => {
      const { out, err, code } = await sshProbe(id, journalScript(id));
      const stats = parseJournal(out);
      return stats ?? { error: err.trim().split("\n").at(-1) || `journal probe exited ${code}` };
    })();
    const entry = { at: now(), answer };
    journals.set(id, entry);
    // A rejected probe (e.g. sortie missing) must not poison the cache for the whole TTL: evict it so the next ask retries.
    // Evict only this entry: a release/re-probe may already have replaced it with a fresh one.
    void answer.catch(() => {
      if (journals.get(id) === entry) journals.delete(id);
    });
    return answer;
  }
  type Scrape = { ok: true; text: string } | { ok: false; error: string };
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
      const { out, err, code } = await sshProbe(id, scrapeScript(id));
      // Record only if this scrape is still the cached one: a superseded scrape must not write stale readings.
      if (scrapes.get(id)?.answer === answer) {
        const next = addReading(readings.get(id) ?? [], at, code === 0 ? counterSum(out, TOKENS_METRIC, OUTPUT_TOKENS) : null, RATE_KEEP_MS);
        if (next.length) readings.set(id, next);
        else readings.delete(id);
      }
      if (code !== 0) return { ok: false, error: err.trim().split("\n").at(-1) || `metrics scrape exited ${code}` };
      return { ok: true, text: out };
    })();
    const entry = { at, answer };
    scrapes.set(id, entry);
    // As in journal(): never retain a rejection for the TTL, and evict only this entry.
    void answer.catch(() => {
      if (scrapes.get(id) === entry) scrapes.delete(id);
    });
    return answer;
  }

  const liveRate = (id: string) => ratePerS(readings.get(id) ?? [], RATE_SPAN_MS);

  let lsCache: { at: number; answer: Promise<SortieResult> } | null = null;
  function lsCached(): Promise<SortieResult> {
    if (!lsCache || now() - lsCache.at >= LS_TTL_MS) {
      const entry = { at: now(), answer: sortieJSON(cfg, ["ls"]) };
      lsCache = entry;
      // Never retain a rejection (sortie spawn failure) for the TTL: /metrics retries on the next scrape; a failed (nonzero) one retries after the TTL, not per scrape.
      void entry.answer.catch(() => {
        if (lsCache === entry) lsCache = null;
      });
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
    registry.renderInto(self);
    return render(page) + self.join("\n") + (self.length ? "\n" : "");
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
      const output = truncateUtf8(`${out}${err}`.trimEnd().split("\n").slice(-COMPONENTS_LINES).join("\n"), COMPONENTS_BYTES);
      return json({ ok: code === 0, output });
    }
    if (m === "POST" && p.length === 3 && p[0] === "sessions" && p[2] === "kill") {
      const pid = ((await body(req)) as { pid?: unknown }).pid;
      // pid 1 is init; the kernel's ceiling for pid_max is 2^22.
      if (typeof pid !== "number" || !Number.isInteger(pid) || pid < 2 || pid > PID_MAX) return bad(`pid must be an integer from 2 to ${PID_MAX}`);
      const { err, code } = await sshProbe(id, `kill ${pid}`);
      return code === 0 ? json({ ok: true }) : bad(err.trim().split("\n").at(-1) || `kill exited ${code}`, 502);
    }
    if (m === "POST" && p.join("/") === "prune") return fromSortie(await sortieJSON(cfg, ["prune"]));
    if (m === "GET" && p.join("/") === "gauntlet") {
      const ids = (url.searchParams.get("ids") ?? "").split(",").filter(Boolean);
      if (ids.length > MAX_FLEET_IDS || !ids.every((x) => SESSION_ID.test(x))) return bad(`ids must be up to ${MAX_FLEET_IDS} session ids`);
      const [runs] = await Promise.all([Promise.all(ids.map((x) => journal(x))), Promise.all(ids.map((x) => scrape(x)))]);
      const machines: Record<string, (RunStats & { live: number | null }) | { error: string }> = {};
      ids.forEach((x, i) => {
        const r = runs[i] ?? { error: "no answer" };
        machines[x] = "error" in r ? r : { ...r, live: liveRate(x) };
      });
      const rates = ids.map((x) => liveRate(x));
      // A fleet live rate only when every machine has one: a partial sum reads as a slow fleet.
      const live = rates.every((r) => r !== null) ? rates.reduce<number>((a, r) => a + (r ?? 0), 0) : null;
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
      // doctor exits 1 for a failed check and still prints its report.
      return r.ok ? json(r.data) : fromSortie(r);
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

  const server = Bun.serve<WSData>({
    hostname: BIND_HOST,
    port: cfg.port,
    routes: { "/": index },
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
        registry.observeHttp(route, res.status, seconds);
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
      // noVNC is served as its own ES modules: its top-level await breaks inside the page bundle.
      const novnc = NOVNC_MODULE.exec(url.pathname);
      if (novnc && req.method === "GET") {
        const no = denied(req, false);
        if (no) return no;
        const file = Bun.file(`${NOVNC_ROOT}/${novnc[1]}`);
        return (await file.exists()) ? new Response(file, { headers: { "content-type": "text/javascript; charset=utf-8" } }) : bad("not found", 404);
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
          data = { kind: "desktop", id };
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
        if (!allowedHosts.has(req.headers.get("host") ?? "")) return bad("unexpected Host header", 421);
        srv.timeout(req, 0);
        try {
          return finish(new Response(await fleetMetrics(), { headers: { "content-type": "text/plain; version=0.0.4; charset=utf-8", "cache-control": "no-store" } }));
        } catch (e) {
          return fail500("fleet metrics failed", e);
        }
      }
      if (url.pathname.startsWith("/api/")) {
        const no = denied(req, req.method !== "GET");
        if (no) return no;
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
            vnc = Bun.spawn([cfg.sortie, "ssh", d.id, DESKTOP_SCRIPT], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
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
            const last = stderr.trim().split("\n").at(-1) ?? "";
            logLine(code === 0 ? "info" : "warn", "desktop stream ended", { id: d.id, exitCode: code, stderr: last.slice(-500) || null });
            if (ws.readyState === WebSocket.OPEN) ws.close(1011, truncateUtf8(last, CLOSE_REASON_MAX) || "desktop stream ended");
          })();
          return;
        }
        let proc: Subprocess;
        try {
          proc = Bun.spawn([cfg.sortie, ...d.argv], {
            ...(d.cwd !== undefined ? { cwd: d.cwd } : {}),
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
          d.proc.stdin.write(msg);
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
          d.proc?.kill();
          return;
        }
        // attach/logs/shell end with their tab (the remote run keeps going in tmux).
        if (!d.keepOnClose) d.proc?.kill("SIGHUP");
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
