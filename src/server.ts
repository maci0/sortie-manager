import { codepoint } from "../codepoint.ts";
import { defined } from "../defined.ts";
import { isGone } from "../machinestate.ts";
import { CLI_HELP, installGlobalErrorCapture, packageVersion, parseCliArgs, readyFields, screenOf, signInText, usageText } from "./cli.ts";
import { expandSeparator, rawArgv } from "./argv.ts";
import { LocalLaunchBudget } from "./launch-budget.ts";
import { MetricHistory, parseHistoryQuery, verifyHistoryFile } from "./history.ts";
import { readArtifacts } from "./artifacts.ts";
import { nomad, nomadLog } from "./nomad.ts";
import type { Server, ServerWebSocket, Subprocess } from "bun";
import { timingSafeEqual } from "node:crypto";
import { existsSync, statSync, writeSync } from "node:fs";
import http from "node:http";
import { basename, join } from "node:path";
import { isatty } from "node:tty";
import { assetResponse as assetResponseBase, FONT_CC, ifNoneMatchHits, IMMUTABLE_CC, negotiateJson, REVALIDATE_CC, type AssetCache } from "./assets.ts";
import { buildPage, type BuiltPage } from "./page.ts";
import { IS_EMBEDDED, loadEmbeddedAssets } from "./embedded.ts";
import { BIND_HOST, ConfigError, loadConfig, type Config } from "./config.ts";
import { childEnv, scrubOtlpEnv, sessionEnv } from "./childenv.ts";
import { ageOf, bootClock, durationMsOf, monoClock, pastMs, wallClock } from "./clock.ts";
import { DESKTOP_SCRIPT, NOVNC_MODULE, NOVNC_ROOT, viewOnlyFilter } from "./desktop.ts";
import { TERM_STALL_MS, clearTermStall, termStall, wsDesktopSend } from "./desktopws.ts";
import { LOGIN_PAGE, refusedPage } from "./loginpage.ts";
import { existing, launchArgv, PROVIDER_NAME, SESSION_NAME, validateHost } from "./launch.ts";
import { termArgv } from "./termargv.ts";
import { cookieOf, dim, MAX_BODY_BYTES, parseBody as body } from "./httpbody.ts";
import { LaunchError } from "./launcherror.ts";
import { Provisioning, PROVISION_RUNTIME_MS } from "./provisioning.ts";
import { copyCount, detachedArgv, launchCopy } from "./copies.ts";
import { parseProbe, probeScript } from "./probes.ts";
import { redact, redactDeep, redactedHead, redactedTail } from "./redact.ts";
import { awaitExit, drainStderr, endStdin, GROUP_SPAWN, collectOutput, killGroup, pumpStream, writePipe } from "./spawn.ts";
import { everyMs, MAX_TIMER_MS, REAL_TIMERS, type CollectTimers } from "./timers.ts";
import { AgentTraces } from "./agent-telemetry.ts";
import { logQuery, LogSearch } from "./log-search.ts";
import { timelineItems } from "./timeline.ts";
import { aggregate, journalScript, parseJournal, type RunStats } from "./gauntlet.ts";
import { addPage, addReading, counterSum, ratePerS, render, scrapeScript, type Page, type Reading } from "./metrics.ts";
import { deleteProfile, listProfiles, ProfileError, saveProfile } from "./profiles.ts";
import { errnoCode } from "./errno.ts";
import { cleanDoctorReport, cleanLaunchResult, jsonDepth, MAX_JSON_DEPTH, parseSchema, parseSortieError, prunedOrError, sortieJSON, type Schema, type SortieResult } from "./sortie.ts";
import { SESSION_ID } from "./session.ts";
import { PID_MAX } from "./pid.ts";
import { Collector, type StatsData } from "./collector.ts";
import { PaseoTunnels, parsePaseoAgents, parsePaseoProbe, paseoProbe, validPort } from "./paseo.ts";
import { componentsScript } from "./components.ts";
import { headChars, lastLines, replaceLoneSurrogates, tailChars, truncateUtf8, utf8ByteLengthCapped } from "./text.ts";
import { errMessage } from "./error.ts";
import { errFields, logLine } from "./log.ts";
import { requestId, withRequestId } from "./requestid.ts";
import { bindProcessContext, clearProcessContext, enterRequest, ridField, snapshotRequestContext } from "./requestctx.ts";
import { routeOf } from "./route.ts";
import { Registry, type SshKind } from "./registry.ts";
import { DedupLedger, idempotencyKey, validIdempotencyKey } from "./idempotency.ts";

/** The session cookie is `sortie_manager_<port>`: a browser shares cookies between the ports of a host, so under one name two servers sign each other out. The bare name is accepted too, for a script that sends it. */
const COOKIE = "sortie_manager";
const TOKEN_BYTES = 32;
/** Upper bound on one ssh probe; the remote scripts' own curls carry shorter deadlines. */
const SSH_PROBE_TIMEOUT_MS = 60_000;
/** Bound on one components check or update, which downloads two binaries on the machine. The 60 s probe bound would cut off a slow but healthy download; without any bound a hung remote curl would hold the dedup claim and an ssh slot. */
const COMPONENTS_TIMEOUT_MS = 10 * 60_000;
/** Bound on one `sortie pull` call. sortie 0.29 allows up to 15 minutes to fetch the bundle locally, on top of a transfer from the machine that only a stall ends; the 10-minute default of `sortieJSON` would cut off a healthy large pull. */
const PULL_TIMEOUT_MS = 20 * 60_000;
/** Kept output per probe. The scrape script caps its page at 2 MB remotely; a journal's 5,000 tail events are the largest answer. */
const SSH_STDOUT_KEEP_BYTES = 8 * 1024 * 1024;
/** Ceiling for one request's line and headers, past which Bun answers 431: a `/ws/launch` spec at the body cap, plus the 16 KiB Bun allows by default. A socket has no body, so its URL carries the spec, and percent-encoding makes one Japanese or Chinese character nine bytes: under the default a long message could not launch in a terminal. */
const MAX_HEAD_BYTES = MAX_BODY_BYTES + 16 * 1024;
const DEFAULT_COLS = 120;
const DEFAULT_ROWS = 32;
/** Journal cache lifetime. Open pages share one SSH call per machine. */
const JOURNAL_TTL_MS = 45_000;
const MAX_FLEET_IDS = 512;
/** `sortie ssh` probes running at once: a 200-machine fleet asks for 400 per refresh, and each is an SSH handshake. */
const SSH_PARALLEL = 16;
/** Probes queued behind SSH_PARALLEL: a journal and a scrape for each machine of one full `/api/gauntlet` ask. Past this a probe is refused at once instead of queueing without bound: queued probes hold HTTP handlers, and a wedged fleet would pile them up for the server's lifetime. */
const SSH_MAX_WAITING = 2 * MAX_FLEET_IDS;
/** How long a queued probe waits for a free ssh slot before it is refused like one that finds the queue full. The queue is FIFO: behind a full queue of probes that each run to the 60 s bound, a waiter would hold its HTTP handler for an hour. */
const SSH_WAIT_TIMEOUT_MS = 60_000;
/** Answer of a refused probe. Not `spawn`: nothing is wrong with the sortie binary. */
const SSH_REFUSED = { out: "", err: "too many SSH reads at once, try again", code: -1 } as const;
/** Output tail shown for non-interactive component updates. */
const COMPONENTS_LINES = 20;
const COMPONENTS_BYTES = 4096;
/** Per-machine gauntlet metrics cache lifetime. The UI and Prometheus scrapes of /metrics share SSH calls. */
const SCRAPE_TTL_MS = 10_000;
/** `sortie ls` is reused this long: neither a scrape of /metrics nor each open page may probe the whole fleet every time. */
const LS_TTL_MS = 15_000;
/** Minimum interval between scrapes for live tok/s. */
const RATE_SPAN_MS = 60_000;
/** Token readings older than this are dropped. */
const RATE_KEEP_MS = 10 * 60_000;
const TOKENS_METRIC = "gauntlet_tokens_total";
/** Count output only. It already includes thinking tokens. */
const OUTPUT_TOKENS = { gauntlet_token_type: "output" };
/** Launch dedup window: a retry of one logical launch (lost response, double-click) replays within it; longer than any client retry horizon here. */
const LAUNCH_DEDUP_TTL_MS = 10 * 60_000;
const LAUNCH_DEDUP_MAX = 512;
/** Component-update window: a keyed retry of one logical update replays within it; overlapping unkeyed updates coalesce, a later call runs again. */
const COMPONENTS_DEDUP_TTL_MS = 10 * 60_000;
const COMPONENTS_DEDUP_MAX = 1024;
/** Dedup window of release, pull, prune, kill and the profile writes: a keyed retry replays within it; overlapping unkeyed calls coalesce. */
const FLEET_ACTION_DEDUP_TTL_MS = 10 * 60_000;
const FLEET_ACTION_DEDUP_MAX = 512;
/** Nomad-action dedup window: a keyed retry of one logical run/stop replays within it; overlapping unkeyed run/stop of one job coalesce. */
const NOMAD_DEDUP_TTL_MS = 10 * 60_000;
const NOMAD_DEDUP_MAX = 512;
/**
 * Streaming spawns alive at once (`/ws/term`, `/ws/desktop`, one collector stream
 * per watched machine): each is a `sortie` process plus its fds pinned for the
 * socket's life, so the count is bounded here instead of by however many sockets
 * a client opens. Refused at once past the cap, never queued: a queued socket
 * holds its upgrade and a wedged fleet would pile them up.
 */
const STREAMING_MAX = 256;
/**
 * How long a component update's local client may run after its socket closes, the bound the same
 * work gets over HTTP; a launch gets `PROVISION_RUNTIME_MS` there and here. Past it the client is
 * wedged, holding its pty and streaming slot with no socket left to end it.
 */
const ORPHAN_MS = 10 * 60_000;
/** The longest a terminal's socket stays open after its exit code for a page that has sent nothing yet (`sendExit`). */
const EXIT_CLOSE_MS = 2_000;

/**
 * Document policy for one server: same-origin scripts, styles and fonts only, no framing and
 * no objects. `img-src` adds `blob:` for the desktop screenshot download and `data:` for the
 * inline tab icon, neither of which names a network destination. `connect-src` covers fetch
 * and the stats, terminal and desktop sockets, which the page opens only on its own origin. It
 * names the loopback hosts at this server's bound port, never bare `ws:` or `wss:`, so
 * injected or compromised page code cannot send data out over another socket; `'self'` covers
 * fetch but not the `ws://` URLs the page builds from `location.origin`. The page has no
 * inline script or style and no eval path, so `script-src 'self'` holds; three.js compiles
 * shaders via WebGL/WebGPU programs, not JS eval.
 */
function cspFor(port: number): string {
  const wsHosts = `ws://127.0.0.1:${port} ws://localhost:${port}`;
  return `default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' blob: data:; connect-src 'self' ${wsHosts}; worker-src 'self' blob:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'`;
}
/** The shared security headers, scoped to one server's port (its CSP `connect-src`). Per-server state: no module-scope header set names a port. `cross-origin-opener-policy` severs a window.opener link from an opened page; `permissions-policy` denies every feature it names. */
function securityHeaders(port: number): Readonly<Record<string, string>> {
  return {
    "content-security-policy": cspFor(port),
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "referrer-policy": "no-referrer",
    "cross-origin-opener-policy": "same-origin",
    "permissions-policy": permissionsPolicy("()"),
  };
}
/** Every feature is denied. The cockpit page alone passes `(self)`, for its desktop tab's Fullscreen and Send clipboard buttons. */
function permissionsPolicy(desktopTools: "()" | "(self)"): string {
  return `camera=(), microphone=(), geolocation=(), payment=(), usb=(), serial=(), accelerometer=(), gyroscope=(), magnetometer=(), clipboard-read=${desktopTools}, clipboard-write=(), fullscreen=${desktopTools}, screen-wake-lock=()`;
}
/** The login page's own headers: the shared set with its inline-script policy substituted. */
function loginHeaders(port: number): Readonly<Record<string, string>> {
  return {
    ...securityHeaders(port),
    "content-security-policy":
      "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; object-src 'none'",
  };
}
/** Headers for non-document plain responses (/metrics and /healthz). No CSP: neither is a document. */
const PLAIN_SEC_HEADERS: Readonly<Record<string, string>> = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  "permissions-policy": "camera=(), microphone=(), geolocation=(), payment=()",
};

/** Why a probe failed: the last line it wrote. A refusal of sortie itself is JSON there, of which only the message is for people. */
function probeFault(err: string, code: number, what: string): string {
  const line = lastLines(err, 1);
  return (line && redactedTail(parseSortieError(line, code).message, 1000)) || `${what} exited ${code}`;
}

/** The names a browser on this computer reaches the server by. It leaves out port 80. */
export function loopbackHosts(port: number): Set<string> {
  const names = [BIND_HOST, "localhost", "[::1]"];
  return new Set([...names.map((h) => `${h}:${port}`), ...(port === 80 ? names : [])]);
}

type TermData = { kind: "term"; provisionSlot?: () => void; argv: string[]; cwd?: string; cols: number; rows: number; keepOnClose: boolean; idempotencyKey?: string; launchScopeKey?: string; claimToken?: object; coalesceKey?: string | undefined; coalesceToken?: object | undefined; componentsKey?: string; componentsValue?: Promise<string>; proc?: Subprocess; id?: string; orphan?: unknown; claimRefresh?: (() => void) | null; pipeTerm?: boolean; stopStdout?: () => void; stallTimer?: unknown; inputFailed?: boolean; ended?: boolean; heard?: boolean; end?: () => void; endTimer?: ReturnType<typeof setTimeout> | null; refused?: { message: string; status: number } };
type DesktopData = { kind: "desktop"; id: string; viewOnly: boolean; carry: Uint8Array; inputFailed?: boolean; ended?: boolean; proc?: Subprocess<"pipe", "pipe", "pipe">; stopStdout?: () => void; resumeDesktop?: Array<() => void> | undefined };
type WSData = TermData | StatsData | DesktopData;
/** A WebSocket close reason holds at most 123 bytes of UTF-8 (RFC 6455, section 5.5). */
const CLOSE_REASON_MAX = 123;
/** Login throttling: the only credential is a per-start bearer token, so refused sign-ins
 * are capped in a sliding window. While the window is full every sign-in is refused, the
 * right token included: a burst of guesses slows to the window rate, and the operator's own
 * link works again once the window has moved past the burst. On a loopback port with a
 * 256-bit token this is defense in depth. */
const LOGIN_MAX_FAILURES = 10;
const LOGIN_WINDOW_MS = 60_000;
/** OTLP bearer throttling, as for sign-ins (10 failures / 60 s), so nobody can guess the
 * ingest credential at line rate. The refusal is the same 401 as a bad bearer. */
const OTLP_MAX_FAILURES = 10;
const OTLP_WINDOW_MS = 60_000;
/** Session-cookie bound: a stolen cookie stops working a week after this server
 * start even if the process keeps running. The login cookie carries it as `Max-Age`,
 * which counts from sign-in, so the browser may keep the cookie longer than it is good
 * for, never shorter. Expiry is judged server-side (`startedAt` below), never from
 * the cookie's own attributes: a crafted cookie cannot extend itself. */
const SESSION_MAX_MS = 604_800_000;
const SESSION_COOKIE_MAX_AGE_S = SESSION_MAX_MS / 1000;
/** A failed `sortie nomad start`, for the route handler to answer with its own 502. The
 * operator log gets the kind, exit code and message; the page gets a fixed sentence, as a
 * spawn failure would name the configured binary path. */
class ManagedNomadStart extends Error {
  readonly result: Exclude<SortieResult, { ok: true }>;
  constructor(result: Exclude<SortieResult, { ok: true }>) {
    super(`sortie nomad start failed (${result.kind}, exit ${result.exitCode}): ${result.message}`);
    this.name = "ManagedNomadStart";
    this.result = result;
  }
}

/** Digest of a presented credential, compared against the server token's precomputed digest.
 * Hashing first keeps the compare constant-time at every input length: timingSafeEqual
 * needs equal lengths, and a length short-circuit would leak the token length by timing. */
function digestOf(a: string): Uint8Array {
  return new Bun.CryptoHasher("sha256").update(a).digest();
}

function sha256Hex(input: string | Uint8Array): string {
  return new Bun.CryptoHasher("sha256").update(input).digest("hex");
}

/** Dedup hash over one logical launch (`{argv, cwd, count}`): NFC-normalized, so a retry that
 * spells a message, argument or directory in NFD joins the first launch instead of
 * provisioning a second machine. The spawned argv stays byte-verbatim; only this digest folds.
 * The HTTP launches and the /ws/launch terminal both hash through here, so that each
 * recognizes the other's launch. */
function launchHash(argv: string[], cwd: string, count: number): string {
  return sha256Hex(JSON.stringify({ argv: argv.map((a) => a.normalize("NFC")), cwd: cwd.normalize("NFC"), count }));
}

/** Bounded route label for a request target, or "other" when it does not parse. */
function requestRoute(req: Request): string {
  try { return routeOf(new URL(req.url).pathname); } catch { return "other"; }
}

type ManagerServer = Server<WSData> & { stopAll(): void };

export function startServer(cfg: Config, schema: Schema, token: string, regIn?: Registry): ManagerServer {
  // Defense in depth: what keeps the ingest bearer out of a child is the env of every spawn
  // (`childEnv`, for terminals `sessionEnv`), which leaves out every spelling of a
  // `SORTIE_MANAGER_*` name.
  scrubOtlpEnv(process.env);
  // Cache lifetimes, token-rate spans, probe/HTTP durations and uptime all measure elapsed
  // time, so they share this one clock: the default is monotonic (a wall-clock step would
  // stretch a 45 s journal TTL by the step, or void it), and a test drives it instead.
  const now = monoClock(cfg);
  const ts = wallClock(cfg);
  // Session birth, on a clock that also runs while the computer sleeps: the bound above
  // is judged against this stamp, and `ageOf` floors a stepped-back reading at 0.
  const sinceBoot = bootClock(cfg);
  const startedAt = sinceBoot();
  // Every server-scope deadline below (WS stall teardown, orphan grace, idle park,
  // claim heartbeat, provision kill, Paseo readiness) fires off this one queue, so a
  // seeded replay advances simulated time once and settles them all; production omits
  // `cfg.timers` and keeps real timers.
  const timers: CollectTimers = cfg.timers ?? REAL_TIMERS;
  // The runtime clamps a delay past MAX_TIMER_MS, or a negative or non-finite one, to 1 ms, which
  // would kill a healthy `keepOnClose` client at once.
  if (cfg.orphanMs !== undefined && (!Number.isSafeInteger(cfg.orphanMs) || cfg.orphanMs < 0 || cfg.orphanMs > MAX_TIMER_MS)) throw new Error("orphan grace must be a non-negative integer");
  const clearOrphan = (d: TermData): void => {
    if (d.orphan) { timers.clearTimeout(d.orphan as ReturnType<typeof setTimeout>); d.orphan = null; }
  };
  /** Kills a terminal's or desktop's process group for the server's own reasons (tab closed, stall, time limit,
   *  shutdown). Its exit is then an end like any other (`ended`), not a fault of `sortie` or the machine. */
  const endStream = (d: TermData | DesktopData, signal?: "SIGTERM"): void => {
    if (!d.proc) return;
    if (d.proc.exitCode === null) d.ended = true;
    killGroup(d.proc, signal);
  };
  /** Ends a launch or update that outran its time limit. Its exit only reads `ended`, so the limit is named here. */
  const endOverdue = (d: TermData): void => {
    if (d.proc?.exitCode !== null) return;
    logLine("warn", "terminal client stopped at its time limit", { ...ridField(), argv0: d.argv[0] ?? null, ...(d.id ? { id: d.id } : {}) }, undefined, ts);
    endStream(d);
  };
  const streamOutcome = (d: TermData | DesktopData, code: number): "ok" | "ended" | "error" => code === 0 ? "ok" : d.ended ? "ended" : "error";
  const rejectCapped = (kind: "stats" | "desktop" | "terminal", label: string, fields: Record<string, string | number | boolean | null>, close: () => void): void => {
    reg.streamRefused(kind);
    logLine("warn", `${label} stream refused: streaming cap reached`, { ...ridField(), ...fields, live: streamingLive }, undefined, ts);
    close();
  };
  // Set again after the listen call, as are the host and origin allowlists below: a configured port
  // of 0 binds a free one, and a request that names it would get a 421.
  let secHeaders = securityHeaders(cfg.port);
  // Stateless, so one instance serves every reply.
  const encoder = new TextEncoder();
  const encodeJson = (value: unknown): { bytes: Uint8Array; etag: string } => {
    const bytes = encoder.encode(JSON.stringify(value));
    return { bytes, etag: `"${sha256Hex(bytes).slice(0, 16)}"` };
  };
  const opHash = (op: string, fields: Record<string, unknown>): string => sha256Hex(JSON.stringify({ op, ...fields }));
  const applyEncoding = (headers: Headers, body: Uint8Array, encoding: string | null): void => {
    headers.set("vary", "Accept-Encoding");
    if (!encoding) return;
    headers.set("content-encoding", encoding);
    headers.set("content-length", String(body.byteLength));
  };
  // Per-server map from GET 200 JSON Response to its raw bytes so `compressJson()` avoids
  // `res.clone().arrayBuffer()` and response reconstruction when below the floor or uncompressed.
  const jsonBytes = new WeakMap<Response, Uint8Array>();
  const jsonResponseBytes = (bytes: Uint8Array, etag: string, req: Request): Response => {
    const headers = new Headers({ "cache-control": "private, no-cache", etag, vary: "Accept-Encoding", ...secHeaders });
    if (ifNoneMatchHits(req.headers.get("if-none-match"), etag)) return new Response(null, { status: 304, headers });
    headers.set("content-type", "application/json");
    headers.set("content-length", String(bytes.byteLength));
    const res = new Response(bytes as BodyInit, { status: 200, headers });
    jsonBytes.set(res, bytes);
    return res;
  };
  const json = (body: unknown, status = 200, req?: Request): Response => {
    // A 200 to a GET may be stored but is revalidated before each use (private, no-cache and a
    // strong ETag over the uncompressed body): the page's first fetch can then use what its head
    // preloads (/api/meta, /api/sessions), which no-store would discard. Every other reply is
    // no-store: a POST result must never come from a cache.
    if (req && req.method === "GET" && status === 200) {
      const { bytes, etag } = encodeJson(body);
      return jsonResponseBytes(bytes, etag, req);
    }
    return Response.json(body, { status, headers: { "cache-control": "no-store", ...secHeaders } });
  };
  const noStoreJson = (text: string): Response =>
    new Response(text, { headers: { "content-type": "application/json", "cache-control": "no-store", ...secHeaders } });
  const noStoreHtml = (html: string, status = 200): Response =>
    new Response(html, { status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", ...loginHeaders(serverPort) } });
  const negotiatedReply = async (
    req: Request,
    bytes: Uint8Array,
    headers: Headers,
    opts?: { status?: number; preferBrotli?: boolean; onError?: (e: unknown) => void },
  ): Promise<Response> => {
    const status = opts?.status ?? 200;
    try {
      const { body, encoding } = await negotiateJson(req, bytes, ts, opts?.preferBrotli ?? false);
      applyEncoding(headers, body, encoding);
      return new Response(body as BodyInit, { status, headers });
    } catch (e) {
      if (!opts?.onError) throw e;
      opts.onError(e);
      return new Response(bytes as BodyInit, { status, headers });
    }
  };
  async function guardedRoute<V>(
    ledger: DedupLedger<V>,
    req: Request,
    scopeKey: string,
    hash: string,
    run: () => Promise<V>,
    label: string,
    opts?: { key?: string | null; mismatch?: string; forgetWhen?: (v: V) => boolean; after?: () => void },
  ): Promise<{ ok: true; value: V } | { ok: false; response: Response }> {
    const key = opts?.key !== undefined ? opts.key : idempotencyKey(req.headers);
    const done = await ledger.guarded(key, scopeKey, hash, run);
    if (done.kind === "mismatch") {
      return { ok: false, response: bad(opts?.mismatch ?? (key ? `a different ${label} already used this idempotency-key` : `${label} already in progress`), 409) };
    }
    if (key && opts?.forgetWhen?.(done.value)) ledger.forget(key, done.value);
    opts?.after?.();
    return { ok: true, value: done.value };
  }
  const fromSortie = (r: SortieResult, req?: Request): Response => {
    // Success data holds remote text that the page shows (ls, status, pull, rm, prune, doctor): a
    // credential sortie printed must not reach the browser.
    if (r.ok) return json(redactDeep(r.data), 200, req);
    // Usage errors are the caller's fault; everything else is sortie or the machine failing. A
    // message holds stderr of sortie or the machine, so it is redacted too. A spawn failure names
    // the configured binary path, a local fact the page does not need: it gets the bare form, and
    // the operator log line keeps the detail.
    const message = r.kind === "spawn" && r.message.startsWith("cannot run ") ? "cannot run sortie" : r.message;
    return json({ error: { kind: r.kind, message: redact(message) } }, r.kind === "usage" ? 400 : 502);
  };
  // Redacted like `fromSortie`: a LaunchError or ProfileError message can repeat a path or value
  // from the caller (`existing()` names the checked path), credentials included.
  const bad = (message: string, status = 400): Response => json({ error: { kind: "usage", message: redact(message) } }, status);
  // Sliding-window failure throttles for /login and OTLP bearer checks; pruned on each check,
  // so neither list ever outgrows its window. A backwards clock reading keeps every failure
  // counted (`ageOf` floors at 0).
  const failureThrottle = (max: number, windowMs: number) => {
    const failures: number[] = [];
    return {
      blocked(t: number): boolean {
        while (failures.length && ageOf(t, defined(failures[0])) >= windowMs) failures.shift();
        return failures.length >= max;
      },
      record(t: number): void { failures.push(t); },
      reset(): void { failures.length = 0; },
    };
  };
  const loginThrottle = failureThrottle(LOGIN_MAX_FAILURES, LOGIN_WINDOW_MS);
  const otlpThrottle = failureThrottle(OTLP_MAX_FAILURES, OTLP_WINDOW_MS);
  // Compresses a GET reply in the best encoding the client accepts (`negotiateJson`, assets.ts).
  // Every /api reply passes here, so each polled list (sessions, gauntlet, history, logs) shrinks
  // without its route asking. Replies to other methods stay as they are: their bodies are small and
  // already acted on. A GET body carries Vary even when it goes out uncompressed (no accepted
  // encoding, below the floor, codec failure), so a shared cache keys it by encoding either way.
  const compressJson = async (req: Request, res: Response, rid?: string): Promise<Response> => {
    if (req.method !== "GET" || res.status === 304) return res;
    const ct = res.headers.get("content-type") ?? "";
    if (!ct.includes("application/json") && !ct.includes("text/")) return res;
    try {
      const hasVary = res.headers.get("vary") === "Accept-Encoding";
      const raw = jsonBytes.get(res);
      if (raw && raw.byteLength < 1024 && hasVary) return res;
      if (!raw && hasVary) {
        const lenHeader = res.headers.get("content-length");
        if (lenHeader !== null) {
          const n = Number(lenHeader);
          if (Number.isFinite(n) && n < 1024) return res;
        }
      }
      const bytes = raw ?? new Uint8Array(await res.clone().arrayBuffer());
      const { body, encoding } = await negotiateJson(req, bytes, ts);
      if (!encoding && hasVary) return res;
      const headers = new Headers(res.headers);
      applyEncoding(headers, body, encoding);
      return new Response(body as BodyInit, { status: res.status, headers });
    } catch (e) {
      // The uncompressed reply is still correct, but a broken codec must leave a trace.
      logLine("warn", "response compression failed, serving identity", { ...(rid ? { rid } : {}), route: requestRoute(req), ...errFields(e) }, undefined, ts);
      return res;
    }
  };
  const tokenDigest = digestOf(token);
  // The ingest bearer submits traces and never opens cockpit reads or controls, so it has a digest
  // of its own.
  const otlpDigest = cfg.otlpToken ? digestOf(cfg.otlpToken) : null;
  const logSearch = new LogSearch();
  const reg = regIn ?? new Registry(now);
  // A registry passed in without a clock of its own reads this server's, so that `cfg.now` advances
  // its uptime too.
  reg.bindClock(now);
  // For work outside any request (stream callbacks, timers, uncaught errors): its sortie counts and
  // failure lines go to this server's registry and log ring (`requestctx.ts`). Cleared in `stopAll`
  // below.
  bindProcessContext(reg, logSearch.append, ts);
  const assetCache: AssetCache = new Map();
  const collectors = new Map<string, Collector>();
  const idle = new Map<Collector, ReturnType<typeof setTimeout>>();
  function unpark(c: Collector) {
    const timer = idle.get(c);
    if (timer) timers.clearTimeout(timer);
    idle.delete(c);
  }
  let history: MetricHistory | undefined;
  let nextHistoryError = 0;
  const historySubscriber = {};
  const provisioning = new Provisioning(4, undefined, now, cfg.jobId, ts, cfg.timers);
  const launchBudget = new LocalLaunchBudget(ts);
  const clearEndTimer = (d: TermData): void => {
    if (d.endTimer) { timers.clearTimeout(d.endTimer); d.endTimer = null; }
  };
  /** Sends a terminal its exit code and closes its socket. Firefox drops every frame it gets together with the close while it
   *  is still opening the socket, so the page would lose both the output and the code of a program that ends at once. The page sends
   *  its size when the socket opens: the close waits for that. */
  const sendExit = (ws: ServerWebSocket<WSData>, d: TermData, code: number, close: number, reason: string): void => {
    ws.send(JSON.stringify({ t: "exit", code }));
    clearEndTimer(d);
    d.end = () => {
      clearEndTimer(d);
      if (ws.readyState === WebSocket.OPEN) ws.close(close, reason);
    };
    if (d.heard) d.end();
    else d.endTimer = timers.setTimeout(d.end, EXIT_CLOSE_MS);
  };
  /** Ends a terminal that never ran with the reason. `held`: another run has the claim, so there is no exit
   *  frame, which would make the page drop the submit key that keeps its retry from launching twice. */
  const refuseTerm = (ws: ServerWebSocket<WSData>, d: TermData, message: string, close: number, held = false): void => {
    if (ws.readyState !== WebSocket.OPEN) return;
    const reason = truncateUtf8(message, CLOSE_REASON_MAX);
    if (held) { ws.close(close, reason); return; }
    ws.send(encoder.encode(message));
    sendExit(ws, d, 2, close, reason);
  };
  /** Ends the `sortie` calls that only read when the server stops: in a group of their own, they would outlive it with nothing to time them out. */
  const stopping = new AbortController();
  const readSortie = (args: string[], opts: { cwd?: string; timeoutMs?: number; maxBytes?: number; logFailure?: boolean } = {}): Promise<SortieResult> => {
    const { cwd, ...rest } = opts;
    return sortieJSON(cfg, args, cwd, { logFailure: true, signal: stopping.signal, ...rest });
  };
  /** Launches of a spec that wait for the machine budget. The same launch sent again waits here, then joins the job. */
  const admitting = new Map<string, Promise<void>>();
  const reserveLaunch = async (count: number) => {
    if (cfg.launchLimits?.maxMachines === undefined) return { release: () => {} };
    return launchBudget.reserve(count, cfg.launchLimits.maxMachines, async () => {
      // `readSortie` has logged the failure; a second line here would make one outage read as two.
      const r = await readSortie(["info"], { timeoutMs: 5_000, maxBytes: 8192 });
      if (!r.ok) return null;
      // sortie 0.33.1 and later counts the records it can read and warns about the rest; each of those can be a machine.
      if (r.warnings) throw new Error(r.warnings.join("; "));
      const sessions = (r.data as { sessions?: unknown } | null)?.sessions;
      return typeof sessions === "number" && Number.isSafeInteger(sessions) && sessions >= 0 ? sessions : null;
    });
  };
  const componentUpdates = new DedupLedger<string>(COMPONENTS_DEDUP_TTL_MS, COMPONENTS_DEDUP_MAX, now);
  // Release, pull and prune here, kill below: a keyed retry replays, an unkeyed duplicate joins
  // only while the first call runs.
  const fleetActions = new DedupLedger<SortieResult>(FLEET_ACTION_DEDUP_TTL_MS, FLEET_ACTION_DEDUP_MAX, now);
  const killActions = new DedupLedger<{ ok: true } | { ok: false; message: string }>(FLEET_ACTION_DEDUP_TTL_MS, FLEET_ACTION_DEDUP_MAX, now);
  // Profile writes: a keyed PUT/DELETE retry replays its settled outcome (a lost
  // response must not re-trash the prior script or resurrect a deleted profile by
  // replaying an earlier PUT); unkeyed duplicates coalesce only in flight.
  const profileActions = new DedupLedger<string>(FLEET_ACTION_DEDUP_TTL_MS, FLEET_ACTION_DEDUP_MAX, now);
  const nomadActions = new DedupLedger<Awaited<ReturnType<typeof nomad>>>(NOMAD_DEDUP_TTL_MS, NOMAD_DEDUP_MAX, now);
  // One `sortie nomad start` for every run and stop submitted while it runs, whatever their jobs. A
  // finished start is spent, so the next submit checks again that the server is up. A replay from
  // `nomadActions` never gets here, and a failed start gives each submit that waited for it the 502
  // below.
  const nomadStarts = new DedupLedger<SortieResult>(NOMAD_DEDUP_TTL_MS, NOMAD_DEDUP_MAX, now);
  // Terminal launches claim here instead of in the provisioning queue: their result is a live
  // stream, not a JSON body that could be replayed, so the two transports keep separate key spaces.
  // Each peeks at the other's hashes in flight (the launch guards below), so one launch that
  // arrives on both at once provisions one machine.
  const wsLaunches = new DedupLedger<string>(LAUNCH_DEDUP_TTL_MS, LAUNCH_DEDUP_MAX, now);
  const drainWsClaims = (d: TermData, code?: number): void => {
    if (code === undefined) d.provisionSlot?.();
    const releaseLaunchKey = code === undefined || (code > 0 && code < 128) || code === 130;
    if (d.idempotencyKey) {
      if (releaseLaunchKey) wsLaunches.release(d.idempotencyKey, d.claimToken);
      else wsLaunches.refresh(d.idempotencyKey, d.claimToken);
    }
    if (d.launchScopeKey) wsLaunches.release(d.launchScopeKey, d.claimToken);
    if (d.coalesceKey) componentUpdates.release(d.coalesceKey, d.coalesceToken);
    if (d.componentsKey) {
      componentUpdates.release(d.componentsKey, d.coalesceToken);
      if (code === 0 && d.id) {
        componentUpdates.seedReplay(d.componentsKey, `components:${d.id}:update`, JSON.stringify({ ok: true, output: "" }));
      }
    }
  };
  const journals = new Map<string, { at: number; answer: Promise<RunStats | { error: string }> }>();
  /** Live streaming spawns (see STREAMING_MAX): claimed before each spawn, released in the `exited` handler. A socket close only kills the child (or, for `keepOnClose`, arms the orphan grace); the exit that follows does the release. */
  let streamingLive = 0;
  /** Live terminal/desktop procs, so `stopAll` kills them as it stops collectors. */
  const streamProcs = new Set<TermData | DesktopData>();
  /** Running ssh probes, killed by `stopAll` too: their timeouts end with this process. */
  const sshProcs = new Set<Subprocess>();
  // Whether one more stream fits; at the cap it first stops one parked idle collector. It claims
  // nothing: a telemetry collector claims its slot itself when it spawns (`streamSlot`). These
  // functions move the server's cap counter only. The registry's live gauge moves where a process
  // starts and ends (`streamStart`, `streamEnd`).
  const streamRoom = (): boolean => {
    if (streamingLive >= STREAMING_MAX) idle.keys().next().value?.stop();
    return streamingLive < STREAMING_MAX;
  };
  /** Claims a slot. A collector claims again after its construction (`Collector.takeSlot`: a retry timer, a revive after `stop()`), so the check when it was built does not hold the cap. Checked and claimed in one synchronous turn, the count stays exact: the evicted collector's `stop()` releases its slot in that turn too. */
  const streamSlot = (): boolean => {
    if (!streamRoom()) return false;
    streamingLive++;
    return true;
  };
  const streamDone = (): void => {
    streamingLive = Math.max(0, streamingLive - 1);
  };

  let sshFree = SSH_PARALLEL;
  // FIFO waiters behind a head index: `shift()` would move up to SSH_MAX_WAITING entries for each
  // finished probe. The consumed prefix is dropped when it reaches 64 entries or the queue is
  // empty.
  const sshWaiting: (() => void)[] = [];
  let sshHead = 0;
  const sshWaitingCount = (): number => sshWaiting.length - sshHead;
  /** One `sortie ssh ID -- SCRIPT` run to completion, at most SSH_PARALLEL at a time. Never rejects: a failed spawn or a timeout is a result, so one machine cannot poison a cached fleet answer or strand a semaphore slot. Failures log once here, at warn. */
  async function sshProbe(id: string, script: string, kind: SshKind = "probe", input?: string, probeTimeoutMs: number = SSH_PROBE_TIMEOUT_MS): Promise<{ out: string; err: string; code: number; spawn?: boolean }> {
    // Captured here, not re-read per log line: the probe may outlive the wait below.
    const probeRid = ridField();
    if (sshFree > 0 && sshWaitingCount() === 0) sshFree--;
    else if (sshWaitingCount() >= SSH_MAX_WAITING) {
      // Callers show a refusal as a failed probe, and the TTL caches drop failures, so the next ask
      // tries again.
      reg.sshRefused(kind);
      logLine("warn", "ssh probe refused: queue full", { ...probeRid, id, kind, waiting: sshWaitingCount() }, undefined, ts);
      return SSH_REFUSED;
    } else {
      // FIFO: a caller arriving while waiters exist queues behind them instead of stealing a freed slot.
      reg.sshQueued(kind);
      // A waiter that times out leaves the queue before it answers: the `finally` below would
      // otherwise hand it a slot that nobody gives back.
      const timersImpl = timers;
      const granted = await new Promise<boolean>((go) => {
        let settled = false;
        const waiter = () => {
          if (settled) return;
          settled = true;
          if (timer !== undefined) timersImpl.clearTimeout(timer);
          go(true);
        };
        sshWaiting.push(waiter);
        const timer = timersImpl.setTimeout(() => {
          if (settled) return;
          settled = true;
          const at = sshWaiting.indexOf(waiter);
          if (at >= 0) {
            // Entries before `sshHead` are consumed; only a waiter at or after it may be spliced
            // out.
            if (at >= sshHead) sshWaiting.splice(at, 1);
            else sshWaiting[at] = () => {};
          }
          if (sshHead > 0 && sshHead >= sshWaiting.length) { sshWaiting.length = 0; sshHead = 0; }
          go(false);
        }, SSH_WAIT_TIMEOUT_MS);
      });
      reg.sshDequeued(kind);
      if (!granted) {
        reg.sshRefused(kind);
        logLine("warn", "ssh probe refused: queue wait timed out", { ...probeRid, id, kind, waiting: sshWaitingCount() }, undefined, ts);
        return SSH_REFUSED;
      }
    }
    const started = now();
    reg.sshStart(kind);
    try {
      let proc: Subprocess<"ignore" | Blob, "pipe", "pipe">;
      try {
        proc = Bun.spawn([cfg.sortie, "ssh", id, "--", script], { stdin: input === undefined ? "ignore" : new Blob([input]), stdout: "pipe", stderr: "pipe", ...GROUP_SPAWN, env: childEnv(process.env) });
      } catch (e) {
        // A missing sortie binary is a failed probe like any other. This line is its only trace:
        // the caches drop the answer, and every poll tries again.
        reg.sshEnd("spawn", ageOf(now(), started) / 1000, kind);
        logLine("warn", "ssh probe failed", { ...probeRid, id, kind, exitCode: -1, outcome: "spawn", ...errFields(e) }, undefined, ts);
        // Worded like the spawn errors of `sortieJSON`, without the detail, which repeats the
        // configured binary path. `spawn` lets a caller tell a missing binary from a machine that
        // is down (/api/gauntlet).
        return { out: "", err: "cannot run sortie", code: -1, spawn: true };
      }
      sshProcs.add(proc);
      const { out, err, code, timedOut } = await collectOutput(proc, { timeoutMs: probeTimeoutMs, maxBytes: SSH_STDOUT_KEEP_BYTES, ...(cfg.timers ? { timers: cfg.timers } : {}) }).finally(() => sshProcs.delete(proc));
      const outcome = timedOut ? "timeout" : code === 0 ? "ok" : `exit_${code}`;
      const secs = ageOf(now(), started) / 1000;
      reg.sshEnd(outcome, secs, kind);
      if (timedOut || code !== 0) logLine("warn", "ssh probe failed", { ...probeRid, id, kind, exitCode: code, outcome, durationMs: durationMsOf(now(), started), stderr: redactedTail(lastLines(err, 1), 500) || null }, undefined, ts);
      return timedOut ? { out, err: err || `ssh probe for ${id} timed out after ${probeTimeoutMs} ms`, code: -1 } : { out, err, code };
    } catch (e) {
      const secs = ageOf(now(), started) / 1000;
      reg.sshEnd("error", secs, kind);
      logLine("warn", "ssh probe failed", { ...probeRid, id, kind, exitCode: -1, outcome: "error", durationMs: durationMsOf(now(), started), ...errFields(e) }, undefined, ts);
      return { out: "", err: `ssh probe for ${id} failed: ${errMessage(e)}`, code: -1 };
    } finally {
      // Hand the slot straight to the next waiter.
      const next = sshHead < sshWaiting.length ? sshWaiting[sshHead++] : undefined;
      if (sshHead > 0 && sshHead === sshWaiting.length) { sshWaiting.length = 0; sshHead = 0; }
      else if (sshHead >= 64) { sshWaiting.splice(0, sshHead); sshHead = 0; }
      if (next) next();
      else sshFree++;
    }
  }

  /** Drops expired settled entries, so machines that left the fleet do not accumulate for the server's lifetime. In-flight entries stay: they join concurrent asks. */
  function pruneExpired<K>(cache: Map<K, { at: number; settled?: boolean }>, ttlMs: number): void {
    const t = now();
    for (const [k, v] of cache) {
      if (!v.settled) continue;
      if (pastMs(t, v.at, ttlMs)) cache.delete(k);
    }
    // More than MAX_FLEET_IDS machines asked about within one TTL: the oldest settled entries go.
    if (cache.size > MAX_FLEET_IDS) {
      let excess = cache.size - MAX_FLEET_IDS;
      for (const [k, v] of cache) {
        if (excess <= 0) break;
        if (v.settled) { cache.delete(k); excess--; }
      }
    }
  }

  /**
   * TTL cache shared by journal, scrape and ls: concurrent and recent asks share one promise. A
   * settled answer that `evict` matches drops its own entry at once, so the next ask probes again.
   * A failure it does not match (every `ls` error but a spawn failure) stays for the TTL, so a
   * broken remote cannot turn every ask into a fresh probe. `current()` in `make` is false once
   * this entry was superseded.
   */
  function ttlCached<V>(
    cache: Map<string, { at: number; answer: Promise<V>; settled?: boolean }>,
    key: string,
    ttlMs: number,
    make: (current: () => boolean) => Promise<V>,
    evict: (v: V) => boolean,
  ): Promise<V> {
    const hit = cache.get(key);
    // An unsettled entry is joined even past its TTL: a scrape is kept for 10 s, but its probe may
    // take 60 s.
    if (hit && (!pastMs(now(), hit.at, ttlMs) || !hit.settled)) return hit.answer;
    pruneExpired(cache, ttlMs);
    // The key is claimed before make() runs, so an ask made during its synchronous part joins this
    // entry. Such a joiner holds `deferred`, which the chain below settles.
    let settleEntry!: (v: V) => void;
    let failEntry!: (e: unknown) => void;
    const deferred = new Promise<V>((resolve, reject) => {
      settleEntry = resolve;
      failEntry = reject;
    });
    // A rejected probe leaves a trace even when nobody awaits it. `deferred` and the chain below
    // reject with the same error, so `orphanLogged` keeps it to one line per probe.
    let orphanLogged = false;
    const logOrphan = (e: unknown): void => {
      if (orphanLogged) return;
      orphanLogged = true;
      logLine("warn", "cached probe failed", { key, ...errFields(e) }, undefined, ts);
    };
    void deferred.catch(logOrphan);
    const entry: { at: number; answer: Promise<V>; settled?: boolean } = { at: now(), answer: deferred };
    const current = () => cache.get(key) === entry;
    cache.set(key, entry);
    // The TTL runs from the start of the probe (`entry.at`): callers space their probes by it, and
    // counted from the end it would let a slow probe stretch the spacing past the span the token
    // rate is measured over.
    const chained = make(current).then(
      (v) => {
        entry.settled = true;
        if (evict(v) && current()) cache.delete(key);
        return v;
      },
      (e: unknown) => {
        entry.settled = true;
        if (current()) cache.delete(key);
        throw e;
      },
    );
    // Settles `deferred` for a joiner that already holds it; every later one gets the chain itself.
    void chained.catch(logOrphan);
    void chained.then(settleEntry, failEntry);
    entry.answer = chained;
    return entry.answer;
  }

  /** One machine's gauntlet journal stats; concurrent and recent asks share one SSH call. */
  function journal(id: string): Promise<RunStats | { error: string; spawn?: boolean }> {
    return ttlCached(journals, id, JOURNAL_TTL_MS, async () => {
      const { out, err, code, spawn } = await sshProbe(id, journalScript(id), "journal");
      const stats = parseJournal(out);
      if (stats) return stats;
      const error = probeFault(err, code, "journal probe");
      return spawn ? { error, spawn: true } : { error };
    }, (r) => "error" in r);
  }
  type Scrape = { ok: true; text: string } | { ok: false; error: string; spawn?: boolean };
  const agentTraces = new AgentTraces();
  const scrapes = new Map<string, { at: number; answer: Promise<Scrape> }>();
  /** Output tokens per machine at each scrape, oldest first. */
  const readings = new Map<string, Reading[]>();

  /** One machine's gauntlet Prometheus page over `sortie ssh`; concurrent and recent asks share one call. */
  function scrape(id: string): Promise<Scrape> {
    return ttlCached(scrapes, id, SCRAPE_TTL_MS, async (current) => {
      const at = now();
      // MAX_FLEET_IDS is a hard cap: past it, readings outside the keep window go first, then those
      // of the machines not read for the longest. The sweep costs O(fleet), so it
      // runs only past the cap.
      if (readings.size > MAX_FLEET_IDS) {
        for (const [rid, r] of readings) {
          if (readings.size <= MAX_FLEET_IDS) break;
          if (!r.length || at - defined(r.at(-1)).at >= RATE_KEEP_MS) readings.delete(rid);
        }
        for (const rid of readings.keys()) {
          if (readings.size <= MAX_FLEET_IDS) break;
          readings.delete(rid);
        }
      }
      const { out, err, code, spawn } = await sshProbe(id, scrapeScript(id), "scrape");
      // Record only if this scrape is still the cached one: a superseded scrape must not write
      // stale readings. The reading is stamped when the probe answered: the counter was read during
      // the probe, after any wait in the queue, and ratePerS divides its gain by the span between
      // stamps. Stamped at the start, that span would be off by the wait and the probe, up to 60 s
      // each against a span of 60 s.
      if (current()) {
        const next = addReading(readings.get(id) ?? [], now(), code === 0 ? counterSum(out, TOKENS_METRIC, OUTPUT_TOKENS) : null, RATE_KEEP_MS);
        readings.delete(id); // so that `set` puts it at the end: the sweep above goes by that order
        if (next.length) readings.set(id, next);
      }
      if (code !== 0) {
        const error = probeFault(err, code, "metrics scrape");
        return spawn ? { ok: false, error, spawn: true } : { ok: false, error };
      }
      return { ok: true, text: out };
    }, (r) => !r.ok);
  }

  const liveRate = (id: string) => ratePerS(readings.get(id) ?? [], RATE_SPAN_MS);

  // Concurrent dashboards and machine details share only identical in-flight reads.
  const pendingProbes = new Map<string, ReturnType<typeof sshProbe>>();
  function profileProbe(id: string, script: string, paseo = false) {
    const key = `${id}:${script}`;
    const hit = pendingProbes.get(key);
    if (hit) return hit;
    // Only its own entry: by now a successor may hold the key.
    const request = sshProbe(id, script, paseo ? "paseo" : "probe")
      .finally(() => { if (pendingProbes.get(key) === request) pendingProbes.delete(key); });
    pendingProbes.set(key, request);
    return request;
  }

  const paseoTunnels = new PaseoTunnels(cfg.sortie, undefined, ts, timers);
  const readPaseo = async (id: string) => {
    const r = await sshProbe(id, paseoProbe(id), "paseo");
    const info = r.code === 0 ? parsePaseoProbe(r.out) : null;
    // The caller answers every failure with the same 502. `sshProbe` has logged a probe that
    // failed; an answer that does not parse is logged here.
    if (r.code === 0 && !info) {
      logLine("warn", "paseo tunnel probe unparseable", { ...ridField(), id, exitCode: r.code, stdoutTail: redactedTail(r.out, 500) || null }, undefined, ts);
    }
    return info;
  };

  /** What the last readable `ls` warned about: a warning that stays is logged once, not on every poll. */
  let lsWarned: string[] = [];
  /** `sortie port` reconnects forever, so each listing ends the forwards of sessions pruned here or removed elsewhere. `ls` skips a session file it cannot read and still succeeds: a missing row counts only once `status` answers `not_found`. */
  async function lsFresh(): Promise<SortieResult> {
    const forwards = paseoTunnels.ids();
    const r = await readSortie(["ls"]);
    if (!r.ok) return r;
    const rows = (r.data as { items?: { id?: unknown }[] } | null)?.items;
    if (!Array.isArray(rows)) return r;
    const listed = new Set(rows.map((row) => row?.id));
    await Promise.all(forwards.filter((id) => !listed.has(id)).map(async (id) => {
      const s = await readSortie(["status", "--", id], { logFailure: false });
      if (!s.ok && s.kind === "not_found") paseoTunnels.stop(id);
    }));
    // `<id>: machine status unknown: …` of a listed machine can differ on every poll, and its page shows it.
    const warnings = r.warnings?.filter((w) => !listed.has(w.slice(0, w.indexOf(": ")))) ?? [];
    for (const warning of warnings) if (!lsWarned.includes(warning)) logLine("warn", "sortie ls warning", { ...ridField(), warning }, undefined, ts);
    lsWarned = warnings;
    return { ok: true, data: r.data, ...(warnings.length ? { warnings } : {}) };
  }

  const lsCache = new Map<string, { at: number; answer: Promise<SortieResult> }>();
  // Cached redacted/encoded `GET /api/sessions` payload keyed by the settled `ls` result identity.
  // Lives inside `startServer` and stores immutable bytes so callers cannot mutate it.
  let sessionsMemo: { source: SortieResult & { ok: true }; data: unknown; warnings: string[] | undefined; bytes: Uint8Array; etag: string } | null = null;
  function lsCached(): Promise<SortieResult> {
    // Was this ask served from an already-settled cache entry? Captured synchronously, before ttlCached can settle a fresh probe under this same call.
    const replay = (lsCache.get("ls") as { settled?: boolean } | undefined)?.settled === true;
    let fresh = false; // a settled entry past its TTL is replaced, not replayed
    const answer = ttlCached(lsCache, "ls", LS_TTL_MS, () => { fresh = true; return lsFresh(); }, (r) => !r.ok && r.kind === "spawn");
    // A cached failure is served for LS_TTL_MS without a new probe, so it is logged again under
    // this request's rid, which gives its 502 a cause in the log. `sortieJSON` logged the first
    // one, under the rid that probed. Spawn failures are never cached.
    return answer.then((r) => {
      if (replay && !fresh && !r.ok && r.kind !== "spawn") {
        logLine("warn", "sortie command failed", { ...ridField(), cmd: "ls", kind: r.kind, exitCode: r.exitCode, durationMs: 0, error: redactedTail(r.message, 1000) || null, cached: true }, undefined, ts);
      }
      return r;
    });
  }
  /** A fleet change must show on the next poll, not a TTL later: drop the cached `ls` after any mutating fleet call. */
  const lsBust = (): void => {
    lsCache.delete("ls");
    sessionsMemo = null;
  };

  // Last merged fleet page, reused while its input is the same: `scrape` serves the same text
  // within its TTL, and merging and rendering a 20-machine fleet took about 100 ms of CPU.
  type LsItem = { id: string; backend?: string; profile: string; machine: string; repo: string | null };
  let fleetMemo: { texts: string[]; up: number[]; ids: string[]; repos: string[]; body: string } | null = null;
  // The machine-info series beside it, reused while `ls` serves the same rows (about 2 ms for a
  // 512-machine fleet).
  let inventoryMemo: { fleet: LsItem[]; body: string } | null = null;
  /** Every running gauntlet machine's page, labeled with machine and repo, plus whether each answered. Not the finished ones: a provider may have recycled such a machine, and each scrape would wait for it. Fleet data only: unauthenticated scrapes get `selfMetrics` instead. */
  async function fleetMetrics(): Promise<string> {
    const ls = await lsCached();
    if (!ls.ok) {
      // The kind and exit code of the failed `ls`, cached or fresh, under this request's rid: the
      // /metrics handler logs only the message.
      logLine("warn", "fleet metrics inventory failed", { ...ridField(), cmd: "ls", kind: ls.kind, exitCode: ls.exitCode, error: redactedTail(ls.message, 1000) || null }, undefined, ts);
      throw new Error(`sortie ls: ${ls.message}`);
    }
    const fleet = (ls.data as { items?: LsItem[] }).items ?? [];
    const items = fleet.filter((i) => i.profile === "gauntlet" && i.machine === "running");
    const pages = await Promise.all(items.map((i) => scrape(i.id)));
    // Requests that overlap share one probe, and sshProbe's own line carries only the first one's
    // rid: name each dead machine under this rid too, or its scrape_up 0 has no cause in the log.
    items.forEach((i, n) => {
      const p = pages[n];
      if (p && !p.ok) logLine("warn", "gauntlet scrape probe failed", { ...ridField(), id: i.id, error: p.spawn ? "spawn" : tailChars(p.error, 1000) || null }, undefined, ts);
    });
    const texts = pages.map((p) => (p?.ok ? p.text : ""));
    const up = pages.map((p) => (p?.ok ? 1 : 0));
    const ids = items.map((i) => i.id);
    const repos = items.map((i) => i.repo ?? "");
    const memo = fleetMemo;
    let body: string;
    if (
      memo !== null &&
      memo.texts.length === texts.length &&
      memo.texts.every((t, n) => t === texts[n]) &&
      memo.up.every((u, n) => u === up[n]) &&
      memo.ids.every((id, n) => id === ids[n]) &&
      memo.repos.every((r, n) => r === repos[n])
    ) {
      body = memo.body;
    } else {
      const page: Page = new Map([["sortie_manager_scrape_up", { help: "Whether the machine's gauntlet metrics answered the last scrape.", type: "gauge", samples: [] }]]);
      items.forEach((i, n) => {
        const labels = { machine: i.id, repo: i.repo ?? "" };
        addPage(page, `# TYPE sortie_manager_scrape_up gauge\nsortie_manager_scrape_up ${up[n]}\n`, labels);
        if (up[n]) addPage(page, defined(texts[n]), labels, "sortie_manager_");
      });
      body = render(page);
      fleetMemo = { texts, up, ids, repos, body };
    }
    const self: string[] = [];
    reg.renderInto(self);
    let inventory = inventoryMemo?.fleet === fleet ? inventoryMemo.body : null;
    if (inventory === null) {
      const page: Page = new Map([["sortie_manager_machine_info", { help: "Always 1: one series per machine in the fleet, with its backend, profile and state.", type: "gauge", samples: [] }]]);
      for (const i of fleet) {
        addPage(page, "# TYPE sortie_manager_machine_info gauge\nsortie_manager_machine_info 1\n", {
          machine: i.id, backend: i.backend ?? "unknown", profile: i.profile, state: i.machine,
        });
      }
      inventory = render(page);
      inventoryMemo = { fleet, body: inventory };
    }
    return inventory + body + self.join("\n") + (self.length ? "\n" : "");
  }

  /** This process's own series only (RED and SSH outcomes, registry.ts). No fleet data and no SSH fan-out, so the cookie-free Prometheus scrape can read it. */
  function selfMetrics(): string {
    const self: string[] = [];
    reg.renderInto(self);
    return self.join("\n") + (self.length ? "\n" : "");
  }

  /** True once `SESSION_MAX_MS` has passed since this server started, sleep included, never judged
   * by a cookie attribute. `ageOf` floors a stepped-back clock at 0, so a backward step keeps the
   * session. */
  function sessionExpired(): boolean {
    return ageOf(sinceBoot(), startedAt) >= SESSION_MAX_MS;
  }

  /** True only for a valid, unexpired session cookie (Host/Origin checked separately by the caller). */
  function hasSession(req: Request): boolean {
    if (sessionExpired()) return false;
    const header = req.headers.get("cookie");
    const c = cookieOf(header, `${COOKIE}_${serverPort}`) ?? cookieOf(header, COOKIE);
    return !!c && timingSafeEqual(digestOf(c), tokenDigest);
  }

  async function assetResponse(cache: AssetCache, req: Request, bytes: Uint8Array, contentType: string, cacheControl: string, level: number, key: string, ts?: () => number): Promise<Response> {
    const res = await assetResponseBase(cache, req, bytes, contentType, cacheControl, level, key, ts);
    for (const [k, v] of Object.entries(secHeaders)) res.headers.set(k, v);
    return res;
  }

  /** The fixed login page's bytes, encoded once. */
  const loginBytes = new TextEncoder().encode(LOGIN_PAGE);

  /** The login page in the best encoding the client accepts, br first (4.6 KB of 13 KB, measured 2026-12-25), then zstd and gzip; uncompressed on any failure. */
  function loginPageResponse(req: Request): Promise<Response> {
    const headers = new Headers({ "content-type": "text/html; charset=utf-8", "cache-control": "no-store", vary: "Accept-Encoding", ...loginHeaders(serverPort) });
    return negotiatedReply(req, loginBytes, headers, {
      preferBrotli: true,
      onError: (e) => logLine("warn", "login page compression failed, serving identity", { route: "/login", ...errFields(e) }, undefined, ts),
    });
  }

  /** B612 latin woff2 checked in under web/fonts/ (byte-identical to the pinned @fontsource packages, pinned in tests/release.test.ts); served with `FONT_CC`: an upgrade can change the bytes under a name. */
  const FONTS: Record<string, string> = {
    "/fonts/b612-latin-400-normal.woff2": "b612-latin-400-normal.woff2",
    "/fonts/b612-latin-700-normal.woff2": "b612-latin-700-normal.woff2",
    "/fonts/b612-mono-latin-400-normal.woff2": "b612-mono-latin-400-normal.woff2",
  };
  // Bun rewrites a bundled url() to a hashed asset path; accept those too, by file name.
  // Hashed names look like "b612-latin-400-normal-<hash>.woff2": strip the hash to match.
  const fontByName = new Map(Object.values(FONTS).map((f) => [f, f]));
  const fontBaseOf = (base: string): string | null => {
    if (fontByName.has(base)) return base;
    // One pass: this runs on any path before sign-in, and a `(.+)-` pattern rescans the name at every hyphen.
    const stem = base.slice(0, Math.max(0, base.lastIndexOf("-", base.length - ".woff2".length - 2)));
    return fontByName.has(`${stem}.woff2`) && /^-[A-Za-z0-9_-]+\.woff2$/.test(base.slice(stem.length)) ? `${stem}.woff2` : null;
  };
  // Keyed by the resolved file name, never by the request path: `fontBaseOf` accepts any
  // [A-Za-z0-9_-]+ as the hash, so a client that varies it would fill the cache with copies of
  // three files.
  const fontBytes = new Map<string, Uint8Array>();
  async function fontFile(pathname: string): Promise<Uint8Array | null> {
    const base = pathname.split("/").pop() ?? "";
    const file = fontBaseOf(base) ?? (FONTS[pathname] ? defined(FONTS[pathname]?.split("/").pop()) : null);
    if (!file) return null;
    const cached = fontBytes.get(file);
    if (cached) return cached;
    try {
      const bytes = IS_EMBEDDED
        ? (await loadEmbeddedAssets())?.fonts.get(file)
        : await Bun.file(join(import.meta.dir, "..", "web", "fonts", file)).bytes();
      if (!bytes) throw new Error(`embedded font ${file} missing`);
      fontBytes.set(file, bytes);
      return bytes;
    } catch (e) {
      // A checked-in font missing at runtime is a broken install, not a missing URL: every such 404
      // gets a log line.
      reg.pageFailure("font_file");
      logLine("error", "font file unavailable", { ...ridField(), file, ...errFields(e) }, undefined, ts);
      return null;
    }
  }

  // Static files read once: xterm.css ships with the checkout, noVNC's version is pinned by bun.lock.
  let xtermCss: Uint8Array | null = null;
  let novncVersion: string | null = null;
  // noVNC module bytes by captured module path: the allowlist regex bounds the key set to the
  // package's own modules, and serving from memory avoids an exists()+read() pair per request.
  const novncBytes = new Map<string, Uint8Array>();

  let pageHtmlCache: string | null = null;
  let pageHtmlBytes: Uint8Array | null = null;
  let pageHtmlPromise: Promise<string> | null = null;
  async function pageHtml(): Promise<string> {
    if (pageHtmlCache !== null) return pageHtmlCache;
    // Claimed before the first await, so concurrent first requests share one build and rewrite.
    if (pageHtmlPromise) return pageHtmlPromise;
    const build = (async (): Promise<string> => {
      // Bundle HTML references chunks relatively ("./chunk-x.js"); the page is served at "/", so make them absolute.
      const built = await bundle();
      let html = built.html
        .replaceAll('href="./chunk-', 'href="/chunk-')
        .replaceAll('src="./chunk-', 'src="/chunk-')
        .replaceAll('href="./fonts/', 'href="/fonts/')
        .replaceAll('href="./b612-', 'href="/b612-');
      // Preload hints go in front of the entry's script tag. The entry is hinted at script
      // priority, because the browser otherwise finds it only when it parses that tag, after the
      // CSS and the font preload. The chunks that the first screens need are lazy imports, which it
      // would find only once the entry has run and, for most, the fleet has answered. They are
      // hinted at low priority, which keeps them behind the entry and the CSS. Every name comes
      // from the built files, so a hint cannot name a chunk that is not served.
      const entryChunk = /src="\/(chunk-[A-Za-z0-9_-]+\.js)"/.exec(html)?.[1];
      if (entryChunk) {
        // A lazy chunk is told by text that only it renders. One that is missing or renamed loses
        // its hint and still loads on demand.
        const decoder = new TextDecoder("utf-8"); // explicit like `spawn.ts`: built assets are UTF-8 by construction
        const entryText = decoder.decode(defined(built.assets.get(entryChunk)));
        const lazyTexts = new Map<string, string>();
        for (const lazy of new Set([...entryText.matchAll(/import\("\.\/(chunk-[A-Za-z0-9_-]+\.js)"\)/g)].map((m) => defined(m[1])))) {
          const bytes = built.assets.get(lazy);
          if (bytes) lazyTexts.set(lazy, decoder.decode(bytes));
        }
        const preloadLow = (name: string): string => `<link rel="modulepreload" href="/${name}" fetchpriority="low">`;
        // Sorted in code point order for the tag below: Bun.build fixes no order for its chunks,
        // and two builds must serve the same bytes (tests/release.test.ts). The entry's own hint
        // still comes first.
        const hintNames: string[] = [];
        const hint = (name: string): void => { hintNames.push(name); };
        let insights: [string, string] | undefined;
        // The distribution marks (web/distro.ts) get no hint: 23 KB (9 KB in br) on every load for
        // what only a machine pick reads, and the OS name shows without them.
        for (const [lazy, text] of lazyTexts) {
          // The machine groups (web/lanes.ts), drawn with the first fleet answer.
          if (text.includes("#map-view")) hint(lazy);
          // The telemetry panel (web/telemetry.ts, 10 KB), shown on the first pick.
          if (text.includes("TelemetryHistory") && text.includes("mountTelemetry")) hint(lazy);
          // The desktops wall (web/wall.ts, 2.5 KB): paintDashboard adds it without waiting, after
          // the insights cards. No wall stream connects until "Show desktops" is pressed.
          if (text.includes("wall-screen")) hint(lazy);
          // The Canvas 2D renderer (web/viz/potato.ts, 2.5 KB), which paints first and is the
          // fallback.
          if (text.includes('"Canvas 2D"') && text.includes("PotatoTopology")) hint(lazy);
          // The dashboard (web/insights.ts) is hinted with everything it imports statically, as an
          // import left out would be found a hop later.
          if (!insights && text.includes("Needs attention")) insights = [lazy, text];
        }
        if (insights) {
          const [lazy, text] = insights;
          hint(lazy);
          // Breadth first over the built bytes, `from"./chunk-…"` and side-effect
          // `import"./chunk-…"` edges alike.
          const seen = new Set<string>([entryChunk, ...hintNames]);
          const queue = [lazy];
          while (queue.length) {
            const cur = defined(queue.shift());
            const curText = cur === lazy ? text : lazyTexts.get(cur) ?? (built.assets.has(cur) ? decoder.decode(defined(built.assets.get(cur))) : "");
            for (const dep of new Set([...curText.matchAll(/(?:from|import)"\.\/(chunk-[A-Za-z0-9_-]+\.js)"/g)].map((m) => defined(m[1])))) {
              if (seen.has(dep) || !built.assets.has(dep)) continue;
              seen.add(dep);
              hint(dep);
              queue.push(dep);
            }
          }
        }
        const hints = [...new Set(hintNames)].sort(codepoint).map(preloadLow).join("");
        const tag = `<link rel="modulepreload" href="/${entryChunk}" fetchpriority="high">${hints}`;
        html = html.replace(/<script type="module"[^>]*>/, `${tag}$&`);
      }
      const bytes = new TextEncoder().encode(html);
      pageHtmlBytes = bytes;
      pageHtmlCache = html;
      return html;
    })();
    pageHtmlPromise = build;
    // The next request builds again. No log line here: the `/` route awaits every build and logs
    // its failure through fail500.
    void build.catch(() => {
      if (pageHtmlPromise === build) pageHtmlPromise = null;
    });
    return build;
  }

  let allowedHosts = loopbackHosts(cfg.port);
  let allowedOrigins = new Set([...allowedHosts].map((h) => `http://${h}`));
  // Host names are ASCII case-insensitive (RFC 9110 §4.2, RFC 6454 §7.1) and a client may send them
  // as typed (`LOCALHOST:7777`), so the compare lowercases. Everything else must match exactly, the
  // port included: a trailing dot (`localhost.:7777`), whitespace or any non-loopback host misses
  // the allowlist (421/403).
  const hostAllowed = (h: string | null): boolean => h !== null && allowedHosts.has(h.toLowerCase());
  const originAllowed = (o: string): boolean => allowedOrigins.has(o.toLowerCase());

  /** Whether the browser says another site started this request: `cross-site`, or `same-site` for
   * another origin on the same host. The page's own requests carry `same-origin`, a typed address
   * or a bookmark `none`. Refusing the stamp on every cookie route keeps a foreign page from
   * driving the fleet fan-out or reading a response through a side channel, also on GET and HEAD,
   * where a missing `Origin` is let through. Non-browser clients (curl, the tests) send neither
   * header and pass. */
  function crossSiteFetch(req: Request): boolean {
    const site = req.headers.get("sec-fetch-site");
    if (site === null) return false;
    // Bun lowercases a header's name but not its value, and joins a repeated header with commas, so
    // each element is compared on its own and in lower case.
    return site.split(",").some((v) => {
      const t = v.trim().toLowerCase();
      return t === "cross-site" || t === "same-site";
    });
  }

  function foreignOriginOrSite(req: Request): boolean {
    const origin = req.headers.get("origin");
    return (origin !== null && !originAllowed(origin)) || crossSiteFetch(req);
  }

  /**
   * Loopback Host (DNS rebinding), same-origin for anything that acts, and the session cookie.
   * `acts` routes also refuse a missing `Origin`; every cookie route refuses a
   * *present* foreign `Origin` and a cross-site fetch stamp (see above), so a
   * read the browser initiated cross-site can neither fan out SSH nor be read
   * back, while a non-browser client sending no `Origin` still passes a read.
   * An expired session gets a 401 like a missing one, with its own message.
   */
  function denied(req: Request, acts: boolean): Response | null {
    const deny = (res: Response, reason: string): Response => { logLine("warn", "request denied", { ...ridField(), route: requestRoute(req), reason }, undefined, ts); return res; };
    if (!hostAllowed(req.headers.get("host"))) return deny(bad("unexpected Host header", 421), "bad host");
    if ((acts && req.headers.get("origin") === null) || foreignOriginOrSite(req)) return deny(bad("cross-origin request refused", 403), "bad origin");
    if (!hasSession(req)) return deny(json({ error: { kind: "auth", message: sessionExpired() ? "sign-ins end after 7 days: restart sortie-manager and open the new link it prints" : "open the link sortie-manager printed at startup" } }, 401), "no session");
    return null;
  }

  /** `denied` for a page opened in a tab: the same status, in words instead of JSON. */
  function refusedVisit(req: Request, no: Response): Response {
    if (req.method !== "GET" || req.headers.get("sec-fetch-mode") !== "navigate" || (no.status !== 401 && no.status !== 403)) return no;
    const why = no.status === 403 ? "crossSite" : sessionExpired() ? "sessionOver" : "signedOut";
    return noStoreHtml(refusedPage(why), no.status);
  }

  function statsCollector(id: string): Collector | null {
    const existing = collectors.get(id);
    if (existing) return existing;
    if (!streamRoom()) return null;
    const collector = new Collector(cfg, id, (released) => {
      streamDone();
      unpark(released);
      if (collectors.get(id) === released) collectors.delete(id);
    }, reg, history ? (metrics) => {
      try {
        if (metrics) history?.sample(id, ts(), metrics);
        else history?.disconnect(id, ts());
      } catch (error) {
        if (now() < nextHistoryError) return;
        nextHistoryError = now() + 60000;
        logLine("warn", "telemetry history write failed", { id, ...errFields(error) }, undefined, ts);
      }
    } : undefined, streamSlot);
    collectors.set(id, collector);
    return collector;
  }

  function watchHistory(id: string): void {
    if (!history) return;
    const collector = statsCollector(id);
    if (!collector) return;
    const first = collector.subs.size === 0;
    collector.subs.add(historySubscriber);
    if (first && !idle.has(collector)) collector.start("full");
    else {
      // Parked idle (or an active watch socket): promote to full mode so the history watcher
      // keeps sampling continuously instead of stopping after one brief snapshot.
      unpark(collector);
      collector.resume(true);
    }
  }

  async function api(req: Request, url: URL, rid: string): Promise<Response> {
    // The page percent-encodes the session id or profile name (`encodeURIComponent`) and
    // `url.pathname` stays encoded, so this one segment is decoded, once: `%252F` becomes a literal
    // `%2F`. Route literals stay raw (a `%72elease` verb never matches). A `/` that `%2F` decodes
    // to, and the raw segment kept for a malformed escape (`%zz`), fail the SESSION_ID/PROFILE_NAME
    // gates below.
    const p = url.pathname.split("/").filter(Boolean).slice(1); // after "api"
    if (p[1] !== undefined) {
      try { p[1] = decodeURIComponent(p[1]); } catch { /* raw segment: gates below refuse it */ }
    }
    const route = p.join("/");
    const m = req.method;
    const id = p[1] ?? "";
    if (p[0] === "sessions" && p.length >= 2 && !SESSION_ID.test(id)) return bad("invalid session id");
    if (m === "GET" && route === "logs") {
      const query = logQuery(url.searchParams);
      return query ? json(logSearch.search(query), 200, req) : bad("invalid log search filters");
    }
    if (m === "GET" && p.length === 3 && p[0] === "sessions" && p[2] === "timeline") {
      const result = await readSortie(["history", "--", id]);
      if (!result.ok) return fromSortie(result, req);
      const items = timelineItems(result.data, id);
      if (!items) logLine("warn", "invalid sortie history response", { rid, id }, undefined, ts);
      return items ? json({ items }, 200, req) : bad("invalid sortie history response", 502);
    }
    if (m === "GET" && route === "history" && history) {
      const query = parseHistoryQuery(url.searchParams);
      if (!query) return bad("invalid history filters");
      try { return json(history.read(query, ts(), cfg.intervalS), 200, req); }
      catch (error) {
        logLine("warn", "telemetry history read failed", { rid, ...errFields(error) }, undefined, ts);
        return json({ error: { kind: "history", message: "Telemetry history is unavailable" } }, 503);
      }
    }
    if (m === "GET" && route === "meta") {
      return json({ ...schema, managerVersion: packageVersion(), ...(cfg.launchLimits ? { launchLimits: cfg.launchLimits } : {}), ...(history ? { metricHistory: true } : {}), ...(cfg.nomad ? { nomadJobs: cfg.nomad.jobs.map(j => j.ID) } : {}), intervalS: cfg.intervalS }, 200, req);
    }
    if (route === "nomad" && cfg.nomad && (m === "POST" || m === "GET")) {
      const input = m === "POST" ? await body(req) as { job?: unknown; action?: unknown } | null : null;
      const action = m === "GET" ? "status" : input?.action;
      const job = cfg.nomad.jobs.find(j => j.ID === (m === "GET" ? url.searchParams.get("job") : input?.job));
      if (!job || (action !== "run" && action !== "stop" && !(action === "status" && m === "GET"))) return bad("invalid Nomad job or action");
      const log = m === "GET" && ["allocation", "task", "stream"].some(key => url.searchParams.has(key));
      const target = log ? nomadLog(url.searchParams) : null;
      if (log && !target) return bad("invalid Nomad log selection");
      try {
        if (target === null && action !== "status") {
          // Run and stop write to the cluster: a duplicate (double-click, retry after a lost
          // response) must not register or stop the job twice. A keyed retry replays the accepted
          // evaluation within the window; an unkeyed duplicate joins only while the first runs, so
          // a later deliberate submit or stop runs again. The managed start is inside the guarded
          // run, so a replay does not start the server again; when it fails, it throws and gets its
          // own 502 below.
          const actKey = `nomad:${job.ID}:${action}`;
          const actHash = sha256Hex(JSON.stringify({ op: "nomad", job: job.ID, action }));
          const clientKey = idempotencyKey(req.headers);
          const runAction = async (): Promise<Awaited<ReturnType<typeof nomad>>> => {
            if (cfg.nomad?.managed) {
              const started = await nomadStarts.guarded(null, "nomad-start", "nomad-start", async () => sortieJSON(cfg, ["nomad", "start"], undefined, { logFailure: true }));
              if (started.kind === "mismatch") throw new ManagedNomadStart({ ok: false, kind: "internal", message: "managed nomad start already in progress", exitCode: -1 });
              if (!started.value.ok) throw new ManagedNomadStart(started.value);
            }
            return nomad(defined(cfg.nomad), job, action, new Set<string>(), ts, timers);
          };
          const done = await guardedRoute(nomadActions, req, actKey, actHash, runAction, "Nomad action", {
            key: clientKey,
            mismatch: clientKey ? "a different Nomad action already used this idempotency-key" : "Nomad action already in progress for this job",
            // Null means that no evaluation was registered or stopped: free the key so retries resubmit.
            forgetWhen: (v) => v === null,
          });
          if (!done.ok) return done.response;
          if (done.value === null) return bad("Nomad allocation or task is unavailable", 404);
          return json(done.value, 202);
        }
        const sessions = new Set<string>();
        if (!target) {
          const ls = await lsCached();
          if (ls.ok) {
            const items = (ls.data as { items?: { id: string; profile: string }[] }).items ?? [];
            for (const item of items) if (item.profile === "nomad" && SESSION_ID.test(item.id)) sessions.add(item.id);
          }
        }
        const result = await nomad(cfg.nomad, job, target ?? action, sessions, ts, timers);
        return result === null ? bad("Nomad allocation or task is unavailable", 404) : json(result, 200, m === "GET" ? req : undefined);
      } catch (e) {
        if (e instanceof ManagedNomadStart) {
          logLine("warn", "managed nomad start failed", { rid, job: job.ID, action: action ?? null, cmd: "nomad start", kind: e.result.kind, exitCode: e.result.exitCode, error: redactedTail(e.result.message, 1000) || null }, undefined, ts);
          return bad("Cannot start managed Nomad. Check sortie nomad start and SORTIE_NOMAD_IP.", 502);
        }
        logLine("warn", "nomad request failed", { rid, job: job.ID, action: action ?? null, ...errFields(e) }, undefined, ts);
        if (cfg.nomad.managed && action === "status" && errnoCode(e) === "ECONNREFUSED") return bad("Nomad is offline. Submit a job or launch a worker to start it.", 503);
        return bad("Nomad request failed. Check cluster access and job status before retrying.", 502);
      }
    }
    // A load sample from the page (reportLoadTiming in web/app.ts): it is only logged. The page
    // ignores the 400 for a malformed one, and no field identifies a client.
    if (m === "POST" && route === "perf") {
      const b = (await body(req)) as { ttfb?: unknown; domContentLoaded?: unknown; load?: unknown; transfer?: unknown; encoded?: unknown; decoded?: unknown; type?: unknown; saveData?: unknown };
      const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 3_600_000 ? Math.round(v) : null);
      const ttfb = num(b.ttfb);
      const domContentLoaded = num(b.domContentLoaded);
      const loadMs = num(b.load);
      const transfer = num(b.transfer);
      const encoded = num(b.encoded);
      const decoded = num(b.decoded);
      // `nextHopProtocol` as browsers spell it (HTTP/2 is "h2" or "http/2"), "http" when the page
      // got none, or "cache". Anything else is refused: relabeled "http", it would pass for a
      // measurement of another protocol.
      if (b.type !== "cache" && b.type !== "http" && b.type !== "http/1.1" && b.type !== "http/2" && b.type !== "http/3" && b.type !== "h2" && b.type !== "h3") return bad("perf sample needs a known transfer type");
      const type = b.type;
      const saveData = b.saveData === true;
      // Timings out of order, or a first byte or load at 0, come from a page that had not loaded
      // when it was measured. Averaged in, they would read as a fast load.
      if (ttfb === null || domContentLoaded === null || loadMs === null || ttfb === 0 || loadMs === 0 || domContentLoaded < ttfb || loadMs < domContentLoaded) return bad("perf sample needs ttfb, domContentLoaded and load timings of a loaded page, in that order");
      logLine("debug", "perf sample", { rid, ttfb, domContentLoaded, load: loadMs, transfer, encoded, decoded, type, saveData }, undefined, ts);
      return json({ ok: true });
    }
    if (m === "GET" && p.length === 1 && p[0] === "sessions") {
      const ls = await lsCached();
      if (!ls.ok) return fromSortie(ls, req);
      // `deploy_key` (whether the session holds a deploy key) is read nowhere in web/, so this
      // reply, polled every 15 s, leaves it out. The ls cache and the /metrics fleet reads keep the
      // raw data.
      if (!sessionsMemo || sessionsMemo.source !== ls || sessionsMemo.data !== ls.data || sessionsMemo.warnings !== ls.warnings) {
        const data = ls.data;
        const items = typeof data === "object" && data !== null && Array.isArray((data as { items?: unknown }).items)
          ? (data as { items: Record<string, unknown>[] }).items.map(({ deploy_key: _drop, ...rest }) => rest)
          : undefined;
        const payload = items === undefined ? data : { ...(data as Record<string, unknown>), items, ...(ls.warnings ? { warnings: ls.warnings } : {}) };
        const { bytes, etag } = encodeJson(redactDeep(payload));
        sessionsMemo = { source: ls, data: ls.data, warnings: ls.warnings, bytes, etag };
      }
      return jsonResponseBytes(sessionsMemo.bytes, sessionsMemo.etag, req);
    }
    if (m === "GET" && p.length === 2 && p[0] === "sessions") return fromSortie(await readSortie(["status", "--", id]), req);
    if (m === "GET" && p.length === 3 && p[0] === "sessions" && p[2] === "artifacts") {
      const result = await readArtifacts(id, url.searchParams, (script, input) => sshProbe(id, script, "artifacts", input), ts);
      if ("error" in result) return bad(result.error, result.status);
      if ("bytes" in result) {
        // The last segment of the path `readArtifacts` accepted. In the quoted `filename`, `"`,
        // backslash, control and non-ASCII characters become `_`, so the name cannot end the quoted
        // string, split the header or throw outside Latin-1. `filename*` (RFC 5987) carries the
        // true name for clients that honour it.
        // `headChars` caps the length without cutting a character in half, and
        // `replaceLoneSurrogates` cleans a half that was in the path already: `encodeURIComponent`
        // throws on one, which would turn a legal download into a 500.
        const fileName = replaceLoneSurrogates(headChars((url.searchParams.get("path") ?? "artifact").split("/").pop() ?? "artifact", 100));
        const safeName = fileName.replace(/[^\x20-\x7e]|["\\]/g, "_") || "artifact";
        const extName = encodeURIComponent(fileName || "artifact").replace(/['()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
        return new Response(result.bytes, { headers: {
          ...secHeaders, "cache-control": "no-store", "content-type": "application/octet-stream", "content-disposition": `attachment; filename="${safeName}"; filename*=UTF-8''${extName}`, "content-security-policy": "default-src 'none'",
        } });
      }
      return json(result, 200, req);
    }
    if (p.length === 3 && p[0] === "sessions" && p[2] === "paseo" && (m === "GET" || m === "POST" || m === "DELETE")) {
      // Only a Paseo session ever gets a forward, so a live one stops without the fleet list: `sortie ls` may be failing.
      if (m === "DELETE" && paseoTunnels.ids().includes(id)) {
        paseoTunnels.stop(id);
        return json({ localPort: null });
      }
      const fleet = await lsCached();
      if (!fleet.ok) return fromSortie(fleet);
      const rows = (fleet.data as { items?: { id: string; profile: string; machine: string }[] } | null)?.items;
      const session = Array.isArray(rows) ? rows.find((row) => row?.id === id) : undefined;
      if (session?.profile !== "paseo") return bad("A Paseo session is required", 409);
      if (m === "DELETE") return json({ localPort: null });
      if (m === "GET") {
        const result = !isGone(session.machine) ? await profileProbe(id, paseoProbe(id, true), true) : null;
        const out = result?.out ?? "";
        const split = out.indexOf("\n") + 1;
        const info = parsePaseoProbe(out.slice(0, split));
        // A null version is an answer (daemon absent), but a running machine whose
        // probe ran and answered unparseably is a failure the operator must see.
        if (result && !info) {
          logLine("warn", "paseo probe unparseable", { rid, id, exitCode: result.code,
            detail: result.code === 0 ? "unparseable probe output" : "probe exited non-zero",
            stdoutTail: redactedTail(out.slice(0, split), 500) || null,
            stderr: redactedTail(lastLines(result.err, 1), 500) || null }, undefined, ts);
        }
        // An agents body that does not parse (bad JSON or a row without a string status) answers
        // `agents: null`, as an absent daemon does. Here the daemon answered, so the log names the
        // failure.
        const agents = info && result?.code === 0 ? parsePaseoAgents(out.slice(split)) : null;
        if (info && result?.code === 0 && agents === null) {
          logLine("warn", "paseo agents unparseable", { rid, id, exitCode: result.code,
            stdoutTail: redactedTail(out.slice(split), 500) || null }, undefined, ts);
        }
        return json({ version: info?.version ?? null, localPort: paseoTunnels.port(id), agents }, 200, req);
      }
      if (isGone(session.machine)) return bad("A running Paseo session is required", 409);
      const local = (await body(req) as { localPort?: unknown } | null)?.localPort;
      if (!validPort(local)) return bad("localPort must be an integer from 1 to 65535");
      // A retried start for the forward already live on this port replays without re-probing.
      if (paseoTunnels.port(id) === local) return json({ localPort: local });
      if (!(await paseoTunnels.start(id, local, async () => (await readPaseo(id))?.port ?? null))) {
        logLine("warn", "paseo forward start refused", { rid, id, reason: "forward start failed", localPort: local }, undefined, ts);
        return bad("Could not start the Paseo forward. Check the selected port, running daemon and sortie port support.", 502);
      }
      return json({ localPort: local });
    }
    if (m === "GET" && p.length === 3 && p[0] === "sessions" && p[2] === "probe") {
      const profile = url.searchParams.get("profile") ?? "";
      const script = probeScript(profile, id);
      if (script === null) return json({ cards: [] }, 200, req);
      const { out, err, code } = await profileProbe(id, script);
      if (code !== 0 && !out.includes("@@end")) return json({ error: { kind: "remote", message: redactedTail(err.trim(), 500) || `probe exited ${code}` } }, 502);
      return json({ cards: parseProbe(profile, out) }, 200, req);
    }
    if (m === "GET" && p.length === 3 && p[0] === "sessions" && p[2] === "usage") {
      if (!schema.usage) return bad("sortie on this host does not support usage");
      return fromSortie(await readSortie(["usage", "--", id]));
    }
    if (m === "POST" && p.length === 3 && p[0] === "sessions" && p[2] === "pause") {
      if (!schema.pause) return bad("sortie on this host does not support pause");
      const pauseKey = idempotencyKey(req.headers);
      const pauseHash = `pause:${id}`;
      const done = await guardedRoute(fleetActions, req, pauseHash, pauseHash,
        () => sortieJSON(cfg, ["pause", id], undefined, { logFailure: true }),
        "pause", {
          key: pauseKey,
          mismatch: pauseKey ? "a different pause already used this idempotency-key" : "pause already in progress for this machine",
          forgetWhen: (v) => !v.ok,
          after: lsBust,
        });
      return done.ok ? fromSortie(done.value) : done.response;
    }
    if (m === "POST" && p.length === 3 && p[0] === "sessions" && p[2] === "resume") {
      if (!schema.resume) return bad("sortie on this host does not support resume");
      const resumeKey = idempotencyKey(req.headers);
      const resumeHash = `resume:${id}`;
      const done = await guardedRoute(fleetActions, req, resumeHash, resumeHash,
        () => sortieJSON(cfg, ["resume", id], undefined, { logFailure: true }),
        "resume", {
          key: resumeKey,
          mismatch: resumeKey ? "a different resume already used this idempotency-key" : "resume already in progress for this machine",
          forgetWhen: (v) => !v.ok,
          after: lsBust,
        });
      return done.ok ? fromSortie(done.value) : done.response;
    }
    if (m === "POST" && p.length === 3 && p[0] === "sessions" && p[2] === "recover") {
      if (!schema.recover) return bad("sortie on this host does not support recover");
      const recoverKey = idempotencyKey(req.headers);
      const recoverHash = `recover:${id}`;
      const done = await guardedRoute(fleetActions, req, recoverHash, recoverHash,
        () => sortieJSON(cfg, ["recover", "--", id], undefined, { logFailure: true }),
        "recover", {
          key: recoverKey,
          mismatch: recoverKey ? "a different recover already used this idempotency-key" : "recover already in progress for this machine",
          forgetWhen: (v) => !v.ok,
          after: lsBust,
        });
      return done.ok ? fromSortie(done.value) : done.response;
    }
    if (m === "POST" && p.length === 3 && p[0] === "sessions" && p[2] === "rename") {
      if (!schema.rename) return bad("sortie on this host does not support rename");
      const name = ((await body(req)) as { name?: unknown }).name;
      if (typeof name !== "string" || !SESSION_NAME.test(name) || name.startsWith("bc-")) {
        return bad("name must start with a letter, use up to 63 letters, digits, dots, underscores or hyphens, and not start with bc-");
      }
      const renameKey = idempotencyKey(req.headers);
      const renameHash = opHash("rename", { id, name });
      const done = await guardedRoute(fleetActions, req, `rename:${id}:${renameHash}`, renameHash,
        () => sortieJSON(cfg, ["rename", id, name], undefined, { logFailure: true }),
        "rename", {
          key: renameKey,
          mismatch: renameKey ? "a different rename already used this idempotency-key" : "rename already in progress for this machine",
          forgetWhen: (v) => !v.ok,
          after: lsBust,
        });
      return done.ok ? fromSortie(done.value) : done.response;
    }
    if (m === "POST" && p.length === 3 && p[0] === "sessions" && p[2] === "pull") {
      // Overlapping pulls of one machine (double-click, retry after a lost response) run once: a
      // second `sortie pull` would fetch into the same checkout. A keyed retry also replays after
      // the first settles; a failed pull frees its key.
      const pullKey = idempotencyKey(req.headers);
      const pullHash = `pull:${id}`;
      const done = await guardedRoute(fleetActions, req, pullHash, pullHash,
        () => sortieJSON(cfg, ["pull", "--", id], undefined, { logFailure: true, timeoutMs: PULL_TIMEOUT_MS }),
        "pull", {
          key: pullKey,
          mismatch: pullKey ? "a different pull already used this idempotency-key" : "pull already in progress for this machine",
          forgetWhen: (v) => !v.ok,
          after: lsBust,
        });
      return done.ok ? fromSortie(done.value) : done.response;
    }
    if (m === "POST" && p.length === 3 && p[0] === "sessions" && p[2] === "release") {
      const b = (await body(req)) as { force?: unknown };
      // Release stops a run and deletes its deploy key. A keyed retry replays the outcome: a second
      // `rm` can only fail or race the first. Unkeyed duplicates join only while the first runs,
      // since a later deliberate release is a new operation.
      const runRelease = async () => {
        const watched = collectors.get(id);
        watched?.stop();
        collectors.delete(id);
        // Drop cached probe answers too: a scrape finishing after release must not resurrect readings for a gone machine.
        const dropProbeCaches = () => {
          journals.delete(id);
          scrapes.delete(id);
          readings.delete(id);
        };
        dropProbeCaches();
        const r = await sortieJSON(cfg, ["rm", ...(b.force === true ? ["--force"] : []), "--", id], undefined, { logFailure: true });
        if (r.ok) paseoTunnels.stop(id);
        else {
          // The machine is still there, and its open panes are subscribed to the collector
          // stopped above: give them their stream back. When a pane opened during `rm`
          // already runs a new one, close them instead, so the page offers to reopen.
          if (watched?.subs.size) {
            if (collectors.has(id)) for (const sub of [...watched.subs]) sub.close?.();
            else {
              collectors.set(id, watched);
              watched.start();
            }
          }
          if (cfg.history?.watch.includes(id)) watchHistory(id);
        }
        // During `rm` the cached `ls` still lists the machine, so a poll can have started and
        // cached a fresh probe of it. Drop again: the entry's `current()` then reads false, so a
        // probe still running writes no readings either.
        dropProbeCaches();
        lsBust();
        return r;
      };
      const hash = opHash("release", { id, force: b.force === true });
      const done = await guardedRoute(fleetActions, req, `release:${id}:${hash}`, hash, runRelease, "release", {
        mismatch: "a different release already used this idempotency-key",
        // Free the key on a failed rm so retries re-run; keep successes replayable.
        forgetWhen: (v) => !v.ok,
      });
      return done.ok ? fromSortie(done.value) : done.response;
    }
    if (m === "POST" && p.length === 3 && p[0] === "sessions" && p[2] === "components") {
      const mode = ((await body(req)) as { mode?: unknown }).mode;
      if (mode !== "check" && mode !== "update") return bad('mode must be "check" or "update"');
      const run = async () => {
        const { out, err, code } = await sshProbe(id, componentsScript(id, mode === "check"), "components", undefined, COMPONENTS_TIMEOUT_MS);
        // Bytes, not code units, and never a split character at the cut.
        const output = truncateUtf8(redactedHead(lastLines(`${out}${err}`, COMPONENTS_LINES), COMPONENTS_BYTES), COMPONENTS_BYTES);
        return JSON.stringify({ ok: code === 0, output });
      };
      // An update installs binaries: two overlapping updates of one machine (double-click, bulk +
      // single) must not race the rename, so they run once. A keyed retry replays the settled
      // outcome within the window; a failed update frees its key, so the retry runs again. Unkeyed
      // calls and checks only join a running one.
      const key = mode === "update" ? idempotencyKey(req.headers) : null;
      const hash = `components:${id}:${mode}`;
      const done = await guardedRoute(componentUpdates, req, hash, hash, run, "component update", {
        key,
        // A terminal that runs it has no answer to share.
        mismatch: componentUpdates.peek(hash, hash) || !key ? `a component ${mode} is already running on this machine` : "a different component update already used this idempotency-key",
        forgetWhen: (v) => mode === "update" && (JSON.parse(v) as { ok?: unknown }).ok !== true,
      });
      return done.ok ? noStoreJson(done.value) : done.response;
    }
    if (m === "POST" && p.length === 3 && p[0] === "sessions" && p[2] === "kill") {
      const kb = (await body(req)) as { pid?: unknown; started?: unknown };
      const pid = kb.pid;
      // pid 1 is init; the kernel's ceiling for pid_max is 2^22.
      if (typeof pid !== "number" || !Number.isInteger(pid) || pid < 2 || pid > PID_MAX) return bad(`pid must be an integer from 2 to ${PID_MAX}`);
      // `started` is the pid's /proc starttime (ticks since boot) from the telemetry row the
      // operator clicked: the guard against a recycled pid. A stale click (confirm awaited
      // while telemetry refreshed, a lost response retried) must not SIGTERM a new process
      // that inherited the pid after the named one exited. Absent keeps the pid-only kill.
      const started = kb.started;
      if (started !== undefined && (typeof started !== "number" || !Number.isSafeInteger(started) || started < 0)) return bad("started must be a non-negative integer");
      const killKey = `kill:${id}:${pid}:${started ?? ""}`;
      // Overlapping kills of one pid (double-click) send one SIGTERM. The starttime check and the
      // kill run back to back in one remote shell, without a round trip in between in which the pid
      // could be recycled. The starttime, field 22 of /proc/<pid>/stat, is counted after the
      // parenthesised comm (which may itself hold spaces and parens), as in PID_FILTER: splitting
      // on whitespace would compare another field for such a process.
      // A keyed retry replays a settled success too: once the pid is recycled, only the starttime
      // check would stand between a second kill and the pid's new owner.
      const killRun = async (): Promise<{ ok: true } | { ok: false; message: string }> => {
        const script = started === undefined ? `kill ${pid}` : `s=$(LC_ALL=C awk '{p=$0; sub(/^.*\\) /,"",p); split(p,f," "); print f[20]}' /proc/${pid}/stat 2>/dev/null); [ "$s" = "${started}" ] || { echo "kill: (${pid}) - No such process" >&2; exit 1; }; kill ${pid}`;
        const { err, code } = await sshProbe(id, script, "kill");
        return code === 0 ? { ok: true as const } : { ok: false as const, message: probeFault(err, code, "kill") };
      };
      const clientKillKey = idempotencyKey(req.headers);
      const done = await guardedRoute(killActions, req, killKey, killKey, killRun, "kill", {
        key: clientKillKey,
        mismatch: clientKillKey ? "a different kill already used this idempotency-key" : "kill already in progress for this process",
        forgetWhen: (v) => !v.ok,
      });
      if (!done.ok) return done.response;
      return done.value.ok ? json({ ok: true }) : bad(done.value.message, 502);
    }
    if (m === "POST" && route === "prune") {
      // Overlapping prunes run once; a later deliberate prune runs again. A keyed retry
      // replays the settled outcome (a second `sortie prune` can only forget sessions
      // archived between the two runs); a failed prune frees its key.
      const done = await guardedRoute(fleetActions, req, "op:prune", "op:prune",
        async () => prunedOrError(await sortieJSON(cfg, ["prune", ...(schema.pruneYes ? ["--yes"] : [])], undefined, { logFailure: true })),
        "prune", { forgetWhen: (v) => !v.ok, after: lsBust });
      return done.ok ? fromSortie(done.value) : done.response;
    }
    if (m === "GET" && route === "gauntlet") {
      const requested = (url.searchParams.get("ids") ?? "").split(",").filter(Boolean);
      if (requested.length > MAX_FLEET_IDS || !requested.every((x) => SESSION_ID.test(x))) return bad(`ids must be up to ${MAX_FLEET_IDS} session ids`);
      const ids = [...new Set(requested)];
      const [runs, scrapesForIds] = await Promise.all([Promise.all(ids.map((x) => journal(x))), Promise.all(ids.map((x) => scrape(x)))]);
      // A missing sortie binary is not a per-machine answer: when no probe could spawn, say so as
      // 502, without the configured binary path, which only the log names.
      if (ids.length > 0 && runs.every((r) => "error" in r && r.spawn) && scrapesForIds.every((s) => !s.ok && s.spawn)) {
        return json({ error: { kind: "spawn", message: "cannot run sortie" } }, 502);
      }
      const machines: Record<string, (RunStats & { live: number | null }) | { error: string }> = {};
      const rates = ids.map((x) => liveRate(x));
      ids.forEach((x, i) => {
        const r = runs[i] ?? { error: "no answer" };
        if ("error" in r) {
          // sshProbe's own line carries the rid of the request that started the probe; this one has
          // the rid of each request that shares it.
          logLine("warn", "gauntlet journal probe failed", { rid, id: x, error: "spawn" in r && r.spawn ? "spawn" : tailChars(r.error, 1000) || null }, undefined, ts);
          machines[x] = { error: r.error };
        } else {
          machines[x] = { ...r, live: rates[i] ?? null };
        }
      });
      // A fleet live rate only when every machine has one: a partial sum reads as a slow fleet.
      const liveSum = ids.length && rates.every((r) => r !== null && Number.isFinite(r)) ? rates.reduce<number>((a, r) => a + (r ?? 0), 0) : null;
      // A sum of finite rates can still overflow to Infinity, which JSON renders as null (no rate); clamp like gauntlet.ts.
      const live = liveSum !== null && Number.isFinite(liveSum) ? liveSum : liveSum !== null ? Number.MAX_SAFE_INTEGER : null;
      const traces = agentTraces.summary(ids, now());
      return json({ machines, traces, fleet: { ...aggregate(runs.filter((r): r is RunStats => !("error" in r))), live } }, 200, req);
    }
    if (m === "GET" && route === "doctor") {
      const args = ["doctor"];
      const backendIn = url.searchParams.get("backend");
      let backend: string | undefined;
      if (backendIn) {
        backend = schema.backends.find((b) => b.normalize("NFC") === backendIn.normalize("NFC"));
        if (!backend) return bad("unknown backend");
        args.push(`--backend=${backend}`);
      }
      const hostIn = url.searchParams.get("host");
      if (hostIn) {
        if (backend !== "ssh") return bad("SSH host applies to the ssh backend only");
        args.push(`--host=${validateHost(hostIn)}`);
      }
      const providerIn = url.searchParams.get("provider");
      if (providerIn) {
        if (backend !== "provider") return bad("Provider applies to the provider backend only");
        if (!PROVIDER_NAME.test(providerIn)) return bad("Provider must be lowercase letters, digits and hyphens");
        args.push(`--provider=${providerIn}`);
      }
      const profileIn = url.searchParams.get("profile");
      if (profileIn) {
        const profile = schema.profiles.find((p) => p.normalize("NFC") === profileIn.normalize("NFC"));
        if (!profile) return bad("unknown profile");
        args.push(`--profile=${profile}`);
      }
      const allIn = url.searchParams.get("all");
      if (allIn !== null && allIn !== "" && allIn !== "0" && allIn !== "false") {
        if (allIn !== "1" && allIn !== "true") return bad("all must be 1 or true");
        if (!schema.doctorAll) return bad("sortie on this host does not support doctor --all");
        args.push("--all");
      }
      // Doctor checks the checkout it runs in; without one it checks the server's cwd.
      const dir = existing("Checkout", url.searchParams.get("dir") || undefined, "dir");
      const r = await readSortie(args, dir === undefined ? {} : { cwd: dir });
      // Doctor exits 1 for a failed check and still prints its report; only a report-less failure
      // is an error. A check's message can carry a credential the checker printed, so both exits
      // redact the report: `cleanDoctorReport` cleans lone surrogates and redacts the values,
      // `redactDeep` the keys as well. Doing either twice changes nothing.
      if (r.ok) return json(redactDeep(cleanDoctorReport(r.data)));
      if (r.exitCode === 1 && (r.kind === "check_failed" || r.kind === "error") && r.stdout) {
        try {
          const report: unknown = JSON.parse(r.stdout);
          // The depth limit of `sortieJSON` on the success path: a deeper report would only fail
          // `Response.json` as a 500.
          if (jsonDepth(report) > MAX_JSON_DEPTH) throw new Error(`doctor report nested past ${MAX_JSON_DEPTH} levels`);
          return json(redactDeep(cleanDoctorReport(report)));
        } catch (e) {
          // Falls through to the error envelope; the log says why the printed report was unusable.
          logLine("warn", "doctor report unparseable", { rid, cmd: args[0] ?? null, exitCode: r.exitCode, stdoutTail: redactedTail(r.stdout, 500) || null, ...errFields(e) }, undefined, ts);
        }
      }
      return fromSortie(r);
    }
    if (m === "GET" && route === "recover") {
      if (!schema.recover) return bad("sortie on this host does not support recover");
      return fromSortie(await readSortie(["recover", "--scan"]));
    }
    if (route === "provisioning" && m === "GET") return json({ jobs: provisioning.list() }, 200, req);
    if (p[0] === "provisioning" && p.length === 2 && m === "DELETE") {
      const cancelled = provisioning.cancel(id);
      return cancelled === null ? bad("provisioning job not found", 404) : json({ id, cancelled });
    }
    if (m === "POST" && (route === "launch" || route === "provisioning")) {
      const b = ((await body(req)) ?? {}) as { spec?: unknown; count?: unknown };
      const count = copyCount(b.count);
      const { argv, cwd } = launchArgv(b.spec, schema, { ttlLimit: cfg.launchLimits?.maxTtlSeconds, count });
      const hash = launchHash(argv, cwd, count);
      // The same launch may be waiting for the budget, with no job to join yet: wait for its
      // outcome.
      // Then the guard against a terminal that launches this spec (count 1 only, the shape a
      // terminal launch carries): a running one owns the launch, so this submit is refused instead
      // of provisioning a second machine. No await stands between the claim and the wsLaunches
      // peek, so a terminal that opens during reserveLaunch finds the claim. A terminal's claim
      // ends with its exit, so a later deliberate launch runs again.
      for (let first = admitting.get(hash); first; first = admitting.get(hash)) await first;
      const hashClaim = count === 1 ? provisioning.claimHash(hash, true) : null;
      if (count === 1 && (!hashClaim || wsLaunches.peek(`launch:${hash}`, hash))) { hashClaim?.(); return bad("launch already in progress", 409); }
      let admission: Awaited<ReturnType<typeof reserveLaunch>>;
      const settled = Promise.withResolvers<void>();
      admitting.set(hash, settled.promise);
      try { admission = await reserveLaunch(count); } catch (e) { hashClaim?.(); throw e; } finally {
        // The job below is submitted before a waiting launch runs on: nothing awaits in between.
        admitting.delete(hash);
        settled.resolve();
      }
      const inRequest = snapshotRequestContext();
      const job = provisioning.submit(hash, idempotencyKey(req.headers) ?? undefined, count, (index, signal) => inRequest(async (): Promise<SortieResult> => {
        const result = cleanLaunchResult(await launchCopy(cfg, argv, cwd, index, { signal, timeoutMs: PROVISION_RUNTIME_MS }));
        lsBust();
        if (result.ok) {
          if (result.warnings) logLine("warn", "sortie launch warning", { rid, copy: index, warning: result.warnings.join("; ") }, undefined, ts);
          return result;
        }
        return { ok: false, kind: result.kind, exitCode: result.exitCode, message: tailChars(result.message, 2048) };
      }), "release" in admission, () => {
        // Copy by copy: `sortie info` counts a started one from here on, and the others need no machine.
        if ("release" in admission) admission.release(1);
      }, basename(cwd) || cwd);
      if ("release" in admission) {
        if (job.kind === "ok" && !job.replay) void job.done.then(() => hashClaim?.());
        else { admission.release(); hashClaim?.(); }
      } else { hashClaim?.(); if (job.kind === "budget") { admission.log(); return bad(admission.message, admission.status); } }
      if (job.kind !== "ok") {
        if (job.kind === "mismatch") return bad("a different launch already used this idempotency-key", 409);
        logLine("warn", "provisioning refused", { rid, reason: "queue full" }, undefined, ts);
        return bad("Provisioning queue is full. Try again after queued work finishes or job history expires.", 429);
      }
      if (route === "provisioning") return json({ id: job.id, ...(job.joined ? { joined: true } : {}) }, 202);
      return json({ results: await job.done });
    }
    if (p[0] === "profiles") {
      if (m === "GET" && p.length === 1) return json({ builtin: schema.profiles, custom: await listProfiles(cfg.profilesDir, ts) }, 200, req);
      const name = p[1] ?? "";
      if (m === "PUT" && p.length === 2) {
        const script = ((await body(req)) as { script?: unknown }).script;
        const hash = opHash("profile-put", { name, script: typeof script === "string" ? script : null });
        const done = await guardedRoute(profileActions, req, `profile-put:${name}:${hash}`, hash,
          async () => JSON.stringify(await saveProfile(cfg.profilesDir, name, script, cfg.tmpName, ts)),
          "profile save");
        return done.ok ? noStoreJson(done.value) : done.response;
      }
      if (m === "DELETE" && p.length === 2) {
        const hash = opHash("profile-delete", { name });
        const done = await guardedRoute(profileActions, req, `profile-delete:${name}:${hash}`, hash,
          async () => { await deleteProfile(cfg.profilesDir, name, ts); return JSON.stringify({ deleted: name }); },
          "profile delete");
        return done.ok ? noStoreJson(done.value) : done.response;
      }
    }
    return bad("no such endpoint", 404);
  }

  // The page is built once, in memory, with code splitting: the entry chunk paints, terminals and GPU load on demand.
  // Building is async, so it runs lazily on the first page request and is shared by every later one.
  let bundlePromise: Promise<BuiltPage> | null = null;
  const bundle = (): Promise<BuiltPage> => {
    // A failed build is dropped, so that the next request retries instead of failing until a
    // restart. The drop is identity-checked: a build that fails late must not clear the promise of
    // the retry that replaced it.
    if (!bundlePromise) {
      const buildingPromise: Promise<BuiltPage> = buildPage().catch((e: unknown) => {
        if (bundlePromise === buildingPromise) bundlePromise = null;
        logLine("error", "page bundle failed, next request retries", { route: "/", ...errFields(e) }, undefined, ts);
        throw e;
      });
      bundlePromise = buildingPromise;
    }
    return bundlePromise;
  };
  // Process-wide in Bun, which has no per-server option for it.
  Object.assign(http, { maxHeaderSize: MAX_HEAD_BYTES });
  const server = Bun.serve<WSData>({
    hostname: BIND_HOST,
    port: cfg.port,
    // Bun buffers a body before the handler runs, up to 128 MiB by default, also for a route that
    // never reads it. This caps it at what parseBody accepts (512 KiB).
    maxRequestBodySize: MAX_BODY_BYTES,
    async fetch(req, srv) {
      // Every /api, /metrics and /healthz reply carries x-request-id, and its access and error
      // lines carry the same id (log.ts). WebSockets, the login page and the page's files are
      // counted and logged only when they fail (`finish` below).
      const started = now();
      const suppliedId = req.headers.get("x-request-id") ?? "";
      // An id that contains a credential would be echoed in x-request-id and stored in the log ring
      // (served at /api/logs), so a fresh one is minted, for either credential. `includes`, because
      // padding (`x<token>`) would get past an exact match.
      const rid = suppliedId.includes(token) || (cfg.otlpToken !== undefined && cfg.otlpToken !== "" && suppliedId.includes(cfg.otlpToken))
        ? requestId(new Headers(), cfg.requestId)
        : requestId(req.headers, cfg.requestId);
      let url: URL;
      try {
        url = new URL(req.url);
      } catch {
        // Bun hands a malformed-Host request target through as a bare path, which `new URL`
        // rejects: uncaught, it would reach Bun's stack-trace page (no security headers, internal
        // paths). It is answered like any other bad Host. `enterRequest` has not run yet, so the
        // line names its own rid; it has the method only, never the raw target, which can carry a
        // credential.
        logLine("warn", "request denied", { rid, route: "other", reason: "bad host", method: req.method }, undefined, ts);
        // `finish` does not exist yet, so the reply is counted here: a burst of malformed targets
        // must show on /metrics.
        reg.observeHttp("other", 421, ageOf(now(), started) / 1000);
        return withRequestId(bad("unexpected Host header", 421), rid);
      }
      const route = routeOf(url.pathname);
      // Everything this request starts (`sshProbe`, `sortieJSON`, launch copies) logs its rid and
      // counts on this registry from here on (requestctx.ts).
      enterRequest(rid, reg, route === "/api/logs" ? undefined : logSearch.append, ts);
      const tracked = url.pathname.startsWith("/api/") || url.pathname === "/metrics" || url.pathname === "/healthz";
      // Untracked replies (login, page, `/ws/*`) carry no RED series and no access line, except a
      // failed one: status >= 400 is counted and logged under the request's bounded route, so a
      // burst of refusals shows on /metrics.
      // `finished`: a handler may return a reply that went through `finish` already, which must not
      // count twice.
      let finished = false;
      const finish = ((res: Response | undefined): Response | undefined => {
        if (res === undefined) return undefined;
        if (finished) return res;
        finished = true;
        const seconds = ageOf(now(), started) / 1000;
        const durationMs = Math.round(seconds * 1000);
        if (!tracked) {
          if (res.status >= 400) {
            reg.observeHttp(route, res.status, seconds);
            logLine("warn", "request", { rid, method: req.method, route, status: res.status, durationMs }, undefined, ts);
          }
          return res;
        }
        reg.observeHttp(route, res.status, seconds);
        logLine(res.status >= 500 ? "error" : "info", "request", { rid, method: req.method, route, status: res.status, durationMs }, undefined, ts);
        return withRequestId(res, rid);
      }) as (res: Response | undefined) => Response | undefined;
      const fail500 = (what: string, e: unknown, label = "other"): Response => {
        reg.pageFailure(label);
        logLine("error", what, { rid, method: req.method, route, ...errFields(e) }, undefined, ts);
        return defined(finish(new Response("sortie-manager: unavailable; see its log\n", { status: 503, headers: secHeaders })));
      };
      const failApi500 = (what: string, e: unknown): Response => {
        reg.pageFailure("api_request");
        logLine("error", what, { rid, method: req.method, route, ...errFields(e) }, undefined, ts);
        return defined(finish(json({ error: { kind: "internal", message: "internal error; see the sortie-manager log" } }, 500)));
      };
      // Every path below must answer via a handler: an exception that escapes reaches Bun's
      // stack-trace page (no security headers, internal paths, no log).
      const guarded = async (what: string, run: () => Promise<Response | undefined>, label = "other"): Promise<Response | undefined> => {
        try {
          return await run();
        } catch (e) {
          return fail500(what, e, label);
        }
      };
      const denyHost = (): Response | undefined => {
        if (hostAllowed(req.headers.get("host"))) return undefined;
        logLine("warn", "request denied", { rid, route, reason: "bad host" }, undefined, ts);
        return finish(bad("unexpected Host header", 421));
      };
      if (url.pathname === "/login") {
        const badHost = denyHost();
        if (badHost) return badHost;
        const refuseLogin = (reason: string): Response | undefined => {
          reg.login("refused");
          reg.pageFailure("login_refused");
          logLine("warn", "login refused", { rid, reason }, undefined, ts);
          return finish(bad("wrong or missing token", 401));
        };
        // The printed link carries the token in the fragment, which browsers never send to the
        // server (no query log, no Referer, no proxy line). The login page reads it and posts it
        // back; the POST reply sets the cookie and redirects to /. A query `?t=` is refused
        // outright: it would put the bearer token in server and proxy logs, browser history and
        // Referer headers.
        if (req.method === "POST") {
          if (!originAllowed(req.headers.get("origin") ?? "")) { logLine("warn", "request denied", { rid, route, reason: "bad origin" }, undefined, ts); return finish(bad("cross-origin request refused", 403)); }
          // Throttle first: prune, then refuse while the window is full, with the 401 of a wrong
          // token, so a guesser does not learn that the throttle tripped. Every attempt is counted
          // before `body()` suspends, so concurrent guesses cannot all find room in the window. A
          // success clears it.
          const loginNow = now();
          if (loginThrottle.blocked(loginNow)) return refuseLogin("throttled");
          loginThrottle.record(loginNow);
          // A malformed body is a refused sign-in: the 401 of a wrong token.
          let presented: unknown;
          try {
            presented = ((await body(req)) as { t?: unknown }).t;
          } catch (e) {
            if (e instanceof LaunchError) {
              // Already counted above.
              return refuseLogin("malformed body");
            }
            // The request was aborted or reset while its body was read.
            return fail500("login body read failed", e, "other");
          }
          if (typeof presented !== "string" || !timingSafeEqual(digestOf(presented), tokenDigest)) {
            // The line is what shows a token-guessing burst in the log. The presented value is
            // never logged.
            return refuseLogin("bad token");
          }
          // The session is over: the right token gets the 401 of a wrong one and no new cookie. A
          // restart is the only way to a fresh token.
          if (sessionExpired()) return refuseLogin("expired session");
          loginThrottle.reset();
          reg.login("ok");
          logLine("info", "login accepted", { rid }, undefined, ts);
          return new Response(null, {
            status: 303,
            headers: { location: "/", "set-cookie": `${COOKIE}_${serverPort}=${token}; HttpOnly; SameSite=Strict; Max-Age=${SESSION_COOKIE_MAX_AGE_S}; Path=/`, ...secHeaders },
          });
        }
        if (req.method !== "GET") return finish(bad("no such endpoint", 404));
        // Refused ahead of the throttle, so this line is the only trace of a query-token probe. Its
        // value must not be logged.
        if (url.searchParams.has("t")) return refuseLogin("query token");
        return finish(await loginPageResponse(req));
      }
      const serveAsset = async (
        load: () => Promise<{ bytes: Uint8Array; type: string; cc: string; key: string; label: string } | Response>,
      ): Promise<Response | undefined> => {
        const no = denied(req, false);
        if (no) return finish(no);
        const loaded = await load();
        if (loaded instanceof Response) return finish(loaded);
        return finish(await guarded("page asset failed", () => assetResponse(assetCache, req, loaded.bytes, loaded.type, loaded.cc, 9, loaded.key, ts), loaded.label));
      };
      const isRead = req.method === "GET" || req.method === "HEAD";
      if (url.pathname === "/" && isRead) {
        const no = denied(req, false);
        if (no) return finish(refusedVisit(req, no));
        try {
          await pageHtml();
        } catch (e) {
          return fail500("page build failed", e, "page_build");
        }
        return finish(await guarded("page asset failed", async () => {
          const page = await assetResponse(assetCache, req, defined(pageHtmlBytes), "text/html; charset=utf-8", "no-cache", 9, "document", ts);
          page.headers.set("permissions-policy", permissionsPolicy("(self)"));
          return page;
        }, "page_build"));
      }
      if (isRead && url.pathname === "/xterm.css") {
        return serveAsset(async () => {
          try {
            xtermCss ??= IS_EMBEDDED
              ? defined((await loadEmbeddedAssets())?.xtermCss)
              : await Bun.file(join(import.meta.dir, "..", "web", "xterm.css")).bytes();
            // web/term.ts loads this unhashed URL, hence `REVALIDATE_CC`.
            return { bytes: defined(xtermCss), type: "text/css; charset=utf-8", cc: REVALIDATE_CC, key: "xterm.css", label: "xterm_css" };
          } catch (e) {
            // A file shipped in the checkout missing at runtime is a broken install, not a bad URL.
            return fail500("xterm.css unavailable", e, "xterm_css");
          }
        });
      }
      if (isRead && /^\/chunk-[A-Za-z0-9_-]+\.(?:js|css)$/.test(url.pathname)) {
        const name = url.pathname.slice(1);
        return serveAsset(async () => {
          let bytes: Uint8Array | undefined;
          try { bytes = (await bundle()).assets.get(name); }
          catch (e) { return fail500("page build failed", e, "page_build"); }
          if (!bytes) return bad("not found", 404);
          return { bytes, type: name.endsWith(".css") ? "text/css; charset=utf-8" : "text/javascript; charset=utf-8", cc: IMMUTABLE_CC, key: name, label: "page_build" };
        });
      }
      if (isRead && (FONTS[url.pathname] || fontBaseOf(url.pathname.split("/").pop() ?? "") !== null)) {
        return serveAsset(async () => {
          const file = fontBaseOf(url.pathname.split("/").pop() ?? "") ?? FONTS[url.pathname]?.split("/").pop();
          if (!file) return bad("not found", 404);
          let bytes: Uint8Array | null;
          try { bytes = (await bundle()).fonts.get(file) ?? (await fontFile(url.pathname)); }
          catch (e) { return fail500("page build failed", e, "page_build"); }
          if (!bytes) return bad("not found", 404);
          return { bytes, type: "font/woff2", cc: FONT_CC, key: `/fonts/${file}`, label: "font_file" };
        });
      }
      // noVNC is served as its own ES modules: its top-level await breaks inside the page bundle.
      const novnc = NOVNC_MODULE.exec(url.pathname);
      if (novnc && isRead) {
        const mod = defined(novnc[1]);
        return serveAsset(async () => {
          // `Bun.file` throws on a path past the system's limit; module names are far shorter.
          if (mod.length > 255) return bad("not found", 404);
          let bytes = novncBytes.get(mod);
          if (!bytes) {
            if (IS_EMBEDDED) {
              let embedded: Awaited<ReturnType<typeof loadEmbeddedAssets>>;
              try { embedded = await loadEmbeddedAssets(); }
              catch (e) { return fail500(`cannot read noVNC module ${mod}`, e, "novnc_module"); }
              const found = embedded?.novnc.get(mod);
              if (!found) return bad("not found", 404);
              novncVersion ??= embedded?.novncVersion ?? "unknown";
              bytes = found;
            } else {
              const file = Bun.file(join(NOVNC_ROOT, ...mod.split("/")));
              try {
                if (!(await file.exists())) return bad("not found", 404);
                novncVersion ??= new TextDecoder("utf-8", { fatal: true }).decode(await Bun.file(join(NOVNC_ROOT, "package.json")).bytes()).match(/"version":\s*"([^"]+)"/)?.[1] ?? "unknown";
              } catch (e) { return fail500(`cannot read noVNC version for ${mod}`, e, "novnc_version"); }
              try { bytes = await file.bytes(); }
              catch (e) { return fail500(`cannot read noVNC module ${mod}`, e, "novnc_module"); }
            }
            novncBytes.set(mod, bytes);
          }
          // Unhashed module URLs, hence `REVALIDATE_CC`.
          return { bytes, type: "text/javascript; charset=utf-8", cc: REVALIDATE_CC, key: `novnc@${novncVersion}:${mod}`, label: "novnc_module" };
        });
      }
      if (url.pathname.startsWith("/ws/")) {
        const no = denied(req, true);
        if (no) return finish(no);
        const id = url.searchParams.get("id") ?? "";
        const cols = dim(url.searchParams.get("cols"), DEFAULT_COLS);
        const rows = dim(url.searchParams.get("rows"), DEFAULT_ROWS);
        // A browser hides the answer to a refused socket behind close code 1006, so a terminal is let in to be told why (`refuseTerm`).
        // `upgrade` leaves a plain request alone: that gets the answer itself.
        const refuse = (message: string, status = 400): Response | undefined => {
          const answer = finish(bad(message, status));
          return srv.upgrade(req, { data: { kind: "term", argv: [], cols, rows, keepOnClose: false, refused: { message: redact(message), status } } }) ? undefined : answer;
        };
        let data: WSData;
        if (url.pathname === "/ws/stats") {
          if (!SESSION_ID.test(id)) return finish(bad("invalid session id"));
          // `summary=watch` and `summary=1` select those modes (`StatsMode`); anything else, or
          // nothing, is the full detail stream.
          const wire = url.searchParams.get("summary");
          data = { kind: "stats", id, mode: wire === "watch" ? "watch" : wire === "1" ? "summary" : "full" };
        } else if (url.pathname === "/ws/desktop") {
          if (!SESSION_ID.test(id)) return finish(bad("invalid session id"));
          // viewOnly=1 (thumbnails) drops RFB input server-side; absent means full input.
          data = { kind: "desktop", id, viewOnly: url.searchParams.get("viewOnly") === "1", carry: new Uint8Array(0) };
        } else if (url.pathname === "/ws/launch") {
          // WebSocket upgrades have no body, so the query carries the spec. Bound its
          // length before parsing, at the byte cap its HTTP twin gets from `parseBody`
          // (`MAX_HEAD_BYTES` bounds the encoded URL).
          let spec: { argv: string[]; cwd: string };
          const specText = url.searchParams.get("spec") ?? "null";
          if (utf8ByteLengthCapped(specText, MAX_BODY_BYTES) > MAX_BODY_BYTES) return refuse("launch spec too large", 413);
          try {
            spec = launchArgv(JSON.parse(specText) as unknown, schema, { ttlLimit: cfg.launchLimits?.maxTtlSeconds, terminal: true });
          } catch (e) {
            return refuse(e instanceof LaunchError ? e.message : "launch spec is not JSON");
          }
          // Always detached: closing the tab must not interrupt `run`, which would roll the launch back.
          const argv = detachedArgv(spec.argv);
          const hash = launchHash(spec.argv, spec.cwd, 1);
          const launchScopeKey = `launch:${hash}`;
          // Claimed before the await in reserveLaunch, as the HTTP launch does, so that neither can
          // start the other's launch during it. Released at exit via provisionSlot below.
          const hashClaim = provisioning.claimHash(hash);
          if (!hashClaim) return refuse("launch already in progress", 409);
          // One logical launch, whoever asks for it: the first claim provisions, and a duplicate of
          // the same spec is refused while it runs, unkeyed or under another key (a second tab), as
          // `Provisioning` does for the HTTP launch. The caller's key stays claimed for the dedup
          // window after exit 0 or a signal, so its retry after a lost socket is refused too; the
          // hash guard frees at exit, so a later deliberate relaunch runs again. Claimed ahead of
          // the budget and the slot: refused by those, such a retry is told that nothing ran, drops
          // its key, and the next one starts a second machine.
          const wsKey = validIdempotencyKey(url.searchParams.get("idem"));
          const c = wsLaunches.claimScoped(wsKey, launchScopeKey, hash);
          if (c.verdict !== "claimed") {
            hashClaim();
            return refuse(c.verdict === "mismatch" ? "a different launch already used this idempotency-key" : "launch already in progress or completed under this idempotency-key", 409);
          }
          const unclaim = () => {
            wsLaunches.release(launchScopeKey, c.token);
            if (wsKey) wsLaunches.release(wsKey, c.token);
            hashClaim();
          };
          let admission: Awaited<ReturnType<typeof reserveLaunch>>;
          srv.timeout(req, 0); // `sortie info` may take longer than the idle timeout
          try { admission = await reserveLaunch(1); } catch (e) { unclaim(); throw e; }
          if (!("release" in admission)) { unclaim(); admission.log(); return refuse(admission.message, admission.status); }
          const slot = provisioning.terminalSlot();
          if (!slot) {
            admission.release();
            unclaim();
            logLine("warn", "provisioning refused", { rid, route, reason: "terminal slot full" }, undefined, ts);
            return refuse("Provisioning is at capacity. Submit a detached launch to the queue.", 429);
          }
          // Freed once, whichever way this terminal ends.
          let provisionFreed = false;
          const provisionSlot = () => {
            if (provisionFreed) return;
            provisionFreed = true;
            admission.release();
            slot();
            hashClaim();
          };
          data = { kind: "term", argv, cwd: spec.cwd, cols, rows, provisionSlot, keepOnClose: true, ...(wsKey ? { idempotencyKey: wsKey } : {}), launchScopeKey, claimToken: c.token };
        } else if (url.pathname === "/ws/term") {
          if (!SESSION_ID.test(id)) return refuse("invalid session id");
          const kind = url.searchParams.get("kind") ?? "";
          const argv = termArgv(kind, id, url.searchParams.get("mode"));
          if (!argv) return refuse("unknown terminal kind");
          // A components update installs binaries; an overlapping one (double-click, HTTP +
          // terminal, two tabs) would race the same renames. Claim it until the terminal
          // exits: a duplicate is refused, a later deliberate update runs again.
          const mode = url.searchParams.get("mode") === "check" ? "check" : "update";
          const coalesceKey = kind === "components" ? `components:${id}:${mode}` : undefined;
          // An update's client key (the page's `idem`, like a launch's) makes a lost-socket
          // retry replay the settled outcome instead of installing twice; the outcome is
          // seeded into the same ledger, so a keyed HTTP retry replays a terminal run too.
          const componentsKey = kind === "components" && mode === "update" ? validIdempotencyKey(url.searchParams.get("idem")) : null;
          const cc = coalesceKey ? componentUpdates.claimScoped(componentsKey, coalesceKey, coalesceKey) : undefined;
          if (cc?.verdict === "mismatch") return refuse("a different component update already used this idempotency-key", 409);
          if (cc?.verdict === "hit") return refuse(`a component ${mode} is already running on this machine`, 409);
          // A replay claims nothing, so it names no keys: a release without a token is
          // unconditional and would free a running update's claim and this key's own replay.
          const claim = cc?.verdict === "claimed" ? { coalesceKey, coalesceToken: cc.token, ...(componentsKey ? { componentsKey } : {}) } : {};
          data = { kind: "term", argv, cols, rows, keepOnClose: kind === "components" && mode === "update", ...claim, ...(cc?.verdict === "replay" ? { componentsValue: cc.value } : {}), id };
        } else {
          return finish(bad("no such endpoint", 404));
        }
        if (srv.upgrade(req, { data })) return undefined;
        // The upgrade failed, so `open` never runs: free the claims this request took, or the key
        // and the machine stay blocked for the whole dedup TTL.
        if (data.kind === "term") drainWsClaims(data);
        logLine("warn", "websocket upgrade failed", { rid, route, kind: data.kind }, undefined, ts);
        reg.pageFailure("websocket_upgrade");
        return finish(bad("websocket upgrade failed"));
      }
      // Prometheus scrapes without the session cookie, on loopback behind the Host check, and gets
      // this process's own series only.
      if (url.pathname === "/metrics" && req.method === "GET") {
        const badHost = denyHost();
        if (badHost) return badHost;
        // Prometheus ignores these; nosniff keeps a scraper or proxy from reinterpreting the text page. No CSP: /metrics is not a document.
        const metricsHeaders = new Headers({ "content-type": "text/plain; version=0.0.4; charset=utf-8", ...PLAIN_SEC_HEADERS });
        // The page is rebuilt per scrape and grows with the fleet, so it is compressed like polled
        // JSON when the scraper offers an encoding. A codec failure never fails the scrape.
        const metricsReply = (text: string): Promise<Response> =>
          negotiatedReply(req, encoder.encode(text), metricsHeaders);
        // The fleet page fans out SSH and carries machine and repo labels, so it takes what
        // `denied()` asks of a read: the cookie, and neither a foreign Origin nor a cross-site
        // fetch stamp. Anything less gets the cookie-free self series.
        const fleetGranted = hasSession(req) && !foreignOriginOrSite(req);
        if (!fleetGranted) {
          return finish(await metricsReply(selfMetrics()));
        }
        srv.timeout(req, 0);
        try {
          return finish(await metricsReply(await fleetMetrics()));
        } catch (e) {
          return fail500("fleet metrics failed", e, "fleet_metrics");
        }
      }
      if (url.pathname === "/healthz" && (req.method === "GET" || req.method === "HEAD")) {
        // Liveness only: Host check, no cookie, no sortie/ssh fan-out. Answers whether the event
        // loop turns; whether the fleet can be reached is left out on purpose, so a dead machine
        // cannot fail the probe.
        const badHost = denyHost();
        if (badHost) return badHost;
        const body = req.method === "HEAD" ? null : "ok\n";
        // The headers of the cookie-free /metrics, for the same reasons.
        return finish(new Response(body, { headers: { "content-type": "text/plain; charset=utf-8", ...PLAIN_SEC_HEADERS } }));
      }
      if (url.pathname === "/api/otlp/v1/traces" && req.method === "POST") {
        const badHost = denyHost();
        if (badHost) return badHost;
        if (!otlpDigest) return finish(bad("OTLP ingestion is disabled", 404));
        // Any website can make the browser post here. No exporter is one, and its guesses would use up the exporter's attempts.
        if (foreignOriginOrSite(req)) { logLine("warn", "request denied", { rid, route, reason: "bad origin" }, undefined, ts); return finish(bad("cross-origin request refused", 403)); }
        // Throttled like /login, with the same 401 as a bad bearer while the window is full. Only a
        // bad bearer counts (a wrong content type does not), and nothing is awaited between the
        // check and the count, so concurrent guesses cannot get past the cap. A good bearer clears
        // the window.
        const otlpNow = now();
        if (otlpThrottle.blocked(otlpNow)) { logLine("warn", "request denied", { rid, route, reason: "bad OTLP bearer" }, undefined, ts); return finish(bad("invalid OTLP bearer", 401)); }
        const bearer = /^Bearer ([A-Za-z0-9_-]{43,128})$/i.exec(req.headers.get("authorization") ?? "")?.[1];
        if (!bearer || !timingSafeEqual(digestOf(bearer), otlpDigest)) { otlpThrottle.record(otlpNow); logLine("warn", "request denied", { rid, route, reason: "bad OTLP bearer" }, undefined, ts); return finish(bad("invalid OTLP bearer", 401)); }
        otlpThrottle.reset();
        if (req.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
          return finish(bad("OTLP requires application/json", 415));
        }
        try {
          const payload = await body(req);
          // Taken after the body read, with no await before the synchronous ingest: another
          // exporter's drops must not be counted, or warned about, as this request's.
          const countsBefore = { accepted: agentTraces.accepted, dropped: agentTraces.dropped, deduped: agentTraces.deduped };
          const ok = agentTraces.ingest(payload, now());
          reg.otlpIngestCounts(agentTraces);
          if (ok && agentTraces.dropped > countsBefore.dropped) {
            // A valid export with unusable spans (wrong scope, zeroed ids, no session) otherwise
            // shows only as missing traces. The counts are this request's own, not the running
            // totals.
            logLine("warn", "OTLP spans dropped", { rid, route, accepted: agentTraces.accepted - countsBefore.accepted, dropped: agentTraces.dropped - countsBefore.dropped, deduped: agentTraces.deduped - countsBefore.deduped }, undefined, ts);
          }
          // JSON without a `resourceSpans` array. The payload itself is never logged.
          if (!ok) logLine("warn", "OTLP body invalid", { rid, route, error: "invalid OTLP trace export" }, undefined, ts);
          return finish(ok ? json({}) : bad("invalid OTLP trace export"));
        } catch (e) {
          if (e instanceof LaunchError) {
            // The body was malformed or too large. It is never logged itself.
            logLine("warn", "OTLP body invalid", { rid, route, ...errFields(e) }, undefined, ts);
            return finish(bad("invalid or oversized OTLP JSON"));
          }
          return failApi500("OTLP ingestion failed", e);
        }
      }
      if (url.pathname.startsWith("/api/")) {
        const no = denied(req, req.method !== "GET" && req.method !== "HEAD");
        if (no) return finish(no);
        // `ls` probes every machine and `rm` waits on a cloud API: sortieJSON bounds them instead.
        srv.timeout(req, 0);
        try {
          return finish(await compressJson(req, await api(req, url, rid), rid));
        } catch (e) {
          if (e instanceof LaunchError || e instanceof ProfileError) return finish(bad(e.message));
          if (errnoCode(e) === "ENOENT") return finish(bad("not found", 404));
          return failApi500("api request failed", e);
        }
      }
      // Deny by default: every matched route calls `denied()` itself, and a new one must too. What
      // gets here matched nothing: an unauthenticated or cross-origin caller is refused before the
      // 404.
      const fall = denied(req, req.method !== "GET" && req.method !== "HEAD");
      if (fall) return finish(fall);
      return finish(bad("no such endpoint", 404));
    },
    websocket: {
      open(ws) {
        const d = ws.data;
        if (d.kind === "stats") {
          const c = statsCollector(d.id);
          if (!c) {
            rejectCapped("stats", "telemetry", { id: d.id }, () => { if (ws.readyState === WebSocket.OPEN) ws.close(1011, "too many live streams"); });
            return;
          }
          // Subscribe before start(): a spawn failure broadcasts `down` and schedules its retry
          // only to current subscribers, so the first watcher must already be in. The collector is
          // pinned on the socket data: by the time the socket closes, a release may have replaced
          // it in `collectors`.
          d.collector = c;
          const first = c.subs.size === 0;
          c.subs.add(ws);
          const wantFull = d.mode === "full" || c.subs.has(historySubscriber) || Boolean(history && cfg.history?.watch.includes(d.id));
          if (first && !idle.has(c)) c.start(wantFull ? "full" : d.mode);
          else {
            unpark(c);
            c.resume(wantFull);
          }
          // A socket can go non-OPEN between upgrade and this replay: sending then
          // throws out of open(), and the subscriber would stay registered to a
          // dead socket with no close handler to remove it.
          try {
            if (c.info && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ t: "info", info: c.info }));
            if (c.last && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ t: "m", m: c.last }));
          } catch (e) {
            c.subs.delete(ws);
            // Same release as the collector's send-failure drop: close the dead
            // socket now rather than leaving its fd counted live until a close
            // event that may never come.
            try { ws.close(1011, "stats replay failed"); } catch { /* already closing */ }
            logLine("warn", "stats replay failed", { ...ridField(), id: d.id, ...errFields(e) }, undefined, ts);
            if (c.subs.size === 0) {
              c.stop();
              // `stop()` drops the map entry only when it gives back a slot (`dropSlot`,
              // `onRelease`). A collector that holds none (deferred at the cap) would keep its
              // entry for the server's life.
              if (collectors.get(d.id) === c) collectors.delete(d.id);
            }
          }
          return;
        }
        if (d.kind === "desktop") {
          if (!streamSlot()) {
            rejectCapped("desktop", "desktop", { id: d.id }, () => { if (ws.readyState === WebSocket.OPEN) ws.close(1011, "too many live streams"); });
            return;
          }
          // Raw RFB both ways: the page's VNC client talks to the machine's server through this pipe.
          let vnc: Subprocess<"pipe", "pipe", "pipe">;
          try {
            vnc = Bun.spawn([cfg.sortie, "ssh", d.id, "--", DESKTOP_SCRIPT], { stdin: "pipe", stdout: "pipe", stderr: "pipe", ...GROUP_SPAWN, env: childEnv(process.env) });
          } catch (e) {
            streamDone();
            // The attempt counts in the total. For `spawn` the live gauge stays: streamStart never
            // ran.
            reg.streamEnd("desktop", "spawn");
            logLine("error", "desktop spawn failed", { ...ridField(), id: d.id, kind: "desktop", outcome: "spawn", ...errFields(e) }, undefined, ts);
            if (ws.readyState === WebSocket.OPEN) ws.close(1011, truncateUtf8(`cannot run sortie ssh ${d.id}`, CLOSE_REASON_MAX));
            return;
          }
          d.proc = vnc;
          streamProcs.add(d);
          reg.streamStart();
          const drained = drainStderr(vnc.stderr, () => ws.readyState === WebSocket.OPEN, (e) => logLine("error", "desktop stderr read failed", { ...ridField(), id: d.id, ...errFields(e) }, undefined, ts));
          const stopStderr = drained.cancel;
          // While the socket is backed up, `wsDesktopSend` parks this read until `drain`, so a slow
          // page throttles the child at its pipe. One that never drains ends the child and the
          // socket here; the exited path below then frees the slot.
          const onDesktopStall = (): void => {
            logLine("warn", "desktop socket stalled, ending stream", { ...ridField(), id: d.id }, undefined, ts);
            d.stopStdout?.();
            endStdin(vnc);
            endStream(d);
            if (ws.readyState === WebSocket.OPEN) ws.close(1011, "desktop reader stalled");
          };
          const stopStdout = pumpStream(
            vnc.stdout,
            async (value) => {
              await wsDesktopSend(ws as ServerWebSocket<DesktopData>, value, onDesktopStall, ts, timers);
              return ws.readyState === WebSocket.OPEN;
            },
            (e) => {
              if (ws.readyState === WebSocket.OPEN) logLine("error", "desktop stream read failed", { ...ridField(), id: d.id, ...errFields(e) }, undefined, ts);
            },
          );
          d.stopStdout = () => { stopStdout(); stopStderr(); };
          void (async () => {
            // `exited` can reject (a wait failure; see collectOutput in spawn.ts). The cleanup
            // below must run then too, or the streaming slot and live gauge leak and the peer never
            // learns the stream ended.
            const code = await awaitExit(vnc, (e) => logLine("error", "desktop exited promise rejected", { ...ridField(), id: d.id, ...errFields(e) }, undefined, ts));
            // The child is gone, but a grandchild (the script's `cat`) can hold the stdout pipe,
            // and the reader would stay pending for its life.
            d.stopStdout?.();
            streamProcs.delete(d);
            const outcome = streamOutcome(d, code);
            reg.streamEnd("desktop", outcome);
            streamDone();
            // The open pipe fd would outlive the socket. A `cat >&3` of DESKTOP_SCRIPT that still
            // runs ends at this EOF, even if the VNC read never does.
            endStdin(vnc);
            const last = lastLines(drained.text(), 1);
            logLine(outcome === "error" ? "warn" : "info", "desktop stream ended", { ...ridField(), id: d.id, kind: "desktop", exitCode: code, outcome, stderr: redactedTail(last, 500) || null }, undefined, ts);
            if (ws.readyState === WebSocket.OPEN) ws.close(1011, truncateUtf8(redactedTail(last, CLOSE_REASON_MAX), CLOSE_REASON_MAX) || "desktop stream ended");
          })();
          return;
        }
        if (d.refused) return refuseTerm(ws, d, d.refused.message, 1008, d.refused.status === 409);
        if (!streamSlot()) {
          drainWsClaims(d);
          rejectCapped("terminal", "terminal", { argv0: d.argv[0] ?? null }, () => refuseTerm(ws, d, "too many live streams", 1011));
          return;
        }
        // A keyed components retry whose outcome already settled gets it as the exit frame, without
        // a second install. It took no claims, so there are none to free.
        if (d.componentsValue) {
          // Nothing is spawned, so no `exited` handler gives back the cap slot claimed above. It is
          // freed here, also when the socket closed mid-replay.
          void d.componentsValue.then((value) => {
            streamDone();
            let ok = false;
            try {
              ok = (JSON.parse(value) as { ok?: unknown }).ok === true;
            } catch (e) {
              logLine("warn", "component update replay value unparseable", { ...ridField(), ...(d.id ? { id: d.id } : {}), ...errFields(e) }, undefined, ts);
            }
            if (ws.readyState === WebSocket.OPEN) sendExit(ws, d, ok ? 0 : 1, 1000, "process exited");
          }, () => {
            streamDone();
            if (ws.readyState === WebSocket.OPEN) sendExit(ws, d, 1, 1000, "process exited");
          });
          return;
        }
        let proc: Subprocess;
        const termSend = (bytes: Uint8Array) => {
          if (ws.readyState !== WebSocket.OPEN) return;
          try {
            // -1: the page is behind and the frame is queued (past 16 MiB Bun drops frames). Never
            // pause the socket here: that stops its input, not the PTY, so Ctrl-C could not end the
            // output. A page that never catches up would pin the slot, the process group and its
            // fds, so `termStall` kills the group after `TERM_STALL_MS`; the exited path then frees
            // the slot.
            if (ws.sendBinary(bytes) < 0) {
              termStall(d, () => {
                logLine("warn", "terminal socket stalled, ending stream", { ...ridField(), ...(d.id ? { id: d.id } : {}), argv0: d.argv[0] ?? null }, undefined, ts);
                endStream(d);
                if (ws.readyState === WebSocket.OPEN) ws.close(1011, "terminal reader stalled");
              }, TERM_STALL_MS, timers);
            }
          } catch (e) {
            logLine("warn", "terminal send failed, frame dropped", { ...ridField(), ...(d.id ? { id: d.id } : {}), ...errFields(e) }, undefined, ts);
          }
        };
        try {
          try {
            proc = Bun.spawn([cfg.sortie, ...d.argv], {
              ...(d.cwd !== undefined ? { cwd: d.cwd } : {}),
              ...GROUP_SPAWN,
              env: sessionEnv(process.env),
              terminal: {
                cols: d.cols,
                rows: d.rows,
                data(_t, bytes) { termSend(bytes); },
              },
            });
          } catch (ptyError) {
            // No PTY on this host (headless CI sandbox, restricted /dev/ptmx, musl target without
            // ptys): Bun throws synchronously ("Failed to open PTY"). Fall back to pipes so the
            // validated argv still runs; any other error, such as a missing binary, stays a spawn
            // failure.
            if (!/pty/i.test(ptyError instanceof Error ? ptyError.message : String(ptyError))) throw ptyError;
            logLine("warn", "terminal PTY unavailable, falling back to pipes", { ...ridField(), argv0: d.argv[0] ?? null, ...(d.id ? { id: d.id } : {}), kind: "terminal", outcome: "spawn", ...errFields(ptyError) }, undefined, ts);
            proc = Bun.spawn([cfg.sortie, ...d.argv], {
              ...(d.cwd !== undefined ? { cwd: d.cwd } : {}),
              stdin: "pipe", stdout: "pipe", stderr: "pipe",
              ...GROUP_SPAWN,
              env: sessionEnv(process.env),
            });
            // No pty: stdout/stderr are pumped to the socket, and `message` writes the input to
            // stdin.
            d.pipeTerm = true;
            // Cancelled when the socket closes or the server stops: a grandchild holding a pipe
            // open past the group kill would keep both readers pending for its life.
            const stops = ([proc.stdout, proc.stderr] as ReadableStream<Uint8Array>[]).map((stream) =>
              pumpStream(stream, termSend, (e) => {
                if (ws.readyState === WebSocket.OPEN) logLine("error", "terminal pipe read failed", { ...ridField(), argv0: d.argv[0] ?? null, ...(d.id ? { id: d.id } : {}), kind: "terminal", ...errFields(e) }, undefined, ts);
              }),
            );
            d.stopStdout = () => { for (const stop of stops) stop(); };
          }
        } catch (e) {
          streamDone();
          // The attempt counts in the total. For `spawn` the live gauge stays: streamStart never
          // ran.
          reg.streamEnd("terminal", "spawn");
          // The launch never started, so its key is free for the caller's retry.
          drainWsClaims(d);
          logLine("error", "terminal spawn failed", { ...ridField(), argv0: d.argv[0] ?? null, ...(d.id ? { id: d.id } : {}), kind: "terminal", outcome: "spawn", ...errFields(e) }, undefined, ts);
          if (ws.readyState === WebSocket.OPEN) sendExit(ws, d, -1, 1011, "cannot run sortie");
          return;
        }
        d.proc = proc;
        streamProcs.add(d);
        reg.streamStart();
        // The launch form stays open until this: a refusal or a failed spawn closes the socket without it.
        if (d.launchScopeKey) ws.send(JSON.stringify({ t: "started" }));
        // A components install can outrun the claim TTL: heartbeat the claim while it runs,
        // or a duplicate terminal admitted past the TTL would race the same renames.
        if (d.coalesceKey) { const coalesceKey = d.coalesceKey; d.claimRefresh = everyMs(timers, () => componentUpdates.refresh(coalesceKey, d.coalesceToken), Math.floor(COMPONENTS_DEDUP_TTL_MS / 3)); }
        // So can a launch: a keyed retry after it succeeded would start a second machine.
        if (d.launchScopeKey) { const scopeKey = d.launchScopeKey; d.claimRefresh = everyMs(timers, () => wsLaunches.refresh(scopeKey, d.claimToken), Math.floor(LAUNCH_DEDUP_TTL_MS / 3)); }
        const provisionTimer = d.provisionSlot && timers.setTimeout(() => endOverdue(d), PROVISION_RUNTIME_MS);
        // `exited` can reject, as in the desktop path above: the slots and the socket must be
        // released then too.
        void awaitExit(proc, (e) => logLine("error", "terminal exited promise rejected", { ...ridField(), argv0: d.argv[0] ?? null, ...(d.id ? { id: d.id } : {}), ...errFields(e) }, undefined, ts)).then((code) => {
          const outcome = streamOutcome(d, code);
          // The slot, the gauge and the claims are released in `finally`: a throw in the log or
          // socket half must not strand them for the server's life.
          try {
            if (provisionTimer) timers.clearTimeout(provisionTimer);
            d.provisionSlot?.();
            clearOrphan(d);
            clearTermStall(d, timers);
            // As in the desktop path: a grandchild can hold the pipes of a child that is gone.
            d.stopStdout?.();
            streamProcs.delete(d);
            if (outcome === "error") logLine("warn", "terminal exited nonzero", { ...ridField(), argv0: d.argv[0] ?? null, ...(d.id ? { id: d.id } : {}), kind: "terminal", exitCode: code, outcome }, undefined, ts);
            else logLine("info", "terminal stream ended", { ...ridField(), argv0: d.argv[0] ?? null, ...(d.id ? { id: d.id } : {}), kind: "terminal", exitCode: code, outcome }, undefined, ts);
            // Before the exit frame: the page polls the fleet as soon as it reads one.
            if (d.launchScopeKey) lsBust();
            if (ws.readyState !== WebSocket.OPEN) return;
            try {
              sendExit(ws, d, code, 1000, "process exited");
            } catch (e) {
              // The peer went away between the check and the send: only the exit frame is lost.
              logLine("warn", "terminal exit send failed, frame dropped", { ...ridField(), argv0: d.argv[0] ?? null, ...(d.id ? { id: d.id } : {}), exitCode: code, ...errFields(e) }, undefined, ts);
            }
          } catch (e) {
            logLine("error", "terminal exit cleanup failed", { ...ridField(), argv0: d.argv[0] ?? null, ...(d.id ? { id: d.id } : {}), exitCode: code, ...errFields(e) }, undefined, ts);
          } finally {
            reg.streamEnd("terminal", outcome);
            streamDone();
            if (d.claimRefresh) { d.claimRefresh(); d.claimRefresh = null; }
            // Exit 1..127 or 130 frees the launch key; otherwise its dedup window runs from exit.
            // A successful component update seeds its replay outcome under the client key.
            drainWsClaims(d, code);
          }
        });
      },
      message(ws, msg) {
        const d = ws.data;
        if (d.kind === "desktop") {
          // A frame can arrive after the VNC process exited; the exited path closes the socket.
          if (typeof msg === "string" || !d.proc || d.proc.exitCode !== null) return;
          // Thrown out of message(), a failed write would be logged by Bun as uncaught. The process
          // exited, and the exited path closes the socket. Every frame still queued fails with it:
          // one line per stream.
          const onDesktopWriteErr = (e: unknown) => {
            if (d.inputFailed) return;
            d.inputFailed = true;
            logLine("warn", "desktop input write failed, dropping frame", { ...ridField(), id: d.id, ...errFields(e) }, undefined, ts);
          };
          let data: string | Uint8Array = msg;
          if (d.viewOnly) {
            // Thumbnails are view-only: drop RFB input (keys, pointer, clipboard) before the pipe.
            const { fwd, carry, login } = viewOnlyFilter(msg, d.carry);
            d.carry = carry;
            // Held, the preview would wait for the server's challenge for the socket's life.
            if (login) {
              ws.close(1011, "the VNC server asks for a password, which this page cannot send");
              return;
            }
            if (!fwd.length) return;
            data = fwd;
          }
          writePipe(d.proc.stdin, data, onDesktopWriteErr);
          return;
        }
        if (d.kind !== "term") return;
        d.heard = true;
        d.end?.();
        if (!d.proc || (!d.proc.terminal && !d.pipeTerm) || d.proc.exitCode !== null || typeof msg !== "string") return;
        const termProc = d.proc;
        let m: { t?: unknown; d?: unknown; c?: unknown; r?: unknown };
        try {
          m = JSON.parse(msg) as typeof m;
        } catch (e) {
          logLine("warn", "terminal input frame is not JSON, dropped", { ...ridField(), ...(d.id ? { id: d.id } : {}), ...errFields(e) }, undefined, ts);
          return; // malformed frame from the page: nothing to type
        }
        if (typeof m !== "object" || m === null) {
          // A JSON scalar carries no command. Logged like the arm above: the page that sent it is
          // out of step.
          logLine("warn", "terminal input frame is not an object, dropped", { ...ridField(), ...(d.id ? { id: d.id } : {}), frame: tailChars(redact(msg), 100) }, undefined, ts);
          return;
        }
        // As for the desktop above: the terminal exited, and the exited path closes the socket.
        const onTermWriteErr = (e: unknown) => {
          if (d.inputFailed) return;
          d.inputFailed = true;
          logLine("warn", "terminal input write failed, frame dropped", { ...ridField(), ...(d.id ? { id: d.id } : {}), ...errFields(e) }, undefined, ts);
        };
        // The piped fallback has no terminal: input goes to stdin, and a resize does nothing, as
        // a pipe carries no window size.
        if (d.pipeTerm) {
          if (m.t === "i" && typeof m.d === "string" && typeof termProc.stdin === "object") writePipe(termProc.stdin, m.d, onTermWriteErr);
        } else if (termProc.terminal) {
          try {
            const term = termProc.terminal;
            if (m.t === "i" && typeof m.d === "string") term.write(m.d);
            else if (m.t === "r") term.resize(dim(String(m.c), d.cols), dim(String(m.r), d.rows));
          } catch (e) {
            onTermWriteErr(e);
          }
        }
      },
      close(ws) {
        const d = ws.data;
        if (d.kind === "stats") {
          // The collector pinned at open, not the one `collectors` holds now: a release may have
          // replaced it.
          const c = d.collector;
          if (c?.subs.has(ws)) {
            c.subs.delete(ws);
            if (c.subs.size === 0) {
              // Parked for 45 s, to cover one 30 s profile refresh. An idle stream holds its slot
              // but samples nothing.
              if (c.waiting && idle.size < 32) {
                idle.set(c, timers.setTimeout(() => { idle.delete(c); c.stop(); if (collectors.get(d.id) === c) collectors.delete(d.id); }, 45000));
                return;
              }
              c.stop();
              if (collectors.get(d.id) === c) collectors.delete(d.id);
            }
          }
          return;
        }
        if (d.kind === "desktop") {
          streamProcs.delete(d);
          // Release every read parked in `wsDesktopSend`: its stall timer would otherwise outlive
          // the socket and fire on a dead child.
          for (const finish of [...(d.resumeDesktop ?? [])]) finish();
          // Cancel the stdout reader first: the child's pipes outlive the group kill
          // when a grandchild holds them, and a reader left pending pins its stream.
          d.stopStdout?.();
          if (d.proc) {
            endStdin(d.proc);
            endStream(d);
          }
          return;
        }
        clearTermStall(d, timers);
        clearEndTimer(d);
        if (!d.keepOnClose) {
          // Attach, logs and shell end with their tab (the remote run keeps going in tmux). The
          // readers go first, as for the desktop above.
          d.stopStdout?.();
          streamProcs.delete(d);
          endStream(d);
        } else if (streamProcs.has(d)) { // still running: `exitCode` is null after a death by signal too
          // The local client works on without its tab, so its claim heartbeat and pipe readers stay
          // until it exits (a cancelled reader would break its next write). Past its bound reap the
          // local group (never the remote run). A timer from an earlier close is cleared first:
          // once overwritten, it could not be cancelled.
          if (d.orphan) timers.clearTimeout(d.orphan as ReturnType<typeof setTimeout>);
          d.orphan = timers.setTimeout(() => { d.orphan = null; endOverdue(d); }, cfg.orphanMs ?? (d.provisionSlot ? PROVISION_RUNTIME_MS : ORPHAN_MS));
        } else {
          clearOrphan(d);
          streamProcs.delete(d);
        }
      },
      drain(ws) {
        // Desktop reads parked in `wsDesktopSend` resume here.
        const d = ws.data;
        if (d.kind === "desktop") for (const finish of [...(d.resumeDesktop ?? [])]) finish();
        else if (d.kind === "term") {
          // The buffer drained: a live reader again, so the stall bound resets.
          clearTermStall(d, timers);
        }
      },
    },
  });
  // A configured port of 0 (tests) binds a free one, which the headers and the allowlists must
  // name. No request can arrive before this.
  const serverPort: number = server.port ?? cfg.port;
  if (serverPort !== cfg.port) {
    secHeaders = securityHeaders(serverPort);
    allowedHosts = loopbackHosts(serverPort);
    allowedOrigins = new Set([...allowedHosts].map((h) => `http://${h}`));
  }
  if (cfg.history) {
    try {
      history = new MetricHistory(cfg.history, (id, kind, detail) => {
        reg.telemetryAlert(kind);
        logLine("warn", "telemetry alert", { id, kind, detail }, undefined, ts);
      }, ts, now);
    } catch (error) {
      server.stop(true);
      throw error;
    }
    for (const id of cfg.history.watch) watchHistory(id);
  }
  const managerServer = server as ManagerServer;
  // Graceful shutdown: stop every telemetry collector and every live terminal/desktop process
  // group, then close the listener. The children are detached, so without this they would outlive
  // the exit and hold their fds. A launch or update in progress gets SIGTERM and ends itself:
  // sortie then removes the machine it was starting, up to two minutes past this process. `main`
  // calls this on a signal; tests call `server.stop(true)` directly and never install signal
  // handlers.
  managerServer.stopAll = () => {
    // Each cleanup step is guarded: one that throws must not skip the rest or the listener close
    // below. The first failure is rethrown at the end, and `main` exits nonzero on it.
    let failure: unknown;
    const step = (run: () => void) => { try { run(); } catch (e) { failure ??= e; logLine("error", "shutdown cleanup step failed", { ...errFields(e) }, undefined, ts); } };
    step(() => clearProcessContext(reg, logSearch.append, ts));
    step(() => provisioning.stop());
    step(() => stopping.abort());
    step(() => paseoTunnels.stopAll());
    // The 45 s timers of parked collectors would fire into a stopped server.
    for (const timer of idle.values()) step(() => timers.clearTimeout(timer));
    idle.clear();
    for (const c of collectors.values()) step(() => c.stop());
    collectors.clear();
    step(() => history?.close());
    history = undefined;
    // Snapshot: killGroup/exited callbacks mutate the set as procs die.
    for (const d of [...streamProcs]) {
      step(() => d.stopStdout?.());
      if (d.kind === "term") {
        // A keepOnClose terminal whose tab closed is parked here with a live
        // orphan timer: clear it, or it fires into a stopped server.
        step(() => clearOrphan(d));
        step(() => clearTermStall(d, timers));
        step(() => clearEndTimer(d));
        if (d.claimRefresh) { const refresh = d.claimRefresh; d.claimRefresh = null; step(refresh); }
      }
      step(() => endStream(d, d.kind === "term" && d.keepOnClose ? "SIGTERM" : undefined));
    }
    streamProcs.clear();
    for (const proc of sshProcs) step(() => killGroup(proc));
    step(() => server.stop(true));
    if (failure !== undefined) throw failure;
  };
  return managerServer;
}


/** Whether this process was started with SIGHUP ignored. Linux reads `/proc/self/status` with zero spawns; non-Linux reads `sigaction(SIGHUP)` in-process via `bun:ffi` because `posix_spawn` resets `SIGHUP` in spawned child probes on macOS. Unreadable or failed checks count as ignored. */
async function hangupIgnored(): Promise<boolean> {
  try {
    if (process.platform === "linux") {
      const mask = /^SigIgn:\s*([0-9a-f]+)$/m.exec(await Bun.file("/proc/self/status").text())?.[1];
      return mask === undefined || (Number.parseInt(mask.slice(-2), 16) & 1) === 1;
    }
    const { dlopen, ptr } = await import("bun:ffi");
    const lib = dlopen("libSystem.B.dylib", { sigaction: { args: ["i32", "ptr", "ptr"], returns: "i32" } });
    try {
      const act = new BigUint64Array(4);
      return lib.symbols.sigaction(1, null, ptr(act)) !== 0 || act[0] === 1n;
    } finally {
      lib.close();
    }
  } catch { return true; }
}

async function main() {
  // Help/version/usage are handled before loadConfig and before any sortie
  // spawn: they must work with an invalid env, no sortie on PATH, and no
  // network. Only a bare invocation serves.
  const cli = parseCliArgs(expandSeparator(rawArgv(), process.argv.slice(2)));
  // Bun reports a closed pipe (`--help | head`) on process.stdout/stderr asynchronously, as an
  // uncaught stack trace with exit 1. writeSync throws EPIPE here instead, where it is ignored: the
  // reader just stopped reading. Any other write error propagates.
  const cliWrite = (fd: number, text: string): void => {
    try { writeSync(fd, text); } catch (e) { if (errnoCode(e) !== "EPIPE") throw e; }
  };
  if (cli.kind === "help") {
    cliWrite(1, CLI_HELP(packageVersion(), undefined, screenOf(isatty(1), process.env)));
    return;
  }
  if (cli.kind === "version") {
    cliWrite(1, `sortie-manager ${packageVersion()}\n`);
    return;
  }
  if (cli.kind === "usage") {
    cliWrite(2, usageText(cli.message, packageVersion(), screenOf(isatty(2), process.env)));
    process.exit(2);
  }
  // Offline restore proof (docs/recovery.md). Before loadConfig, like help/version: a broken
  // serving env (unknown key, bogus history path) must not be able to make the proof itself fail.
  // sortie is never spawned, and `verifyHistoryFile` opens the source readonly and writes nothing.
  // Exit 0 iff a real restore open would accept the file; exit 1 naming the first failure (privacy
  // gate, integrity, foreign keys, schema pin, missing/empty).
  if (cli.kind === "verify-history") {
    try {
      verifyHistoryFile(cli.source);
    } catch (e) {
      logLine("error", "history verify failed", { source: cli.source, ...errFields(e) });
      process.exit(1);
    }
    logLine("info", "history verify ok", { source: cli.source });
    return;
  }
  let cfg: Config;
  try {
    cfg = loadConfig(process.env);
    scrubOtlpEnv(process.env);
  } catch (e) {
    if (e instanceof ConfigError) {
      // ConfigError messages name the variable and (for paths/ports) the offending spelling, never
      // a secret value: the OTLP token is validated by shape only and its error prints no value.
      logLine("error", "invalid configuration", { ...errFields(e) });
      process.exit(2);
    }
    throw e;
  }
  // Offline history snapshot (docs/recovery.md): open the configured
  // database, write one consistent fsynced copy, exit. No sortie spawn, no
  // listener. Refuses to overwrite (backup's `wx`), so a scheduled job can
  // rotate destinations and alert on a non-zero exit.
  if (cli.kind === "backup-history") {
    if (!cfg.history) {
      logLine("error", "history backup requested but SORTIE_MANAGER_HISTORY is not set", {}, undefined, wallClock(cfg));
      process.exit(2);
    }
    // `MetricHistory` creates an empty database at a path that names none, and in a zero-byte file.
    // Backed up, either would pass as a success and hide a wrong path in a cron job until the
    // restore.
    if (!existsSync(cfg.history.file)) {
      logLine("error", "history backup source does not exist", { history: cfg.history.file }, undefined, wallClock(cfg));
      process.exit(1);
    }
    if (statSync(cfg.history.file).size === 0) {
      logLine("error", "history backup source is empty", { history: cfg.history.file }, undefined, wallClock(cfg));
      process.exit(1);
    }
    let store: MetricHistory | undefined;
    try {
      store = new MetricHistory(cfg.history, () => {}, wallClock(cfg));
      store.backup(cli.dest);
    } catch (e) {
      logLine("error", "history backup failed", { ...errFields(e) }, undefined, wallClock(cfg));
      process.exit(1);
    } finally {
      // Thrown here, a close failure would mask the backup failure named above, or fail a backup
      // that was written.
      try { store?.close(); } catch (e) { logLine("warn", "history backup store close failed", { ...errFields(e) }, undefined, wallClock(cfg)); }
    }
    logLine("info", "history backup written", { dest: cli.dest }, undefined, wallClock(cfg));
    return;
  }
  // The clock `startServer` stamps its lines with. The capture takes it too, so it is installed
  // only now.
  const ts = wallClock(cfg);
  installGlobalErrorCapture(ts);
  // No `logFailure`: the line below names the failure once, with what to do about it.
  const r = await sortieJSON(cfg, ["schema"]);
  if (!r.ok) {
    logLine("error", "cannot run sortie schema", { sortie: cfg.sortie, kind: r.kind, exitCode: r.exitCode, error: `${r.message} (install sortie on PATH or set SORTIE_MANAGER_SORTIE; make demo runs without one)` }, undefined, ts);
    process.exit(1);
  }
  let schema: Schema;
  try {
    schema = parseSchema(r.data);
  } catch (e) {
    logLine("error", "cannot read sortie schema", { sortie: cfg.sortie, ...errFields(e) }, undefined, ts);
    process.exit(1);
  }
  const token = crypto.getRandomValues(new Uint8Array(TOKEN_BYTES)).toBase64({ alphabet: "base64url", omitPadding: true });
  let server: ManagerServer;
  try {
    server = startServer(cfg, schema, token);
  } catch (e) {
    // Bun's bind failure names the `listen` call (a taken port, one below 1024 without the right to
    // it). With a history configured, any other failure is that of `MetricHistory`, which opens
    // after the listener: named `cannot bind`, a corrupt database would send the operator after a
    // free port, and the other way round.
    if (cfg.history && !(e instanceof Error && "syscall" in e && e.syscall === "listen")) {
      logLine("error", "cannot open history database", { history: cfg.history.file, ...errFields(e) }, undefined, ts);
    } else {
      logLine("error", "cannot bind", { host: BIND_HOST, port: cfg.port, ...errFields(e) }, undefined, ts);
    }
    process.exit(1);
  }
  // Bun's default exit on a signal (systemd, launchd, Ctrl-C) leaves the detached collector,
  // terminal and desktop children running. `on`, not `once`: Ctrl-C under `sortie manager` arrives
  // twice (terminal and sortie), and without a listener the second one would end this process in
  // the middle of the cleanup.
  const onSignal = (sig: string) => {
    logLine("info", "shutdown signal", { signal: sig }, undefined, ts);
    try {
      server.stopAll();
    } catch (e) {
      // A child may be left running: exit nonzero, or a supervisor reads this as a clean shutdown.
      try { logLine("error", "shutdown cleanup failed", { signal: sig, ...errFields(e) }, undefined, ts); } catch { /* exit below still ends the listener */ }
      process.exit(1);
    }
    process.exit(0);
  };
  process.on("SIGTERM", () => onSignal("SIGTERM"));
  process.on("SIGINT", () => onSignal("SIGINT"));
  // The terminal window was closed. A listener would undo `nohup`, which has the signal ignored.
  if (!await hangupIgnored()) process.on("SIGHUP", () => onSignal("SIGHUP"));
  // The ready line carries the full effective config (tokens excluded), so that a wrong start
  // (another sortie, an unexpected profiles dir, a budget, history or Nomad setting that a stray
  // .env left off) shows in the log. `readyFields` names the unset ones too.
  logLine("info", "ready", readyFields(cfg, server.port ?? cfg.port, schema), undefined, ts);
  // `sortie manager` reads this line, as spelled here, from stdout and opens the link. The token is
  // in no other output: the logs on stderr can be kept or shared.
  cliWrite(1, signInText(`http://${BIND_HOST}:${server.port}/login#${token}`, packageVersion(), screenOf(isatty(1), process.env)));
}

if (import.meta.main) await main();
