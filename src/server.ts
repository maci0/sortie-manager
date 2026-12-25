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
import { isAbsolute, join } from "node:path";
import { isatty } from "node:tty";
import { assetResponse as assetResponseBase, FONT_CC, ifNoneMatchHits, IMMUTABLE_CC, negotiateJson, REVALIDATE_CC, type AssetCache } from "./assets.ts";
import { buildPage, type BuiltPage } from "./page.ts";
import { IS_EMBEDDED, loadEmbeddedAssets } from "./embedded.ts";
import { BIND_HOST, ConfigError, loadConfig, type Config } from "./config.ts";
import { childEnv, scrubOtlpEnv, sessionEnv } from "./childenv.ts";
import { ageOf, durationMsOf, monoClock, pastMs, wallClock } from "./clock.ts";
import { DESKTOP_SCRIPT, NOVNC_MODULE, NOVNC_ROOT, viewOnlyFilter } from "./desktop.ts";
import { TERM_STALL_MS, clearTermStall, termStall, wsDesktopSend } from "./desktopws.ts";
import { LOGIN_PAGE, refusedPage } from "./loginpage.ts";
import { launchArgv, PROVIDER_NAME, validateHost } from "./launch.ts";
import { termArgv } from "./termargv.ts";
import { cookieOf, dim, MAX_BODY_BYTES, parseBody as body } from "./httpbody.ts";
import { LaunchError } from "./launcherror.ts";
import { Provisioning, PROVISION_RUNTIME_MS } from "./provisioning.ts";
import { copyCount, detachedArgv, launchCopy } from "./copies.ts";
import { parseProbe, probeScript } from "./probes.ts";
import { redact, redactDeep, redactedHead, redactedTail } from "./redact.ts";
import { cancelReader, drainStderr, endStdin, GROUP_SPAWN, collectOutput, killGroup, releaseReader } from "./spawn.ts";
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
/** Bound on one components check/update run (two binary downloads remote-side). The 60 s probe bound would cut a slow-but-healthy download mid-rename; no bound at all pins the dedup claim (refreshed for its life), the fleet slot and an ssh slot on a hung remote curl. */
const COMPONENTS_TIMEOUT_MS = 10 * 60_000;
/** Bound on one `sortie pull` call. `sortie` 0.29 allows up to 15 minutes for local bundle fetch on top of stall-bounded remote bundle transfer; the default 10-minute `sortieJSON` bound would cut a healthy large pull mid-fetch. */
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
/** How long a queued probe waits for a free ssh slot before it is refused like one that finds the queue full. The queue is FIFO, so a waiter behind a full queue of probes at the 60 s probe bound could otherwise wait an hour holding its HTTP handler; the bound turns that into a prompt answer, and the slot accounting below removes the timed-out waiter from the queue so no slot is ever handed to a dead waiter. */
const SSH_WAIT_TIMEOUT_MS = 60_000;
/** Answer of a refused probe. Not `spawn`: nothing is wrong with the sortie binary. */
const SSH_REFUSED = { out: "", err: "too many SSH reads at once, try again", code: -1 } as const;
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
/** Launch dedup window: a retry of one logical launch (lost response, double-click) replays within it; longer than any client retry horizon here. */
const LAUNCH_DEDUP_TTL_MS = 10 * 60_000;
const LAUNCH_DEDUP_MAX = 512;
/** Component-update window: a keyed retry of one logical update replays within it; overlapping unkeyed updates coalesce, a later call runs again. */
const COMPONENTS_DEDUP_TTL_MS = 10 * 60_000;
const COMPONENTS_DEDUP_MAX = 1024;
/** Fleet-action dedup window: a keyed retry of one logical release replays within it; overlapping unkeyed pull/prune/kill coalesce. */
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
 * Document policy for one server: same-origin scripts, styles and fonts only; no framing or
 * objects. `img-src` adds `blob:` for the desktop screenshot download and `data:` for the inline
 * tab icon, neither of which names a network destination; `connect-src` covers fetch
 * and the stats, terminal and desktop sockets, which the page opens only on its own origin over
 * loopback ws — the explicit loopback hosts at this server's bound port, not bare `ws:`/`wss:`,
 * so injected or compromised page code cannot exfiltrate over an arbitrary socket. A hardcoded
 * default port would block every socket on a server run on any other port (`'self'` covers
 * fetch but not the `ws://` URLs the page builds from `location.origin`). The page has no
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

type TermData = { kind: "term"; provisionSlot?: () => void; argv: string[]; cwd?: string; cols: number; rows: number; keepOnClose: boolean; idempotencyKey?: string; launchScopeKey?: string; claimToken?: object; coalesceKey?: string | undefined; coalesceToken?: object | undefined; componentsKey?: string; componentsValue?: Promise<string>; proc?: Subprocess; id?: string; orphan?: unknown; claimRefresh?: (() => void) | null; pipeTerm?: boolean; stopStdout?: () => void; stallTimer?: unknown; inputFailed?: boolean; ended?: boolean; heard?: boolean; end?: () => void; refused?: { message: string; status: number } };
type DesktopData = { kind: "desktop"; id: string; viewOnly: boolean; carry: Uint8Array; inputFailed?: boolean; ended?: boolean; proc?: Subprocess<"pipe", "pipe", "pipe">; stopStdout?: () => void; resumeDesktop?: Array<() => void> | undefined };
type WSData = TermData | StatsData | DesktopData;
/** A WebSocket close reason holds at most 123 bytes of UTF-8 (RFC 6455, section 5.5). */
const CLOSE_REASON_MAX = 123;
/** Login throttling: the only credential is a per-start bearer token, so refused sign-ins are
 * capped in a sliding window. Past the cap every sign-in (right token included) is refused
 * until the window slides past — a guessing burst slows to the window rate, and the operator's
 * own link still works once the burst passes. Loopback-only, so this is defense in depth on
 * top of a 256-bit token, never a lockout the operator cannot wait out. */
const LOGIN_MAX_FAILURES = 10;
const LOGIN_WINDOW_MS = 60_000;
/** OTLP bearer throttling: same shape as login (10 failures / 60 s), so an
 * uncapped bearer guesser cannot probe the ingest credential at line rate.
 * The refusal is the same 401 as a bad bearer. (Constants, not state: declared
 * beside the login pair they mirror.) */
const OTLP_MAX_FAILURES = 10;
const OTLP_WINDOW_MS = 60_000;
/** Session-cookie bound: a stolen cookie stops working a week after this server
 * start even if the process keeps running. The login cookie carries it as `Max-Age`,
 * which counts from sign-in, so the browser may keep the cookie longer than it is good
 * for, never shorter. Expiry is judged server-side (`startedAt` below), never from
 * the cookie's own attributes: a crafted cookie cannot extend itself. */
const SESSION_MAX_MS = 604_800_000;
const SESSION_COOKIE_MAX_AGE_S = SESSION_MAX_MS / 1000;
/** Carries the failed `sortie nomad start` result to the route handler, which maps it to
 * its own 502: the kind/exitCode/message ride along so the operator log names why the
 * start failed instead of a bare "Cannot start managed Nomad". The page message stays
 * the bare form (a spawn failure would name the configured binary path). */
class ManagedNomadStart extends Error {
  readonly result: Exclude<SortieResult, { ok: true }>;
  constructor(result: Exclude<SortieResult, { ok: true }>) {
    super(`sortie nomad start failed (${result.kind}, exit ${result.exitCode}): ${result.message}`);
    this.name = "ManagedNomadStart";
    this.result = result;
  }
}

/* `json`/`fromSortie`/`bad` are per-server closures inside `startServer` (they carry that
 * server's port-scoped security headers); see the definitions there. */

/** Digest of a presented credential, compared against the server token's precomputed digest.
 * Hashing first keeps the compare constant-time at every input length: timingSafeEqual
 * needs equal lengths, and a length short-circuit would leak the token length by timing. */
function digestOf(a: string): Uint8Array {
  return new Bun.CryptoHasher("sha256").update(a).digest();
}

/** Dedup hash over one logical launch (`{argv, cwd, count}`): NFC-normalized, so the NFC
 * and NFD spellings of one message, argument or directory hash alike and a retry under the
 * other spelling dedups instead of provisioning a second machine. The spawned argv stays
 * byte-verbatim; only this identity digest folds. Both transports (POST /api/launch and
 * the /ws/launch terminal) hash through here so the cross-transport guard compares like
 * with like. */
function launchHash(argv: string[], cwd: string, count: number): string {
  return new Bun.CryptoHasher("sha256")
    .update(JSON.stringify({ argv: argv.map((a) => a.normalize("NFC")), cwd: cwd.normalize("NFC"), count }))
    .digest("hex");
}

/** Bounded route label for a request target, or "other" when it does not parse. */
function requestRoute(req: Request): string {
  try { return routeOf(new URL(req.url).pathname); } catch { return "other"; }
}

type ManagerServer = Server<WSData> & { stopAll(): void };

export function startServer(cfg: Config, schema: Schema, token: string, regIn?: Registry): ManagerServer {
  // The ingest bearer lives in cfg, never in a child env: every non-terminal spawn
  // passes `childEnv(process.env)`, which strips every folded `SORTIE_MANAGER_*`
  // spelling, and terminals pass `sessionEnv` (the same strip plus TERM). Scrubbing
  // every folded token spelling from the process env here is defense in depth
  // only, never the mechanism.
  scrubOtlpEnv(process.env);
  // Cache lifetimes, token-rate spans, probe/HTTP durations and uptime all measure elapsed
  // time, so they share this one clock: the default is monotonic (a wall-clock step would
  // stretch a 45 s journal TTL by the step, or void it), and a test drives it instead.
  const now = monoClock(cfg);
  const ts = wallClock(cfg);
  // Session birth on the same clock (monotonic by default, injected in tests):
  // the cookie bound above is judged against this stamp, and `ageOf` floors a
  // stepped-back reading at 0 so a backward step never extends the session and
  // never voids it early.
  const startedAt = now();
  // Every server-scope deadline below (WS stall teardown, orphan grace, idle park,
  // claim heartbeat, provision kill, Paseo readiness) fires off this one queue, so a
  // seeded replay advances simulated time once and settles them all; production omits
  // `cfg.timers` and keeps real timers.
  const timers: CollectTimers = cfg.timers ?? REAL_TIMERS;
  // The orphan grace is armed on a raw setTimeout below: a value past MAX_TIMER_MS
  // (or non-finite/negative) clamps to 1 ms and reaps a healthy keepOnClose client
  // at once, like the deadline constructors in collector/provisioning/paseo refuse.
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
  // `let`: a configured port of 0 binds ephemeral; `secHeaders` (and the host/origin
  // allowlists below) are re-scoped to the bound port after the listen call, or every
  // request bearing the real port's Host would 421.
  let secHeaders = securityHeaders(cfg.port);
  // One encoder per server for the polled GET replies below: `json` runs per poll per
  // client, and a fresh `TextEncoder` per call only buys allocation; encoding is
  // stateless, so the instance is safe to share (the login/page bytes keep their own
  // one-shot encodes, which run once per server).
  const encoder = new TextEncoder();
  const json = (body: unknown, status = 200, req?: Request): Response => {
    // GET replies must revalidate before reuse (private, no-cache + strong ETag), so the
    // head's fetch preloads (/api/meta, /api/sessions) can be reused by boot's first fetch
    // instead of discarded under no-store. Non-GET replies keep no-store: a POST result
    // must never be served from cache. The ETag covers the identity body; a status-200
    // whose If-None-Match matches answers 304 (empty body, ETag + Cache-Control kept).
    if (req && req.method === "GET" && status === 200) {
      const bytes = encoder.encode(JSON.stringify(body));
      const etag = `"${new Bun.CryptoHasher("sha256").update(bytes).digest("hex").slice(0, 16)}"`;
      const headers = new Headers({ "cache-control": "private, no-cache", etag, vary: "Accept-Encoding", ...secHeaders });
      if (ifNoneMatchHits(req.headers.get("if-none-match"), etag)) return new Response(null, { status: 304, headers });
      headers.set("content-type", "application/json");
      return new Response(bytes as BodyInit, { status, headers });
    }
    return Response.json(body, { status, headers: { "cache-control": "no-store", ...secHeaders } });
  };
  const fromSortie = (r: SortieResult, req?: Request): Response => {
    // Success data is displayed remote text too (ls/status/pull/rm/prune/doctor): redactDeep
    // cleans every string so a credential sortie printed cannot ride to the browser verbatim.
    if (r.ok) return json(redactDeep(r.data), 200, req);
    // Usage errors are the caller's fault; everything else is sortie or the machine failing.
    // Messages carry sortie/remote stderr verbatim: redact credential-shaped values like every
    // other displayed remote tail (probes, components), keeping the error shape unchanged.
    // A spawn failure names the configured binary path (and the failure detail repeats it:
    // `posix_spawn '<path>'`), a local install fact the page does not need: collapse the
    // whole message to the bare form; the operator log line keeps the detail.
    const message = r.kind === "spawn" && r.message.startsWith("cannot run ") ? "cannot run sortie" : r.message;
    return json({ error: { kind: r.kind, message: redact(message) } }, r.kind === "usage" ? 400 : 502);
  };
  // Redact like `fromSortie`: a LaunchError/ProfileError message can embed a
  // caller-supplied path or value (`existing()` names the checked path and the
  // fs cause), and a credential-shaped substring must not ride the 400 verbatim.
  // `admission.message` reaches here too (the launch-budget refusal).
  const bad = (message: string, status = 400): Response => json({ error: { kind: "usage", message: redact(message) } }, status);
  // Refused-login timestamps (this server's clock) for the throttle below; pruned on each login
  // attempt, so the list never outgrows the window.
  const loginFailures: number[] = [];
  // OTLP bearer-failure timestamps (this server's clock), pruned on each POST
  // like the login list above.
  const otlpFailures: number[] = [];
  // Wire compression for the polled read replies and the fixed login page (assets.ts
  // negotiateJson): applied at the one /api finish point and once for the login page,
  // GET only, at/above the floor, so every GET list (sessions, gauntlet, history, logs)
  // shrinks on the repeated polls and the pre-auth first page (12 KB) does not ship
  // identity either, without a caller-by-caller fork. Interactive POST replies and
  // small errors stay identity: their bodies are tiny and already acted on. A
  // negotiated GET body carries Vary even when it falls back to identity (no
  // accepted encoding, sub-floor, or codec failure), so a shared cache keys it
  // per encoding exactly like a compressed one; POST replies never negotiated.
  const compressJson = async (req: Request, res: Response, rid?: string): Promise<Response> => {
    if (req.method !== "GET" || res.status === 304) return res;
    const ct = res.headers.get("content-type") ?? "";
    if (!ct.includes("application/json") && !ct.includes("text/")) return res;
    try {
      const bytes = new Uint8Array(await res.clone().arrayBuffer());
      const { body, encoding } = await negotiateJson(req, bytes, ts);
      if (!encoding) {
        const headers = new Headers(res.headers);
        headers.set("vary", "Accept-Encoding");
        return new Response(body as BodyInit, { status: res.status, headers });
      }
      const headers = new Headers(res.headers);
      headers.set("content-encoding", encoding);
      headers.set("vary", "Accept-Encoding");
      headers.set("content-length", String(body.byteLength));
      return new Response(body as BodyInit, { status: res.status, headers });
    } catch (e) {
      // Identity fallback is the correct answer, but a compressor fault must not
      // vanish: name the route and cause so a wedged codec pivots here.
      logLine("warn", "response compression failed, serving identity", { ...(rid ? { rid } : {}), route: requestRoute(req), ...errFields(e) }, undefined, ts);
      return res;
    }
  };
  // The token's digest is fixed for the server's life: precompute it once instead of
  // re-hashing the token on every authed request (denied/hasSession/login all compare
  // against it). The candidate still hashes per request, so the compare stays constant-time.
  const tokenDigest = digestOf(token);
  // The ingest bearer is a narrower principal than the session (trace submission
  // only, never cockpit reads or controls), so its digest stays its own even when
  // the operator sets the same string for both: collapsing them would silently
  // disable ingest (`otlpDigest` null) while `/api/meta` still reports it on.
  const otlpDigest = cfg.otlpToken ? digestOf(cfg.otlpToken) : null;
  const logSearch = new LogSearch();
  const reg = regIn ?? new Registry(now);
  // A caller-supplied registry with no clock of its own reads this server's clock too:
  // uptime must not run on a second real clock a test's injected `cfg.now` cannot advance.
  reg.bindClock(now);
  // Process default for work with no request ALS (stream callbacks, provisioning retries,
  // global escapes): their sortie counts and failure lines land on this server's registry
  // and log ring instead of vanishing (`requestctx.ts`). Cleared in `stopAll` below.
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
  /** Sends a terminal its exit code and closes its socket. Firefox drops every frame it gets together with the close while it
   *  is still opening the socket, so the page lost both the output and the code of a program that ended at once. The page sends
   *  its size when the socket opens: the close waits for that. */
  const sendExit = (ws: ServerWebSocket<WSData>, d: TermData, code: number, close: number, reason: string): void => {
    ws.send(JSON.stringify({ t: "exit", code }));
    d.end = () => { if (ws.readyState === WebSocket.OPEN) ws.close(close, reason); };
    if (d.heard) d.end();
    else timers.setTimeout(d.end, EXIT_CLOSE_MS);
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
      // `logFailure` logs the failure once with rid/duration/kind; a caller-side second
      // line here read as two failures for one `info` call and doubled every outage.
      const r = await readSortie(["info"], { timeoutMs: 5_000, maxBytes: 8192 });
      if (!r.ok) return null;
      // sortie 0.33.1 and later counts the records it can read and warns about the rest; each of those can be a machine.
      if (r.warnings) throw new Error(r.warnings.join("; "));
      const sessions = (r.data as { sessions?: unknown } | null)?.sessions;
      return typeof sessions === "number" && Number.isSafeInteger(sessions) && sessions >= 0 ? sessions : null;
    });
  };
  const componentUpdates = new DedupLedger<string>(COMPONENTS_DEDUP_TTL_MS, COMPONENTS_DEDUP_MAX, now);
  // Keyed retries replay (release); unkeyed duplicates coalesce while in flight (release, pull, prune, kill).
  const fleetActions = new DedupLedger<SortieResult>(FLEET_ACTION_DEDUP_TTL_MS, FLEET_ACTION_DEDUP_MAX, now);
  const killActions = new DedupLedger<{ ok: true } | { ok: false; message: string }>(FLEET_ACTION_DEDUP_TTL_MS, FLEET_ACTION_DEDUP_MAX, now);
  // Profile writes: a keyed PUT/DELETE retry replays its settled outcome (a lost
  // response must not re-trash the prior script or resurrect a deleted profile by
  // replaying an earlier PUT); unkeyed duplicates coalesce only in flight.
  const profileActions = new DedupLedger<string>(FLEET_ACTION_DEDUP_TTL_MS, FLEET_ACTION_DEDUP_MAX, now);
  const nomadActions = new DedupLedger<Awaited<ReturnType<typeof nomad>>>(NOMAD_DEDUP_TTL_MS, NOMAD_DEDUP_MAX, now);
  // Managed `sortie nomad start` is one convergent ensure shared by every run/stop
  // submit: concurrent submits for different jobs coalesce onto a single start
  // instead of racing the same spawn, while a settled start is spent so the next
  // deliberate submit re-ensures availability. Keyed replays of nomadActions never
  // reach it, and a failed start rejects every joiner with its own 502 below.
  const nomadStarts = new DedupLedger<SortieResult>(NOMAD_DEDUP_TTL_MS, NOMAD_DEDUP_MAX, now);
  // Terminal launches claim here instead of the provisioning queue: a terminal result is a live stream,
  // not a replayable JSON body, so the two transports keep separate key spaces — but they peek
  // each other's in-flight hash scope (see the launch guards below), so the same logical launch
  // arriving on both transports at once provisions one machine, not two.
  const wsLaunches = new DedupLedger<string>(LAUNCH_DEDUP_TTL_MS, LAUNCH_DEDUP_MAX, now);
  const journals = new Map<string, { at: number; answer: Promise<RunStats | { error: string }> }>();
  /** Live streaming spawns (see STREAMING_MAX): claimed before each spawn, released in the `exited` handler. A socket close only kills the child (or, for `keepOnClose`, arms the orphan grace); the exit that follows does the release. */
  let streamingLive = 0;
  /** Live terminal/desktop procs, so `stopAll` kills them as it stops collectors (see stopAll). */
  const streamProcs = new Set<TermData | DesktopData>();
  /** Running ssh probes, killed by `stopAll` too: their timeouts end with this process. */
  const sshProcs = new Set<Subprocess>();
  // `streamSlot`/`streamDone` own only the server's cap counter. The registry live
  // gauge is claimed by the concrete spawn paths (`streamStart` on spawn, `streamEnd`
  // on exit) so one claim cannot double-count gauge and total.
  // Room check only (no increment): telemetry collectors claim their slot in
  // `takeSlot` (`onClaim` below) at first spawn and re-claim it on a revive
  // after `stop()`, so the increment lives with the acquire, not construction.
  const streamRoom = (): boolean => {
    if (streamingLive >= STREAMING_MAX) idle.keys().next().value?.stop();
    return streamingLive < STREAMING_MAX;
  };
  const streamSlot = (): boolean => {
    if (!streamRoom()) return false;
    streamingLive++;
    return true;
  };
  /** A telemetry collector's slot claim (`Collector.takeSlot`): the increment twin of its `onRelease`'s `streamDone`, and the cap's enforcement point. The `streamRoom` check at collector construction cannot own the cap: a retry timer or a revive after `stop()` re-claims long after that check, and an unconditional increment there let live streams overshoot STREAMING_MAX by one per re-claiming collector. Checking and claiming in this one synchronous turn keeps the count exact; a full cap evicts one parked idle collector first (its `stop()` releases synchronously), then refuses if still full. */
  const streamClaim = (): boolean => {
    if (streamingLive >= STREAMING_MAX) idle.keys().next().value?.stop();
    if (streamingLive >= STREAMING_MAX) return false;
    streamingLive++;
    return true;
  };
  const streamDone = (): void => {
    streamingLive = Math.max(0, streamingLive - 1);
  };

  let sshFree = SSH_PARALLEL;
  // FIFO waiters behind a head index, not `shift()`: dequeue is O(1) instead of an
  // O(queue) memmove per probe completion (the queue bounds at SSH_MAX_WAITING, and
  // the memmove ran on every probe, fleet-wide, under load). The consumed prefix is
  // dropped whole once it dominates, so the array never grows past the bound.
  const sshWaiting: (() => void)[] = [];
  let sshHead = 0;
  const sshWaitingCount = (): number => sshWaiting.length - sshHead;
  /** One `sortie ssh ID -- SCRIPT` run to completion, at most SSH_PARALLEL at a time. Never rejects: a failed spawn or a timeout is a result, so one machine cannot poison a cached fleet answer or strand a semaphore slot. Failures log once here, at warn. */
  async function sshProbe(id: string, script: string, kind: SshKind = "probe", input?: string, probeTimeoutMs: number = SSH_PROBE_TIMEOUT_MS): Promise<{ out: string; err: string; code: number; spawn?: boolean }> {
    // Captured here, not re-read per log line: the probe may outlive the wait below.
    const probeRid = ridField();
    if (sshFree > 0 && sshWaitingCount() === 0) sshFree--;
    else if (sshWaitingCount() >= SSH_MAX_WAITING) {
      // Refused, not queued: the caller still gets a prompt answer (callers render a failed probe),
      // and no handler is held for a wedged fleet's backlog. TTL caches evict every failure, so the
      // next ask retries.
      reg.sshRefused(kind);
      logLine("warn", "ssh probe refused: queue full", { ...probeRid, id, kind, waiting: sshWaitingCount() }, undefined, ts);
      return SSH_REFUSED;
    } else {
      // FIFO: a caller arriving while waiters exist queues behind them instead of stealing a freed slot.
      reg.sshQueued(kind);
      // The wait is bounded (`SSH_WAIT_TIMEOUT_MS`, off the injected timer seam like every
      // other deadline): a waiter whose slot never frees (every running probe wedged to
      // its own 60 s bound, back to back) would otherwise hold its HTTP handler for the
      // queue's drain time. A timed-out waiter removes itself from the queue before
      // answering, so the finally below can never hand it a slot it no
      // longer owns and strand that slot on a probe that already answered.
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
            // Removing a queued waiter compacts the consumed prefix: indices before
            // `sshHead` are already-dequeued slots, so splice only at/after the head
            // and drop the prefix when a removal empties the consumed run.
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
        // A missing sortie binary is an answer, not a crash: callers already render a failed probe.
        // Log it like every other probe failure: a fleet-wide spawn outage otherwise shows only as
        // cached per-machine errors, and a TTL-evicted answer retries on every poll with no trace.
        reg.sshEnd("spawn", ageOf(now(), started) / 1000, kind);
        logLine("warn", "ssh probe failed", { ...probeRid, id, kind, exitCode: -1, outcome: "spawn", ...errFields(e) }, undefined, ts);
        // The `cannot run` prefix matches sortieJSON's spawn errors, so callers can tell a
        // machine that is down from a binary that is missing (see the /api/gauntlet handler).
        // Bare form only: the detail repeats the configured binary path (`posix_spawn '<path>'`),
        // a local install fact the page never needs; the log line above keeps it via errFields.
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
      // Hand the slot straight to the next waiter; it stays dequeued, so the queue never grows stale.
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
    // Settled entries above all land within the TTL today, but a clock past every
    // entry's age (injected clocks, a long-idle server) keeps them all if no ask
    // ever arrives; the fleet bound caps the survivor set regardless.
    if (cache.size > MAX_FLEET_IDS) {
      let excess = cache.size - MAX_FLEET_IDS;
      for (const [k, v] of cache) {
        if (excess <= 0) break;
        if (v.settled) { cache.delete(k); excess--; }
      }
    }
  }

  /**
   * TTL cache shared by journal, scrape and ls: concurrent and recent asks share one promise.
   * A settled answer matching `evict` (spawn failures, probe errors) drops its own entry at once,
   * so a failure never poisons the TTL; other failures stay cached, so a broken remote cannot turn
   * every ask into a fresh probe. `current()` in `make` is false once this entry was superseded.
   */
  function ttlCached<V>(
    cache: Map<string, { at: number; answer: Promise<V>; settled?: boolean }>,
    key: string,
    ttlMs: number,
    make: (current: () => boolean) => Promise<V>,
    evict: (v: V) => boolean,
  ): Promise<V> {
    const hit = cache.get(key);
    // An in-flight entry joins concurrent asks even past its TTL (a slow probe outlives it:
    // scrape 10s < ssh 60s timeout): expiring it here would run a duplicate probe.
    if (hit && (!pastMs(now(), hit.at, ttlMs) || !hit.settled)) return hit.answer;
    pruneExpired(cache, ttlMs);
    // Claim the key before make() runs, so a duplicate arriving during make()'s synchronous
    // prefix joins this entry. `answer` starts as a deferred settled by the chain below: a
    // joiner in that prefix reads the deferred, never an unfilled placeholder, and the chain
    // resolves it through the entry's own handlers.
    let settleEntry!: (v: V) => void;
    let failEntry!: (e: unknown) => void;
    const deferred = new Promise<V>((resolve, reject) => {
      settleEntry = resolve;
      failEntry = reject;
    });
    // A prefix joiner that never awaits its snapshot (the first caller returned
    // synchronously past the claim) must not leave a rejection unobserved: the
    // chain below rethrows to every real joiner, and this arm names the orphan
    // instead of swallowing it into the void. Log, do not suppress silently.
    // One orphan line per failed probe, not one per promise arm: `orphanLogged`
    // guards both arms below (the deferred the prefix joiner holds and the chain
    // every later joiner holds settle with the same rejection), so a fleet-wide
    // outage logs `route` once instead of twice per machine per poll. A prefix
    // joiner who does await still gets the rejection itself; only the duplicate
    // orphan line is folded.
    let orphanLogged = false;
    const logOrphan = (e: unknown): void => {
      if (orphanLogged) return;
      orphanLogged = true;
      logLine("warn", "ttl cache probe failed with no awaiting joiner", { route: key, ...errFields(e) }, undefined, ts);
    };
    void deferred.catch(logOrphan);
    const entry: { at: number; answer: Promise<V>; settled?: boolean } = { at: now(), answer: deferred };
    const current = () => cache.get(key) === entry;
    cache.set(key, entry);
    // The TTL runs from when the probe started (entry.at above), not from completion: callers
    // space their probes by it, and the token-rate span is measured between completion stamps
    // recorded inside `scrape`, so a completion-based TTL would let a slow probe stretch the
    // spacing past the span. The `settled` flag still lets an in-flight probe outlive its TTL.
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
    // A rejected chain with no joiner of its own must not go unhandled; and the deferred a
    // prefix joiner captured settles with the chain, exactly once. The no-joiner arm
    // logs (the deferred arm above covers a prefix joiner): a probe that fails before
    // any caller awaits must still leave an operator trace, not a silent eviction.
    void chained.catch(logOrphan);
    void chained.then(settleEntry, failEntry);
    // Joiners after this point get the chain itself (settled/at/evict state lives there);
    // a prefix joiner already holds the deferred, which now mirrors it.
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
      // The fleet bound is a hard cap, not only a sweep trigger: past it, the oldest
      // stale reading goes first (the map is insertion-ordered, and a refresh
      // re-inserts its id), and any survivor past the keep window goes with it, so a
      // stream of one-shot machines cannot push the map past the bound for the
      // server's life. A full expired-scan stays behind the bound: O(fleet) per miss
      // was the cost this guard exists to avoid.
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
      // Record only if this scrape is still the cached one: a superseded scrape must not write stale readings.
      // The reading is stamped when the probe answered, not when its make() started: the counter was
      // read remotely during the probe, after any queue wait in sshProbe, and ratePerS divides the
      // counter gain by the span between stamps, so a start stamp understates/overstates the span
      // by the variable queue-plus-probe latency (up to the 60 s probe deadline against a 60 s span).
      if (current()) {
        const next = addReading(readings.get(id) ?? [], now(), code === 0 ? counterSum(out, TOKENS_METRIC, OUTPUT_TOKENS) : null, RATE_KEEP_MS);
        if (next.length) readings.set(id, next);
        else readings.delete(id);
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
    // Identity-checked delete: a finally that runs after a successor entry for this key
    // was installed must not evict the successor's in-flight probe (the ttlCached rule).
    const request = sshProbe(id, script, paseo ? "paseo" : "probe")
      .finally(() => { if (pendingProbes.get(key) === request) pendingProbes.delete(key); });
    pendingProbes.set(key, request);
    return request;
  }

  const paseoTunnels = new PaseoTunnels(cfg.sortie, undefined, ts, timers);
  const readPaseo = async (id: string) => {
    const r = await sshProbe(id, paseoProbe(id), "paseo");
    const info = r.code === 0 ? parsePaseoProbe(r.out) : null;
    // The forward-start path folds every probe failure (non-zero exit, timeout,
    // unparseable line when the daemon is up) into its bare 502; name the cause
    // here like the GET paseo handler does, or a wedged daemon start reads
    // identically to a refused port. `sshProbe` already logged spawn/timeout/
    // non-zero exits; this arm reaches only a code-0 answer that did not parse.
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
    await Promise.all(forwards.filter((id) => !rows.some((row) => row?.id === id)).map(async (id) => {
      const s = await readSortie(["status", "--", id], { logFailure: false });
      if (!s.ok && s.kind === "not_found") paseoTunnels.stop(id);
    }));
    // `<id>: machine status unknown: …` of a listed machine can differ on every poll, and its page shows it.
    const listed = new Set(rows.map((row) => row?.id));
    const warnings = r.warnings?.filter((w) => !listed.has(w.slice(0, w.indexOf(": ")))) ?? [];
    for (const warning of warnings) if (!lsWarned.includes(warning)) logLine("warn", "sortie ls warning", { ...ridField(), warning }, undefined, ts);
    lsWarned = warnings;
    return { ok: true, data: r.data, ...(warnings.length ? { warnings } : {}) };
  }

  const lsCache = new Map<string, { at: number; answer: Promise<SortieResult> }>();
  function lsCached(): Promise<SortieResult> {
    // Was this ask served from an already-settled cache entry? Captured synchronously, before ttlCached can settle a fresh probe under this same call.
    const replay = (lsCache.get("ls") as { settled?: boolean } | undefined)?.settled === true;
    let fresh = false; // a settled entry past its TTL is replaced, not replayed
    const answer = ttlCached(lsCache, "ls", LS_TTL_MS, () => { fresh = true; return lsFresh(); }, (r) => !r.ok && r.kind === "spawn");
    // A cached non-spawn failure (remote/internal/protocol) replays for LS_TTL_MS with no fresh probe and no fresh sortie line: each replay re-logs under the asking request's rid so its 502 pivots to the cause (the fresh serve already logged inside sortieJSON under the probing request's rid; a falsy replay joins that flight and adds nothing). Spawn failures evict at once and never replay.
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
  };

  // Last merged fleet page, memoised on the scrape objects it was built from: `scrape` serves
  // the same object within its TTL (failures evict at once), so a repeat /metrics within the
  // TTL re-renders nothing — the merge+render of every machine's page was paid per scrape even
  // though the inputs had not changed (measured ~100ms CPU for a 20-machine fleet).
  type LsItem = { id: string; backend?: string; profile: string; machine: string; repo: string | null };
  let fleetMemo: { texts: string[]; up: number[]; ids: string[]; repos: string[]; body: string } | null = null;
  // The machine-info inventory rendered beside the fleet page, memoised on the fleet
  // rows it came from: within the `ls` TTL the same rows arrive object-identical, so a
  // repeat scrape re-renders nothing (the per-row addPage+render was paid per scrape
  // even when the fleet had not changed; measured ~2 ms for a 512-machine fleet).
  let inventoryMemo: { fleet: LsItem[]; body: string } | null = null;
  /** Every running gauntlet machine's page, labeled with machine and repo, plus whether each answered. Not the finished ones: a provider may have recycled such a machine, and each scrape would wait for it. Fleet data only: unauthenticated scrapes get `selfMetrics` instead. */
  async function fleetMetrics(): Promise<string> {
    const ls = await lsCached();
    if (!ls.ok) {
      // Name the fleet inventory failure at its source: the /metrics handler's 500
      // line cannot pivot to which dependency failed (ls spawn/protocol) or on
      // which request the cached failure replayed, so the scrape reads as a
      // server fault with no cause in the log beside the rid.
      logLine("warn", "fleet metrics inventory failed", { ...ridField(), cmd: "ls", kind: ls.kind, exitCode: ls.exitCode, error: redactedTail(ls.message, 1000) || null }, undefined, ts);
      throw new Error(`sortie ls: ${ls.message}`);
    }
    const fleet = (ls.data as { items?: LsItem[] }).items ?? [];
    const items = fleet.filter((i) => i.profile === "gauntlet" && i.machine === "running");
    const pages = await Promise.all(items.map((i) => scrape(i.id)));
    // Requests that overlap share one probe, and sshProbe's own line carries only the first one's rid:
    // name each dead machine under this rid too, or its scrape_up 0 pivots to nothing. No failure is cached.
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

  /** This process's own series only (RED and SSH outcomes, log.ts). No fleet data and no SSH fan-out, so the cookie-free Prometheus scrape can read it. */
  function selfMetrics(): string {
    const self: string[] = [];
    reg.renderInto(self);
    return self.join("\n") + (self.length ? "\n" : "");
  }

  /** True once a session this server minted has aged past `SESSION_MAX_MS`. Aged on this
   * server's own clock from `startedAt`, never from a cookie attribute; `ageOf` floors a
   * stepped-back clock at 0, so a backward step keeps a fresh session and a forward step
   * past the bound expires it. */
  function sessionExpired(): boolean {
    return ageOf(now(), startedAt) >= SESSION_MAX_MS;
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

  /** The fixed login page's bytes, encoded once: negotiating per request would re-compress the same 12 KB on every sign-in. */
  const loginBytes = new TextEncoder().encode(LOGIN_PAGE);

  /** The fixed login page (same bytes every sign-in) with the asset rank: br chose 4.3 KB over 12 KB identity in the 2026-12-25 sizing, zstd/gzip next, identity on any failure. `no-store` is unchanged; Vary rides on identity too, so a shared cache keys the page per encoding. */
  async function loginPageResponse(req: Request): Promise<Response> {
    const headers = new Headers({ "content-type": "text/html; charset=utf-8", "cache-control": "no-store", vary: "Accept-Encoding", ...loginHeaders(serverPort) });
    try {
      const { body, encoding } = await negotiateJson(req, loginBytes, ts, true);
      if (!encoding) return new Response(loginBytes as BodyInit, { headers });
      headers.set("content-encoding", encoding);
      headers.set("vary", "Accept-Encoding");
      headers.set("content-length", String(body.byteLength));
      return new Response(body as BodyInit, { headers });
    } catch (e) {
      // Identity is the correct fallback, but a wedged codec serving every
      // sign-in uncompressed must leave a trace like the /api arm does.
      logLine("warn", "login page compression failed, serving identity", { route: "/login", ...errFields(e) }, undefined, ts);
      return new Response(loginBytes as BodyInit, { headers });
    }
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
  // Cache by resolved file name, never by request pathname: hashed-variant URLs are
  // attacker-chosen (any [A-Za-z0-9_-]+ suffix before .woff2 matches fontBaseOf), so a pathname key
  // would hold one copy of the same bytes per distinct URL without bound (unbounded copies of three files).
  // The canonical file is also the asset-cache key, so ETag/304 identity is unchanged.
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
      // A checked-in font missing at runtime is a broken install, not a missing URL:
      // log it (once per file, since successes cache and failures do not) so the 404 is diagnosable.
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
    // Concurrent first requests share one build+rewrite: the promise is claimed
    // before the first await, so a second caller cannot rewrite pageHtmlCache from
    // under the first's return of `pageHtmlCache` (which would serve a torn read
    // of the modulepreload insertion) or double-encode pageHtmlBytes.
    if (pageHtmlPromise) return pageHtmlPromise;
    const build = (async (): Promise<string> => {
      // Bundle HTML references chunks relatively ("./chunk-x.js"); the page is served at "/", so make them absolute.
      const built = await bundle();
      let html = built.html
        .replaceAll('href="./chunk-', 'href="/chunk-')
        .replaceAll('src="./chunk-', 'src="/chunk-')
        .replaceAll('href="./fonts/', 'href="/fonts/')
        .replaceAll('href="./b612-', 'href="/b612-');
      // Modulepreload the entry beside its script tag: the browser queues it at script
      // priority for the same fetch. Without it, discovery waits for the HTML parse to
      // reach the script tag (after CSS + font preloads). The hashed name comes from the
      // rewritten document itself, so it cannot drift from the served chunk.
      // The lanes chunk (web/lanes.ts) and the insights chunk (web/insights.ts, the
      // dashboard) modulepreload at low priority beside it: both are lazy-imported on
      // the first fleet paint (drawTopology, renderDashboard), so without these hints
      // each is discovered only after the entry parses and the fleet answer lands,
      // waterfalling the grouped-machines panel and the dashboard behind both (the
      // fleet list and topology canvas paint from the entry meanwhile). Low priority
      // keeps them off the entry/CSS critical path; the names are read from the built
      // entry bytes, so they cannot drift from the served chunks. The insights hint
      // covers its full static closure (from-imports and side-effect imports,
      // transitively): importing the chunk executes them all, so leaving any out
      // would reintroduce the waterfall one hop deeper.
      const entryChunk = /src="\/(chunk-[A-Za-z0-9_-]+\.js)"/.exec(html)?.[1];
      if (entryChunk) {
        // The entry lazy-imports both chunks (`import("./chunk-….js")`) among many, so
        // pick them out of the built graph by the markup they render ("#map-view" for
        // lanes, the "Needs attention" dashboard card for insights); a missing or
        // renamed chunk simply skips its hint.
        const decoder = new TextDecoder("utf-8"); // explicit like `spawn.ts`: built assets are UTF-8 by construction
        const entryText = decoder.decode(defined(built.assets.get(entryChunk)));
        const lazyTexts = new Map<string, string>();
        for (const lazy of new Set([...entryText.matchAll(/import\("\.\/(chunk-[A-Za-z0-9_-]+\.js)"\)/g)].map((m) => defined(m[1])))) {
          const bytes = built.assets.get(lazy);
          if (bytes) lazyTexts.set(lazy, decoder.decode(bytes));
        }
        const preloadLow = (name: string): string => `<link rel="modulepreload" href="/${name}" fetchpriority="low">`;
        // Hint names collected set-wise, emitted in codepoint order at the
        // tag below: `lazyTexts` discovery order is Bun.build's chunk
        // enumeration order, so the served page bytes (and the page-build
        // reproducibility test's two-build diff) otherwise ride on the
        // bundler's internal ordering instead of an explicit sort. The
        // high-priority entry tag still leads; every low hint follows in
        // name order, closure deps included.
        const hintNames: string[] = [];
        const hint = (name: string): void => { hintNames.push(name); };
        for (const [lazy, text] of lazyTexts) if (text.includes("#map-view")) hint(lazy);
        // The telemetry chunk (web/telemetry.ts, is mountTelemetry) is lazy-imported
        // on first pick: modulepreload it low beside the entry (3.8 KB, ~1.4 KB br).
        for (const [lazy, text] of lazyTexts) if (text.includes("TelemetryHistory") && text.includes("mountTelemetry")) hint(lazy);
        // The desktops wall (web/wall.ts) is lazy-imported at the first dashboard paint
        // (paintDashboard appends it without awaiting, so the insights cards paint
        // first): modulepreload it low beside the entry (~2 KB) so the card lands
        // with the dashboard instead of waterfalling a hop behind the entry parse.
        // No wall stream connects until "Show desktops" is pressed.
        for (const [lazy, text] of lazyTexts) if (text.includes("wall-screen")) hint(lazy);
        // The plain-graphics chunk (web/viz/potato.ts, the Canvas 2D renderer string)
        // is lazy-imported by mountPotato on the first graphics mount: modulepreload
        // it low beside the entry (~4.4 KB) so the interim/fallback paint lands with
        // the fleet instead of waterfalling a hop behind the entry parse. A missing
        // or renamed chunk simply skips its hint, like the lanes marker above.
        for (const [lazy, text] of lazyTexts) if (text.includes('"Canvas 2D"') && text.includes("PotatoTopology")) hint(lazy);
        // The distro-mark chunk (web/distro.ts, distroIcon) is deliberately not
        // preloaded: it is ~23 KB raw / ~9 KB br on every load, but only a machine
        // pick (renderFacts) ever reads it, and the OS name paints without it
        // meanwhile — a failed load still names itself beside the OS text
        // (app.ts distroModule catch). The lazy import on pick pays one hop for
        // bytes most visits never use.
        for (const [lazy, text] of lazyTexts) {
          if (!text.includes("Needs attention")) continue;
          hint(lazy);
          // Walk the static closure breadth-first over built bytes only (no fetch):
          // `from"./chunk-…"` and side-effect `import"./chunk-…"` edges alike,
          // transitively, so depth-2 chunks (profile-views' bulk/resources) are
          // hinted beside their parent instead of discovered a hop later.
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
          break;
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
    // Drop the rejected promise so the next request retries. That drop is all
    // this arm does: the only caller is the `/` route, which awaits the build
    // and fails 503 through fail500, so a second error line here duplicated
    // fail500's for the same rid on every failed build. (ttlCached's orphan
    // arm can log because its probes run without an awaiting holder; a page
    // build never does.)
    void build.catch(() => {
      if (pageHtmlPromise === build) pageHtmlPromise = null;
    });
    return build;
  }

  let allowedHosts = loopbackHosts(cfg.port);
  let allowedOrigins = new Set([...allowedHosts].map((h) => `http://${h}`));
  // Host names and origin hosts are ASCII case-insensitive (RFC 9110 §4.2, RFC 6454
  // §7.1): a client that preserves typed case (`LOCALHOST:7777`, `LocalHost:7777`)
  // resolves to the same loopback authority a browser would lowercase, so the
  // allowlist compare lowercases. Fail-closed elsewhere: a trailing dot
  // (`localhost.:7777`), whitespace or any non-loopback host still misses the
  // allowlist (421/403), and the port stays part of the exact compare.
  const hostAllowed = (h: string | null): boolean => h !== null && allowedHosts.has(h.toLowerCase());
  const originAllowed = (o: string): boolean => allowedOrigins.has(o.toLowerCase());

  /** Browsers stamp fetch metadata on every request they make; a cross-site
   * stamp names a request a foreign page initiated, a `same-site` fetch still
   * names one it initiated (top-level navigations and same-origin fetches stamp
   * `same-origin`/`none`). Refusing either non-`same-origin` spelling on a
   * cookie route stops a foreign page driving the fleet fan-out or reading a
   * response through a side channel even when it suppresses `Origin` — and, on
   * GET/HEAD, where `acts` is false and `Origin` is only checked when present.
   * Non-browser clients (curl, the tests) send neither header and pass. */
  function crossSiteFetch(req: Request): boolean {
    const site = req.headers.get("sec-fetch-site");
    if (site === null) return false;
    // Header values are ASCII case-insensitive tokens (RFC 9110 §5.6.1); Bun
    // lowercases the name but not the value, so a case-variant stamp
    // (`Cross-Site`, `SAME-SITE`) must refuse exactly like the lowercase one.
    // A duplicated header arrives comma-joined with every value beside the
    // next, so compare per element — a `same-site, cross-site` stamp pair
    // names a foreign initiator exactly like the lone spelling.
    return site.split(",").some((v) => {
      const t = v.trim().toLowerCase();
      return t === "cross-site" || t === "same-site";
    });
  }

  /**
   * Loopback Host (DNS rebinding), same-origin for anything that acts, and the session cookie.
   * `acts` routes also refuse a missing `Origin`; every cookie route refuses a
   * *present* foreign `Origin` and a cross-site fetch stamp (see above), so a
   * read the browser initiated cross-site can neither fan out SSH nor be read
   * back, while a non-browser client sending no `Origin` still passes a read.
   * An expired session answers the same 401 as a missing one (`no session`).
   */
  function denied(req: Request, acts: boolean): Response | null {
    const deny = (res: Response, reason: string): Response => { logLine("warn", "request denied", { ...ridField(), route: requestRoute(req), reason }, undefined, ts); return res; };
    if (!hostAllowed(req.headers.get("host"))) return deny(bad("unexpected Host header", 421), "bad host");
    const origin = req.headers.get("origin");
    if (acts && (origin === null || !originAllowed(origin))) return deny(bad("cross-origin request refused", 403), "bad origin");
    if (!acts && origin !== null && !originAllowed(origin)) return deny(bad("cross-origin request refused", 403), "bad origin");
    if (crossSiteFetch(req)) return deny(bad("cross-origin request refused", 403), "bad origin");
    if (!hasSession(req)) return deny(json({ error: { kind: "auth", message: sessionExpired() ? "sign-ins end after 7 days: restart sortie-manager and open the new link it prints" : "open the link sortie-manager printed at startup" } }, 401), "no session");
    return null;
  }

  /** `denied` for a page opened in a tab: the same status, in words instead of JSON. */
  function refusedVisit(req: Request, no: Response): Response {
    if (req.method !== "GET" || req.headers.get("sec-fetch-mode") !== "navigate" || (no.status !== 401 && no.status !== 403)) return no;
    const why = no.status === 403 ? "crossSite" : sessionExpired() ? "sessionOver" : "signedOut";
    return new Response(refusedPage(why), { status: no.status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", ...loginHeaders(serverPort) } });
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
    } : undefined, streamClaim);
    collectors.set(id, collector);
    return collector;
  }

  function watchHistory(id: string): void {
    if (!history) return;
    const collector = statsCollector(id);
    if (!collector) return;
    const first = collector.subs.size === 0;
    collector.subs.add(historySubscriber);
    if (first && !idle.has(collector)) collector.start();
    else if (first) {
      // Parked idle (a browser detail stream that closed): the idle timer would stop
      // this collector under the history watcher 45 s on, and its interactive stream
      // samples only on resume. Unpark and resume like the stats open path does.
      unpark(collector);
      collector.resume(false);
    }
  }

  async function api(req: Request, url: URL, rid: string): Promise<Response> {
    // Percent-decode the identity segment (session id / profile name) once: the page
    // percent-encodes it (`encodeURIComponent`), and `url.pathname` stays encoded, so an
    // id outside `[A-Za-z0-9._-]` compared encoded (`caf%C3%A9`) while the fleet carries
    // it decoded (`café`) — every session action 400ed. Only that one segment decodes:
    // route literals stay raw (a `%72elease` verb never matches), `%2F` decodes to `/`
    // inside the segment and fails the SESSION_ID/PROFILE_NAME gates below rather than
    // splitting routes, and a malformed escape (`%zz`, a bare `%` in a hand-typed id)
    // keeps the raw segment, which fails the same gates. Double-encoded input decodes
    // once (`%252F` -> `%2F` literal), never twice.
    const p = url.pathname.split("/").filter(Boolean).slice(1); // after "api"
    if (p[1] !== undefined) {
      try { p[1] = decodeURIComponent(p[1]); } catch { /* raw segment: gates below refuse it */ }
    }
    // Joined once per request: the route chain below compares it against six literals.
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
      return json({ ...schema, ...(cfg.launchLimits ? { launchLimits: cfg.launchLimits } : {}), ...(history ? { metricHistory: true } : {}), ...(cfg.nomad ? { nomadJobs: cfg.nomad.jobs.map(j => j.ID) } : {}), intervalS: cfg.intervalS }, 200, req);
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
          // Run/stop are cluster writes: a duplicate (double-click, lost response retried)
          // must not register or stop the job twice. Keyed retries replay the accepted
          // evaluation within the window; unkeyed duplicates coalesce while in flight, so
          // a later deliberate submit/stop runs again. The managed-server start rides inside
          // the guarded run, so a replay never starts it again either. A refused managed
          // start throws inside the guard and maps to its own 502 below.
          const actKey = `nomad:${job.ID}:${action}`;
          const actHash = new Bun.CryptoHasher("sha256").update(JSON.stringify({ op: "nomad", job: job.ID, action })).digest("hex");
          const clientKey = idempotencyKey(req.headers);
          const runAction = async (): Promise<Awaited<ReturnType<typeof nomad>>> => {
            if (cfg.nomad?.managed) {
              const started = await nomadStarts.guarded(null, "nomad-start", "nomad-start", async () => sortieJSON(cfg, ["nomad", "start"], undefined, { logFailure: true }));
              if (started.kind === "mismatch") throw new ManagedNomadStart({ ok: false, kind: "internal", message: "managed nomad start already in progress", exitCode: -1 });
              if (!started.value.ok) throw new ManagedNomadStart(started.value);
            }
            return nomad(defined(cfg.nomad), job, action, new Set<string>(), ts, timers);
          };
          const done = await nomadActions.guarded(clientKey, actKey, actHash, runAction);
          if (done.kind === "mismatch") return bad(clientKey ? "a different Nomad action already used this idempotency-key" : "Nomad action already in progress for this job", 409);
          // A null outcome accepted nothing (no evaluation was registered or stopped):
          // free the key like every sibling caller, so the page's held key can retry
          // the submit instead of replaying the 404 for the whole window.
          if (clientKey && done.value === null) nomadActions.forget(clientKey, done.value);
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
    // Field load sample (web/app.ts reportLoadTiming): log-only, no retention, no fan-out.
    // A malformed sample is a 400 the page ignores; nothing here reaches a client identifier.
    if (m === "POST" && route === "perf") {
      const b = (await body(req)) as { ttfb?: unknown; domContentLoaded?: unknown; load?: unknown; transfer?: unknown; encoded?: unknown; decoded?: unknown; type?: unknown; saveData?: unknown };
      const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 3_600_000 ? Math.round(v) : null);
      const ttfb = num(b.ttfb);
      const domContentLoaded = num(b.domContentLoaded);
      const loadMs = num(b.load);
      const transfer = num(b.transfer);
      const encoded = num(b.encoded);
      const decoded = num(b.decoded);
      // Only the shapes the page sends count as a sample: an unknown protocol is no sample
      // at all, never silently relabeled "http" (which would pass a wrong-mode run as a verdict).
      // `nextHopProtocol` also spells HTTP/1.1 as "http/1.1" (and 2/3 as "http/2"/"http/3"
      // in some browsers), so those spellings are admitted verbatim, not relabeled.
      if (b.type !== "cache" && b.type !== "http" && b.type !== "http/1.1" && b.type !== "http/2" && b.type !== "http/3" && b.type !== "h2" && b.type !== "h3") return bad("perf sample needs a known transfer type");
      const type = b.type;
      const saveData = b.saveData === true;
      // Order matters: an inverted sample (ttfb past load) is a clock that never reached
      // the work, not a fast load. Refuse it so it cannot be averaged into a verdict.
      // Zero ttfb/load is the same non-arrival (reportLoadTiming refuses responseStart 0 /
      // loadEventEnd 0 before sending): all-zero passes the order check yet timed nothing.
      if (ttfb === null || domContentLoaded === null || loadMs === null || ttfb === 0 || loadMs === 0 || domContentLoaded < ttfb || loadMs < domContentLoaded) return bad("perf sample needs non-decreasing, reached ttfb, domContentLoaded and load timings");
      logLine("debug", "perf sample", { rid, ttfb, domContentLoaded, load: loadMs, transfer, encoded, decoded, type, saveData }, undefined, ts);
      return json({ ok: true });
    }
    if (m === "GET" && p.length === 1 && p[0] === "sessions") {
      const ls = await lsCached();
      if (!ls.ok) return fromSortie(ls, req);
      // `deploy_key` is sortie's install fact (whether the session holds a deploy key), read nowhere in web/ (Item, web/types.ts, has no such field): strip it from the polled wire payload so every 15 s fleet poll stops re-sending it per machine. Other fields pass through untouched; the ls cache and /metrics fleet reads keep the raw data.
      const data = ls.data;
      const items = typeof data === "object" && data !== null && Array.isArray((data as { items?: unknown }).items)
        ? (data as { items: Record<string, unknown>[] }).items.map(({ deploy_key: _drop, ...rest }) => rest)
        : undefined;
      return fromSortie({ ok: true, data: items === undefined ? data : { ...(data as Record<string, unknown>), items, ...(ls.warnings ? { warnings: ls.warnings } : {}) } }, req);
    }
    if (m === "GET" && p.length === 2 && p[0] === "sessions") return fromSortie(await readSortie(["status", "--", id]), req);
    if (m === "GET" && p.length === 3 && p[0] === "sessions" && p[2] === "artifacts") {
      const result = await readArtifacts(id, url.searchParams, (script, input) => sshProbe(id, script, "artifacts", input), ts);
      if ("error" in result) return bad(result.error, result.status);
      if ("bytes" in result) {
        // The filename is the remote file's basename (already `validPath`-checked and
        // NUL-free by `readArtifacts`); strip `"`/CR/LF/backslash/control and non-ASCII so
        // it cannot split the header, escape the quoted-string, or throw on a non-Latin-1
        // name, and cap it so a hostile name cannot pad the reply without bound. The
        // RFC 5987 `filename*` carries the true (percent-encoded) name for clients that
        // honour it; the ASCII `filename` is the fallback.
        // `headChars`, not a raw `slice(0, 100)`: 100 UTF-16 units can end inside
        // an astral character (99 ASCII + one emoji), leaving a lone surrogate
        // that makes the `encodeURIComponent` below throw `URIError` and 500 a
        // legal download. `headChars` drops the split cluster whole. The lone
        // clean covers a half already in the name (a JSON `"\ud800"` escape in a
        // hand-typed `path`): `headChars` stays a pure slice, so the caller that
        // feeds a strict encoder cleans its result, as `truncateUtf8` does.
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
        // A valid daemon line with an agents body that does not parse (bad JSON
        // or a row without a string status) answers `agents: null`, the same
        // shape as "daemon absent" above — but here the daemon answered, so name
        // the agents failure in the log instead of folding it into the absent case.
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
    if (m === "POST" && p.length === 3 && p[0] === "sessions" && p[2] === "pull") {
      // Overlapping pulls of one machine (double-click, lost response retried) run once:
      // the second `sortie pull` would re-fetch into the same checkout while the first runs.
      // A keyed retry also replays after the first settles (response lost on the wire):
      // re-running would fetch again into the same checkout; a failed pull frees its key.
      const pullKey = idempotencyKey(req.headers);
      const pullHash = `pull:${id}`;
      const pullRes = await fleetActions.guarded(pullKey, pullHash, pullHash, async () => sortieJSON(cfg, ["pull", "--", id], undefined, { logFailure: true, timeoutMs: PULL_TIMEOUT_MS }));
      if (pullRes.kind === "mismatch") return bad(pullKey ? "a different pull already used this idempotency-key" : "pull already in progress for this machine", 409);
      if (pullKey && !pullRes.value.ok) fleetActions.forget(pullKey, pullRes.value);
      lsBust();
      return fromSortie(pullRes.value);
    }
    if (m === "POST" && p.length === 3 && p[0] === "sessions" && p[2] === "release") {
      const b = (await body(req)) as { force?: unknown };
      // Release stops a run and deletes its deploy key; a retry of the same logical
      // release replays instead of re-running `rm` (the second run can only fail or
      // race the first). A key is required to replay: unkeyed duplicates coalesce
      // while in flight, since a later deliberate release is a new logical operation.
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
        // `rm` awaited above: a poll during that window (the cached `ls` still lists the
        // machine until the bust below) can have started a fresh probe and cached its
        // answer and readings. Drop again so nothing probe-shaped outlives the release:
        // the in-flight entry's `current()` now reads false, so it writes no readings,
        // and the next ask re-probes instead of serving the released machine's answer.
        dropProbeCaches();
        lsBust();
        return r;
      };
      const key = idempotencyKey(req.headers);
      const hash = new Bun.CryptoHasher("sha256").update(JSON.stringify({ op: "release", id, force: b.force === true })).digest("hex");
      const done = await fleetActions.guarded(key, `release:${id}:${hash}`, hash, runRelease);
      if (done.kind === "mismatch") return bad("a different release already used this idempotency-key", 409);
      // A failed rm may have done nothing (machine unreachable, refused): replaying that
      // failure for the whole window would strand the release, and the page holds this
      // key across retries, so the key frees itself here and the next submit re-runs rm.
      // A success stays replayable: the machine is gone, and a second rm can only fail.
      if (!done.value.ok && key) fleetActions.forget(key, done.value);
      return fromSortie(done.value);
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
      // An update installs binaries: two overlapping updates of one machine (double-click,
      // bulk + single) must not run twice and race the rename. A keyed retry of one logical
      // update replays its settled outcome within the window (lost response after the remote
      // install finished): a failed update frees its key, so the holder's retry re-runs.
      // Unkeyed calls coalesce only: a later deliberate call runs again. Checks coalesce too,
      // so a burst of identical asks costs one remote run.
      const key = mode === "update" ? idempotencyKey(req.headers) : null;
      const hash = `components:${id}:${mode}`;
      const done = await componentUpdates.guarded(key, hash, hash, run);
      // A terminal that runs it has no answer to share.
      if (done.kind === "mismatch") return bad(componentUpdates.peek(hash, hash) || !key ? `a component ${mode} is already running on this machine` : "a different component update already used this idempotency-key", 409);
      if (key && mode === "update") {
        const ok = (JSON.parse(done.value) as { ok?: unknown }).ok === true;
        if (!ok) componentUpdates.forget(key, done.value);
      }
      return new Response(done.value, { headers: { "content-type": "application/json", "cache-control": "no-store", ...secHeaders } });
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
      // Overlapping kills of one pid (double-click) send one SIGTERM, not two. The starttime
      // check and the kill run in one remote shell, so the pid cannot be recycled between
      // the check and the signal: /proc/<pid>/stat field 22 is that same starttime. Field 22
      // is counted after the parenthesised comm (which may itself hold spaces and parens), not
      // by naive whitespace splitting, which would read a later field for such a process and
      // refuse (or worse, accept) against the wrong starttime — same parse as PID_FILTER.
      // A keyed retry replays a settled success too: without it, a lost response retried
      // after the process (or its pid) was recycled re-runs the remote shell, where the
      // starttime guard is the only thing between the retry and the pid's new owner.
      const killRun = async (): Promise<{ ok: true } | { ok: false; message: string }> => {
        const script = started === undefined ? `kill ${pid}` : `s=$(LC_ALL=C awk '{p=$0; sub(/^.*\\) /,"",p); split(p,f," "); print f[20]}' /proc/${pid}/stat 2>/dev/null); [ "$s" = "${started}" ] || { echo "kill: (${pid}) - No such process" >&2; exit 1; }; kill ${pid}`;
        const { err, code } = await sshProbe(id, script, "kill");
        return code === 0 ? { ok: true as const } : { ok: false as const, message: probeFault(err, code, "kill") };
      };
      const clientKillKey = idempotencyKey(req.headers);
      const done = await killActions.guarded(clientKillKey, killKey, killKey, killRun);
      if (done.kind === "mismatch") return bad(clientKillKey ? "a different kill already used this idempotency-key" : "kill already in progress for this process", 409);
      if (clientKillKey && !done.value.ok) killActions.forget(clientKillKey, done.value);
      return done.value.ok ? json({ ok: true }) : bad(done.value.message, 502);
    }
    if (m === "POST" && route === "prune") {
      // Overlapping prunes run once; a later deliberate prune runs again. A keyed retry
      // replays the settled outcome (a second `sortie prune` can only forget sessions
      // archived between the two runs); a failed prune frees its key.
      const pruneKey = idempotencyKey(req.headers);
      const done = await fleetActions.guarded(pruneKey, "op:prune", "op:prune", async () => prunedOrError(await sortieJSON(cfg, ["prune", ...(schema.pruneYes ? ["--yes"] : [])], undefined, { logFailure: true })));
      if (done.kind === "mismatch") return bad(pruneKey ? "a different prune already used this idempotency-key" : "prune already in progress", 409);
      if (pruneKey && !done.value.ok) fleetActions.forget(pruneKey, done.value);
      lsBust();
      return fromSortie(done.value);
    }
    if (m === "GET" && route === "gauntlet") {
      const requested = (url.searchParams.get("ids") ?? "").split(",").filter(Boolean);
      if (requested.length > MAX_FLEET_IDS || !requested.every((x) => SESSION_ID.test(x))) return bad(`ids must be up to ${MAX_FLEET_IDS} session ids`);
      const ids = [...new Set(requested)];
      const [runs, scrapesForIds] = await Promise.all([Promise.all(ids.map((x) => journal(x))), Promise.all(ids.map((x) => scrape(x)))]);
      // A missing sortie binary is not a per-machine answer: when every journal probe failed to spawn, say so as 502.
      // The bare form only: the spawn error names the configured binary path, a local install fact for the operator log, not the page.
      if (ids.length > 0 && runs.every((r) => "error" in r && r.spawn) && scrapesForIds.every((s) => !s.ok && s.spawn)) {
        return json({ error: { kind: "spawn", message: "cannot run sortie" } }, 502);
      }
      const machines: Record<string, (RunStats & { live: number | null }) | { error: string }> = {};
      const rates = ids.map((x) => liveRate(x));
      ids.forEach((x, i) => {
        const r = runs[i] ?? { error: "no answer" };
        if ("error" in r) {
          // sshProbe already warned with rid+kind+exit; this names the user-visible journal answer when the cached error is replayed without a new probe.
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
      // Doctor checks the checkout it runs in; without one it checks the server's cwd.
      // A NUL in the query value (?dir=%00) makes statSync throw ERR_INVALID_ARG_VALUE instead
      // of answering "no entry": that is a bad dir like any other, not a 500.
      const dirIn = url.searchParams.get("dir") || undefined;
      // As in launch.ts existing(): try the value as given, then NFC and NFD, and run in the
      // form that exists, so an NFC spelling of an NFD-on-disk dir opens on byte-exact filesystems.
      let dir: string | undefined;
      if (dirIn !== undefined && isAbsolute(dirIn)) {
        for (const candidate of [dirIn, dirIn.normalize("NFC"), dirIn.normalize("NFD")]) {
          try {
            const st = statSync(candidate, { throwIfNoEntry: false });
            if (st) {
              if (st.isDirectory()) dir = candidate;
              break;
            }
          } catch {
            // NUL and friends: a bad dir like any other, not a 500. Try the next spelling.
          }
        }
      }
      if (dirIn !== undefined && dir === undefined) {
        return bad("dir must be an existing absolute directory");
      }
      const r = await readSortie(args, dir === undefined ? {} : { cwd: dir });
      // Doctor exits 1 for a failed check and still prints its report; only a report-less failure is an error.
      // The report is redacted like every other displayed remote line (probes, journal, scrape,
      // /metrics): a failed check's message can carry a credential the checker printed, and
      // `json(r.data)`/`fromSortie` redaction does not cover this parsed-stdout path.
      // `cleanDoctorReport` is `cleanLoneSurrogates` plus credential redaction over every
      // value string, and `redactDeep` around it also redacts keys; both exits take the
      // composition (double redaction is idempotent by design in `redact.ts`). The `r.ok`
      // data was already surrogate-cleaned inside `sortieJSON`, and re-cleaning is idempotent.
      if (r.ok) return json(redactDeep(cleanDoctorReport(r.data)));
      if (r.exitCode === 1 && (r.kind === "check_failed" || r.kind === "error") && r.stdout) {
        try {
          const report: unknown = JSON.parse(r.stdout);
          // Same stringification ceiling `sortieJSON` refuses on the success path:
          // a report nested past it would only fail `Response.json` as a 500.
          if (jsonDepth(report) > MAX_JSON_DEPTH) throw new Error(`doctor report nested past ${MAX_JSON_DEPTH} levels`);
          return json(redactDeep(cleanDoctorReport(report)));
        } catch (e) {
          // No report on stdout: fall through to the error envelope, naming why
          // the printed report was unusable instead of discarding it silently.
          logLine("warn", "doctor report unparseable", { rid, cmd: args[0] ?? null, exitCode: r.exitCode, stdoutTail: redactedTail(r.stdout, 500) || null, ...errFields(e) }, undefined, ts);
        }
      }
      return fromSortie(r);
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
      // Cross-transport guard (count 1 only, the shape a terminal launch carries): an
      // attached launch of this spec already running owns the logical launch, so this
      // submit refuses instead of provisioning a second machine. Checked before any
      // admission is taken; the hash scope frees at terminal exit, so a later
      // deliberate launch runs again.
      // Claim the hash synchronously (no await between claim and the wsLaunches peek) so a concurrent terminal open cannot slip past during reserveLaunch: the claim covers both an in-flight provisioning job and a claimant still awaiting reserveLaunch.
      // The same launch may be waiting for the budget, with no job to join yet: wait for its outcome.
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
      });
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
        const key = idempotencyKey(req.headers);
        const hash = new Bun.CryptoHasher("sha256").update(JSON.stringify({ op: "profile-put", name, script: typeof script === "string" ? script : null })).digest("hex");
        const done = await profileActions.guarded(key, `profile-put:${name}:${hash}`, hash, async () => JSON.stringify(await saveProfile(cfg.profilesDir, name, script, cfg.tmpName, ts)));
        if (done.kind === "mismatch") return bad(key ? "a different profile save already used this idempotency-key" : "profile save already in progress", 409);
        return new Response(done.value, { headers: { "content-type": "application/json", "cache-control": "no-store", ...secHeaders } });
      }
      if (m === "DELETE" && p.length === 2) {
        const key = idempotencyKey(req.headers);
        const hash = new Bun.CryptoHasher("sha256").update(JSON.stringify({ op: "profile-delete", name })).digest("hex");
        const done = await profileActions.guarded(key, `profile-delete:${name}:${hash}`, hash, async () => { await deleteProfile(cfg.profilesDir, name, ts); return JSON.stringify({ deleted: name }); });
        if (done.kind === "mismatch") return bad(key ? "a different profile delete already used this idempotency-key" : "profile delete already in progress", 409);
        return new Response(done.value, { headers: { "content-type": "application/json", "cache-control": "no-store", ...secHeaders } });
      }
    }
    return bad("no such endpoint", 404);
  }

  // The page is built once, in memory, with code splitting: the entry chunk paints, terminals and GPU load on demand.
  // Building is async, so it runs lazily on the first page request and is shared by every later one.
  let bundlePromise: Promise<BuiltPage> | null = null;
  const bundle = (): Promise<BuiltPage> => {
    // A failed build must not be cached forever: drop the rejected promise so the next
    // request retries (a transient Bun.build failure would otherwise brick the page
    // until restart, with the error logged only on the first request). The drop is
    // identity-checked: a first build that fails late, after bundlePromise was already
    // replaced by a retry's build, must not clear the retry's promise.
    if (!bundlePromise) {
      const buildingPromise: Promise<{ html: string; assets: Map<string, Uint8Array>; fonts: Map<string, Uint8Array> }> = buildPage().catch((e: unknown) => {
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
    // Cap the body Bun buffers before the handler runs at the same ceiling parseBody
    // streams to (512 KiB). Bun's default is 128 MiB: a route that never reads its
    // body (or a fall-through 404) would otherwise accept a body 256x the cap the
    // JSON routes enforce, buffered whole in memory per connection.
    maxRequestBodySize: MAX_BODY_BYTES,
    async fetch(req, srv) {
      // One handler for the access log and RED metrics: every /api, /metrics and /healthz
      // reply carries x-request-id, and its access/error lines carry the same id (log.ts).
      // WebSockets and the page bundle are not requests in that sense and stay unlogged.
      const started = now();
      const suppliedId = req.headers.get("x-request-id") ?? "";
      // A credential supplied as the rid would be echoed in x-request-id and stored in the
      // log ring (served at /api/logs): mint a fresh id instead, for either credential.
      // Substring, not exact match, for both: an exact check is bypassed by padding the
      // credential (`x<token>`), which the bounded rid charset would still echo and store.
      const rid = suppliedId.includes(token) || (cfg.otlpToken !== undefined && cfg.otlpToken !== "" && suppliedId.includes(cfg.otlpToken))
        ? requestId(new Headers(), cfg.requestId)
        : requestId(req.headers, cfg.requestId);
      // Bind rid + this server's registry for the whole handling (requestctx.ts `enterRequest`): the
      // dependency log lines (`sshProbe`, `sortieJSON`, launch copies) and its counters then
      // pivot on this request and land on this registry without threading either through.
      let url: URL;
      try {
        url = new URL(req.url);
      } catch {
        // Bun hands a malformed-Host request target through as a bare path, which `new URL`
        // rejects: an escaping exception here would reach Bun's stack-trace page (no security
        // headers, internal paths). Answer it like any other bad Host instead, and log it
        // like the other 421s: this refusal predates the `enterRequest` bind below, so the
        // mint binds nothing and the line carries this request's own rid/route directly
        // (route is `other`: no pathname survives the failed parse). Method only, never the
        // raw target, which can carry a credential-shaped value.
        logLine("warn", "request denied", { rid, route: "other", reason: "bad host", method: req.method }, undefined, ts);
        // Account like every other /api|metrics|healthz reply (observe + access line +
        // x-request-id): the parse failed, so `tracked`/`finish` do not exist yet and one
        // counted reply is built inline. A malformed-target probe burst is otherwise
        // invisible on /metrics and in the access log the denial line pivots from.
        reg.observeHttp("other", 421, ageOf(now(), started) / 1000);
        return withRequestId(bad("unexpected Host header", 421), rid);
      }
      const route = routeOf(url.pathname);
      enterRequest(rid, reg, route === "/api/logs" ? undefined : logSearch.append, ts);
      const tracked = url.pathname.startsWith("/api/") || url.pathname === "/metrics" || url.pathname === "/healthz";
      // Untracked replies (login, page, `/ws/*`) carry no RED series and no
      // access line, so a failure there (421/401/403 denial included) is
      // invisible on /metrics except where a denial line or page-failure
      // counter names it. Count those answers — status >= 400 only, so a
      // normal page load or a successful upgrade stays quiet — under the
      // request's bounded route so the denial burst has a metric pivot.
      // Idempotent: a handler that already answered through `finish` and then
      // returns the same response bare must not count it twice.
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
      // Boundary guard: every fetch path below must answer via a handler,
      // never escape to Bun's stack-trace page (no security headers, internal paths, no log).
      const guarded = async (what: string, run: () => Promise<Response | undefined>, label = "other"): Promise<Response | undefined> => {
        try {
          return await run();
        } catch (e) {
          return fail500(what, e, label);
        }
      };
      if (url.pathname === "/login") {
        if (!hostAllowed(req.headers.get("host"))) { logLine("warn", "request denied", { rid, route, reason: "bad host" }, undefined, ts); return finish(bad("unexpected Host header", 421)); }
        // The printed link carries the token in the fragment, which browsers never send to the
        // server (no query log, no Referer, no proxy line). This small page reads it and posts
        // it back; the POST reply sets the cookie and redirects to /. A query `?t=` is refused
        // outright: accepting the bearer token in the query puts it in server/proxy logs,
        // browser history and Referer headers, for no gain — the fragment POST is the login.
        if (req.method === "POST") {
          if (!originAllowed(req.headers.get("origin") ?? "")) { logLine("warn", "request denied", { rid, route, reason: "bad origin" }, undefined, ts); return finish(bad("cross-origin request refused", 403)); }
          // Throttle first, no await in between: prune, then refuse while the window is full.
          // The full-window refusal is the same 401 as a wrong token, so a guesser learns nothing
          // (not even that the throttle tripped); a success clears the window. Claiming before
          // `body()` suspends is what makes the cap hold under concurrent guesses: every attempt
          // is counted before another handler can read the same below-cap length (see below).
          // A backwards clock reading keeps every failure counted (`ageOf` floors at 0):
          // a failure ages out only when forward time passes it + LOGIN_WINDOW_MS.
          const loginNow = now();
          while (loginFailures.length && ageOf(loginNow, defined(loginFailures[0])) >= LOGIN_WINDOW_MS) loginFailures.shift();
          if (loginFailures.length >= LOGIN_MAX_FAILURES) {
            reg.login("refused"); reg.pageFailure("login_refused"); logLine("warn", "login refused", { rid, reason: "throttled" }, undefined, ts);
            return finish(bad("wrong or missing token", 401));
          }
          loginFailures.push(loginNow);
          // Same malformed-body answer as /api: a bad login body is a refused sign-in (401), not an uncaught 500.
          let presented: unknown;
          try {
            presented = ((await body(req)) as { t?: unknown }).t;
          } catch (e) {
            if (e instanceof LaunchError) {
              // The attempt was already claimed above, so a malformed body stays counted.
              reg.login("refused"); reg.pageFailure("login_refused"); logLine("warn", "login refused", { rid, reason: "malformed body" }, undefined, ts);
              return finish(bad("wrong or missing token", 401));
            }
            // A non-body read failure (aborted/reset request) must not escape the fetch
            // handler unlogged to Bun's stack page: name it and answer 503, like fail500.
            return fail500("login body read failed", e, "other");
          }
          if (typeof presented !== "string" || !timingSafeEqual(digestOf(presented), tokenDigest)) {
            // A refused sign-in is the one auth event an operator needs in the log: a token-guessing
            // burst is otherwise invisible. The presented value is never logged — only that it failed.
            // (Already counted at claim time above; no second record.)
            reg.login("refused"); reg.pageFailure("login_refused"); logLine("warn", "login refused", { rid, reason: "bad token" }, undefined, ts);
            return finish(bad("wrong or missing token", 401));
          }
          // Past the session bound the same 401 as a wrong token: a restart is the
          // only way back to a fresh token, and no new cookie is minted for a dead
          // session. Same refusal log/count as a bad token, value never logged.
          if (sessionExpired()) {
            reg.login("refused"); reg.pageFailure("login_refused"); logLine("warn", "login refused", { rid, reason: "expired session" }, undefined, ts);
            return finish(bad("wrong or missing token", 401));
          }
          loginFailures.length = 0;
          reg.login("ok");
          logLine("info", "login accepted", { rid }, undefined, ts);
          return new Response(null, {
            status: 303,
            headers: { location: "/", "set-cookie": `${COOKIE}_${serverPort}=${token}; HttpOnly; SameSite=Strict; Max-Age=${SESSION_COOKIE_MAX_AGE_S}; Path=/`, ...secHeaders },
          });
        }
        if (req.method !== "GET") return finish(bad("no such endpoint", 404));
        // A `?t=` guess must not be logged with its value, but the attempt pivot (rid + reason) is the only trace of a query-token probe that never reaches the POST throttle counter.
        if (url.searchParams.has("t")) { reg.login("refused"); reg.pageFailure("login_refused"); logLine("warn", "login refused", { rid, reason: "query token" }, undefined, ts); return finish(bad("wrong or missing token", 401)); }
        return finish(await loginPageResponse(req));
      }
      if (url.pathname === "/" && (req.method === "GET" || req.method === "HEAD")) {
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
      if ((req.method === "GET" || req.method === "HEAD") && url.pathname === "/xterm.css") {
        const no = denied(req, false);
        if (no) return finish(no);
        try {
          xtermCss ??= IS_EMBEDDED
            ? defined((await loadEmbeddedAssets())?.xtermCss)
            : await Bun.file(join(import.meta.dir, "..", "web", "xterm.css")).bytes();
          // Unhashed URL: max-age=0 + must-revalidate, so every use revalidates by ETag (304 when unchanged) and changed bytes after an upgrade are never served stale. Loaders use this stable URL (web/term.ts).
          return finish(await guarded("page asset failed", () => assetResponse(assetCache, req, defined(xtermCss), "text/css; charset=utf-8", REVALIDATE_CC, 9, "xterm.css", ts), "xterm_css"));
        } catch (e) {
          // A file shipped in the checkout missing at runtime is a broken install, not a bad URL.
          return fail500("xterm.css unavailable", e, "xterm_css");
        }
      }
      if ((req.method === "GET" || req.method === "HEAD") && /^\/(?:chunk-[A-Za-z0-9_-]+\.(?:js|css)|fonts\/[^/]+\.woff2)$/.test(url.pathname)) {
        const no = denied(req, false);
        if (no) return finish(no);
        const name = url.pathname.slice(1);
        let bytes: Uint8Array | undefined;
        try {
          bytes = (await bundle()).assets.get(name) ?? (await fontFile(url.pathname)) ?? undefined;
        } catch (e) {
          return fail500("page build failed", e, "page_build");
        }
        if (!bytes) return finish(bad("not found", 404));
        const cc = name.endsWith(".woff2") ? FONT_CC : IMMUTABLE_CC;
        const type = name.endsWith(".css") ? "text/css; charset=utf-8" : name.endsWith(".woff2") ? "font/woff2" : "text/javascript; charset=utf-8";
        return finish(await guarded("page asset failed", () => assetResponse(assetCache, req, bytes, type, cc, 9, name, ts), "page_build"));
      }
      if ((req.method === "GET" || req.method === "HEAD") && (FONTS[url.pathname] || fontBaseOf(url.pathname.split("/").pop() ?? "") !== null)) {
        const no = denied(req, false);
        if (no) return finish(no);
        const file = fontBaseOf(url.pathname.split("/").pop() ?? "") ?? FONTS[url.pathname]?.split("/").pop();
        if (!file) return finish(bad("not found", 404));
        let bytes: Uint8Array | null = null;
        try {
          bytes = (await bundle()).fonts.get(file) ?? (await fontFile(url.pathname));
        } catch (e) {
          return fail500("page build failed", e, "page_build");
        }
        if (!bytes) return finish(bad("not found", 404));
        return finish(await guarded("page asset failed", () => assetResponse(assetCache, req, bytes, "font/woff2", FONT_CC, 9, `/fonts/${file}`, ts), "font_file"));
      }
      // noVNC is served as its own ES modules: its top-level await breaks inside the page bundle.
      const novnc = NOVNC_MODULE.exec(url.pathname);
      if (novnc && (req.method === "GET" || req.method === "HEAD")) {
        const no = denied(req, false);
        if (no) return finish(no);
        const mod = defined(novnc[1]);
        // `Bun.file` throws on a path past the system's limit; module names are far shorter.
        if (mod.length > 255) return finish(bad("not found", 404));
        let bytes = novncBytes.get(mod);
        if (!bytes) {
          if (IS_EMBEDDED) {
            let embedded: Awaited<ReturnType<typeof loadEmbeddedAssets>>;
            try {
              embedded = await loadEmbeddedAssets();
            } catch (e) {
              return fail500(`cannot read noVNC module ${mod}`, e, "novnc_module");
            }
            const found = embedded?.novnc.get(mod);
            if (!found) return finish(bad("not found", 404));
            novncVersion ??= embedded?.novncVersion ?? "unknown";
            bytes = found;
            novncBytes.set(mod, bytes);
          } else {
            const file = Bun.file(join(NOVNC_ROOT, ...mod.split("/")));
            try {
              if (!(await file.exists())) return finish(bad("not found", 404));
              novncVersion ??= new TextDecoder("utf-8", { fatal: true }).decode(await Bun.file(join(NOVNC_ROOT, "package.json")).bytes()).match(/"version":\s*"([^"]+)"/)?.[1] ?? "unknown";
            } catch (e) {
              return fail500(`cannot read noVNC version for ${mod}`, e, "novnc_version");
            }
            try {
              bytes = await file.bytes();
            } catch (e) {
              return fail500(`cannot read noVNC module ${mod}`, e, "novnc_module");
            }
            novncBytes.set(mod, bytes);
          }
        }
        // Unhashed module URLs (versioned only by the pinned package): max-age=0 + must-revalidate, so every use revalidates by ETag (304 when unchanged), never stale across an upgrade.
        return finish(await guarded("page asset failed", () => assetResponse(assetCache, req, bytes, "text/javascript; charset=utf-8", REVALIDATE_CC, 9, `novnc@${novncVersion}:${mod}`, ts), "novnc_module"));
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
          // Wire spellings stay `summary=watch`/`summary=1`; the mode is named
          // (`StatsMode`) once, from here in: watch watcher, summary one-shot
          // snapshot, anything else (incl. absent) the full detail stream.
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
          // Claim the hash synchronously before the reserveLaunch await, so a concurrent HTTP provisioning submit cannot slip past the in-flight job check during it (the HTTP peer claims the same hash the same way). Held until exit via provisionSlot below.
          const hashClaim = provisioning.claimHash(hash);
          if (!hashClaim) return refuse("launch already in progress", 409);
          // One logical launch, guarded for every caller (keyed, unkeyed, or a second tab's
          // different key): the first provisions, a concurrent duplicate of the same spec is
          // refused before it can provision a second machine: the hash scope `Provisioning`
          // gives POST /launch. A keyed caller's key stays claimed for the dedup window after
          // exit 0 or a signal (re-stamped in the exited path), so its lost-socket retry under that key is
          // refused too; the hash guard frees at exit, so a later deliberate relaunch runs again.
          // Claimed ahead of the budget and the slot: refused by those, such a retry is told that
          // nothing ran, drops its key, and the next one starts a second machine.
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
          // Idempotent here as well as in `terminalSlot`: open, close and the exited path
          // each call this for one terminal, and both halves (budget reservation and
          // provisioning slot) must be freed exactly once.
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
        // The upgrade failed, so `open` never runs to release below: free the claims this
        // request took, or the key/machine stays blocked for the whole dedup TTL.
        if (data.kind === "term") {
          data.provisionSlot?.();
          if (data.launchScopeKey) wsLaunches.release(data.launchScopeKey, data.claimToken);
          if (data.idempotencyKey) wsLaunches.release(data.idempotencyKey, data.claimToken);
          if (data.coalesceKey) componentUpdates.release(data.coalesceKey, data.coalesceToken);
          if (data.componentsKey) componentUpdates.release(data.componentsKey, data.coalesceToken);
        }
        logLine("warn", "websocket upgrade failed", { rid, route, kind: data.kind }, undefined, ts);
        reg.pageFailure("websocket_upgrade");
        return finish(bad("websocket upgrade failed"));
      }
      // Prometheus scrapes without the session cookie, on loopback behind the Host check. The
      // cookie-free page is this process's own series only: fleet pages (machine/repo labels, token
      // counts) and the SSH fan-out that fetches them require the session cookie.
      if (url.pathname === "/metrics" && req.method === "GET") {
        if (!hostAllowed(req.headers.get("host"))) { logLine("warn", "request denied", { rid, route, reason: "bad host" }, undefined, ts); return finish(bad("unexpected Host header", 421)); }
        // Prometheus ignores these; nosniff keeps a scraper or proxy from reinterpreting the text page. No CSP: /metrics is not a document.
        const metricsHeaders = new Headers({ "content-type": "text/plain; version=0.0.4; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", "x-frame-options": "DENY", "referrer-policy": "no-referrer", "permissions-policy": "camera=(), microphone=(), geolocation=(), payment=()" });
        // The text page is rebuilt per scrape and grows with the fleet, so it
        // negotiates like polled JSON (br/zstd/gzip at the cheap level, Vary on
        // every reply): a scraper offering an encoding gets the smaller body,
        // one offering none gets identity, and a codec failure never fails the
        // scrape. Measured on a 200-line page: ~17.5 KB raw to ~0.37 KB br.
        const metricsReply = async (text: string): Promise<Response> => {
          const { body, encoding } = await negotiateJson(req, encoder.encode(text), ts);
          metricsHeaders.set("vary", "Accept-Encoding");
          if (!encoding) return new Response(body as BodyInit, { headers: metricsHeaders });
          metricsHeaders.set("content-encoding", encoding);
          metricsHeaders.set("content-length", String(body.byteLength));
          return new Response(body as BodyInit, { headers: metricsHeaders });
        };
        // The fleet page fans out SSH and carries machine/repo labels, so it needs
        // the full cookie gate, not just a cookie value: a foreign Origin or a
        // cross-site fetch stamp (the same refusals `denied()` makes for a read)
        // falls back to the cookie-free self series instead of scraping the fleet.
        // Absent headers (a real scraper/clients) pass, on the loopback Host check.
        const fleetOrigin = req.headers.get("origin");
        const fleetGranted = hasSession(req)
          && (fleetOrigin === null || originAllowed(fleetOrigin))
          && !crossSiteFetch(req);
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
        // Liveness only: Host check, no cookie, no sortie/ssh fan-out (like cookie-free
        // /metrics self series). Answers whether the event loop turns; readiness (fleet
        // reachable) is deliberately not folded in so a dead machine cannot false-negative
        // the probe. Tracked like /metrics so a probe loop is visible in RED/access logs.
        if (!hostAllowed(req.headers.get("host"))) {
          logLine("warn", "request denied", { rid, route, reason: "bad host" }, undefined, ts);
          return finish(bad("unexpected Host header", 421));
        }
        const body = req.method === "HEAD" ? null : "ok\n";
        // Same hardening as cookie-free /metrics: nosniff stops a browser or proxy reinterpreting
        // the plain-text liveness body, DENY/no-referrer close framing and referer leaks. No CSP:
        // /healthz is not a document, like /metrics.
        return finish(new Response(body, { headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", "x-frame-options": "DENY", "referrer-policy": "no-referrer", "permissions-policy": "camera=(), microphone=(), geolocation=(), payment=()" } }));
      }
      if (url.pathname === "/api/otlp/v1/traces" && req.method === "POST") {
        if (!hostAllowed(req.headers.get("host"))) { logLine("warn", "request denied", { rid, route, reason: "bad host" }, undefined, ts); return finish(bad("unexpected Host header", 421)); }
        if (!otlpDigest) return finish(bad("OTLP ingestion is disabled", 404));
        // Any website can make the browser post here. No exporter is one, and its guesses would use up the exporter's attempts.
        const otlpOrigin = req.headers.get("origin");
        if ((otlpOrigin !== null && !originAllowed(otlpOrigin)) || crossSiteFetch(req)) { logLine("warn", "request denied", { rid, route, reason: "bad origin" }, undefined, ts); return finish(bad("cross-origin request refused", 403)); }
        // Throttle like /login: prune, refuse while the window is full (same
        // 401 as a bad bearer), else claim this attempt before the compare so
        // concurrent guesses cannot all read below-cap. A success clears the
        // window (below); a 415 wrong-content-type is not a bearer guess and
        // stays uncounted (the claim records the failure only on refusal).
        const otlpNow = now();
        while (otlpFailures.length && ageOf(otlpNow, defined(otlpFailures[0])) >= OTLP_WINDOW_MS) otlpFailures.shift();
        if (otlpFailures.length >= OTLP_MAX_FAILURES) { logLine("warn", "request denied", { rid, route, reason: "bad OTLP bearer" }, undefined, ts); return finish(bad("invalid OTLP bearer", 401)); }
        const bearer = /^Bearer ([A-Za-z0-9_-]{43,128})$/i.exec(req.headers.get("authorization") ?? "")?.[1];
        if (!bearer || !timingSafeEqual(digestOf(bearer), otlpDigest)) { otlpFailures.push(otlpNow); logLine("warn", "request denied", { rid, route, reason: "bad OTLP bearer" }, undefined, ts); return finish(bad("invalid OTLP bearer", 401)); }
        otlpFailures.length = 0;
        if (req.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
          return finish(bad("OTLP requires application/json", 415));
        }
        try {
          const payload = await body(req);
          // Snapshot after the body read, with no await before the synchronous ingest:
          // a concurrent exporter's ingest landing during `body()` must not inflate
          // this request's dropped-span delta (or fire its warn for another's drops).
          const countsBefore = { accepted: agentTraces.accepted, dropped: agentTraces.dropped, deduped: agentTraces.deduped };
          const ok = agentTraces.ingest(payload, now());
          reg.otlpIngestCounts(agentTraces);
          if (ok && agentTraces.dropped > countsBefore.dropped) {
            // Valid envelope, unusable spans (wrong scope/name, zeroed ids): the fleet
            // reads null traces with no other reason — name this request's delta beside
            // the rid (cumulative totals would misattribute earlier exporters' drops).
            logLine("warn", "OTLP spans dropped", { rid, route, accepted: agentTraces.accepted - countsBefore.accepted, dropped: agentTraces.dropped - countsBefore.dropped, deduped: agentTraces.deduped - countsBefore.deduped }, undefined, ts);
          }
          // An invalid envelope (no `resourceSpans` array) reaches here parsed, so the
          // malformed-body arm below never names it: log it beside its 400 like that
          // arm, or a broken exporter reads as silent accepted-nothing. Counts are
          // unchanged (nothing was walked); the payload itself is never logged.
          if (!ok) logLine("warn", "OTLP body invalid", { rid, route, error: "invalid OTLP trace export" }, undefined, ts);
          return finish(ok ? json({}) : bad("invalid OTLP trace export"));
        } catch (e) {
          if (e instanceof LaunchError) {
            // A malformed/oversized body before ingest names no span counts (nothing
            // was walked), so the dropped-spans warn above never fires for it: log the
            // refusal with rid+route+cause beside the 400, or a broken exporter reads
            // as a silent accepted-nothing. The body itself is never logged.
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
      // Deny by default: `denied()` above is called per matched route, so a new
      // handler added before this catch would ship without any auth unless its
      // author remembers to ask. Anything reaching here matched nothing: refuse
      // an unauthenticated or cross-origin caller (acting for a non-read verb)
      // and only then say 404, so the answer never depends on remembering.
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
            reg.streamRefused("stats");
            logLine("warn", "telemetry stream refused: streaming cap reached", { ...ridField(), id: d.id, live: streamingLive }, undefined, ts);
            if (ws.readyState === WebSocket.OPEN) ws.close(1011, "too many live streams");
            return;
          }
          // Subscribe before start(): a spawn failure broadcasts `down` and schedules
          // its retry only to current subscribers, so the first watcher must already be in.
          // Pin the subscribed collector on the socket data: the close handler must
          // detach from it even if a release replaced it in `collectors` meanwhile —
          // re-fetching by id there could miss this collector (leaking this
          // subscriber and its slot) or stop a successor it never joined.
          d.collector = c;
          const first = c.subs.size === 0;
          c.subs.add(ws);
          if (first && !idle.has(c)) c.start(history ? "full" : d.mode);
          else {
            unpark(c);
            c.resume(d.mode === "full");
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
              // `stop()` releases the map entry only through the slot release
              // (`dropSlot` → `onRelease`); a collector that never claimed a slot
              // (cap-deferred) or already released it keeps its map entry pinned
              // for the server's life, one per failed replay, until a later open
              // reuses or releases it by id.
              if (collectors.get(d.id) === c) collectors.delete(d.id);
            }
          }
          return;
        }
        if (d.kind === "desktop") {
          if (!streamSlot()) {
            reg.streamRefused("desktop");
            logLine("warn", "desktop stream refused: streaming cap reached", { ...ridField(), id: d.id, live: streamingLive }, undefined, ts);
            if (ws.readyState === WebSocket.OPEN) ws.close(1011, "too many live streams");
            return;
          }
          // Raw RFB both ways: the page's VNC client talks to the machine's server through this pipe.
          let vnc: Subprocess<"pipe", "pipe", "pipe">;
          try {
            vnc = Bun.spawn([cfg.sortie, "ssh", d.id, "--", DESKTOP_SCRIPT], { stdin: "pipe", stdout: "pipe", stderr: "pipe", ...GROUP_SPAWN, env: childEnv(process.env) });
          } catch (e) {
            streamDone();
            // Counted like the collector's spawn failure (collector.ts): the attempt is in the
            // total, but no live gauge was claimed (streamStart below never ran), so no end.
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
          // The pipe is read through an explicit reader so the socket's close can cancel
          // it: `for await` with the readyState guard alone kept draining (and buffering
          // nowhere, but pinning the stream and the `sortie ssh` child) for the child's
          // life after the page left, since only the kill in `close` half-ended it.
          const stdoutReader = vnc.stdout.getReader();
          const stopStdout = () => { cancelReader(stdoutReader); stopStderr(); };
          d.stopStdout = stopStdout;
          // Desktop delivery is backpressured (`wsDesktopSend`): a frame the socket
          // buffer refuses (-1) parks this read until `drain` (or the stall teardown),
          // so a slow reader throttles the child at its pipe instead of discarding
          // frames behind a socket that reads as healthy. The stall callback ends
          // the child and the socket: the exited path below then frees the slot.
          const onDesktopStall = (): void => {
            logLine("warn", "desktop socket stalled, ending stream", { ...ridField(), id: d.id }, undefined, ts);
            d.stopStdout?.();
            endStdin(vnc);
            endStream(d);
            if (ws.readyState === WebSocket.OPEN) ws.close(1011, "desktop reader stalled");
          };
          void (async () => {
            try {
              for (;;) {
                const { done, value } = await stdoutReader.read();
                if (done) break;
                // `ws.data` here is `DesktopData` (this handler only runs for desktop sockets); the handler's `ServerWebSocket<WSData>` still types it as the union, so narrow once at this boundary.
                await wsDesktopSend(ws as ServerWebSocket<DesktopData>, value, onDesktopStall, ts, timers);
                if (ws.readyState !== WebSocket.OPEN) break;
              }
            } catch (e) {
              // A cancel from the socket's close is the normal end, not a read failure.
              if (ws.readyState === WebSocket.OPEN) logLine("error", "desktop stream read failed", { ...ridField(), id: d.id, ...errFields(e) }, undefined, ts);
            } finally {
              releaseReader(stdoutReader);
            }
          })();
          void (async () => {
            // Only the last line is reported; cap stderr so a streaming VNC error cannot buffer without bound.
            // `exited` can reject (a wait failure; see collectOutput in spawn.ts): settle
            // with the runtime's exit code (-1) so the cleanup below still runs —
            // without it the streaming slot and live gauge leak for the socket's life
            // and the peer never learns the stream ended.
            let code = vnc.exitCode ?? -1;
            try {
              code = await vnc.exited;
            } catch (e) {
              logLine("error", "desktop exited promise rejected", { ...ridField(), id: d.id, ...errFields(e) }, undefined, ts);
            }
            // The child is gone, but a grandchild (the sessions cat) can hold the
            // stdout pipe: cancel the reader here too, not only in the socket close,
            // or it stays pending (stream + lock) for the grandchild life.
            d.stopStdout?.();
            streamProcs.delete(d);
            const outcome = streamOutcome(d, code);
            reg.streamEnd("desktop", outcome);
            streamDone();
            // EOF on the child's stdin: the DESKTOP_SCRIPT's `cat >&3` then sees the
            // client side is gone and the script exits even if the VNC read never ends.
            // Without this the open pipe fd outlives the socket whenever this process
            // (not the kill in `close`) is what ends the stream.
            endStdin(vnc);
            const last = lastLines(drained.text(), 1);
            logLine(outcome === "error" ? "warn" : "info", "desktop stream ended", { ...ridField(), id: d.id, kind: "desktop", exitCode: code, outcome, stderr: redactedTail(last, 500) || null }, undefined, ts);
            if (ws.readyState === WebSocket.OPEN) ws.close(1011, truncateUtf8(redactedTail(last, CLOSE_REASON_MAX), CLOSE_REASON_MAX) || "desktop stream ended");
          })();
          return;
        }
        if (d.refused) return refuseTerm(ws, d, d.refused.message, 1008, d.refused.status === 409);
        if (!streamSlot()) {
          reg.streamRefused("terminal");
          d.provisionSlot?.();
          if (d.launchScopeKey) wsLaunches.release(d.launchScopeKey, d.claimToken);
          if (d.idempotencyKey) wsLaunches.release(d.idempotencyKey, d.claimToken);
          if (d.coalesceKey) componentUpdates.release(d.coalesceKey, d.coalesceToken);
          if (d.componentsKey) componentUpdates.release(d.componentsKey, d.coalesceToken);
          logLine("warn", "terminal stream refused: streaming cap reached", { ...ridField(), argv0: d.argv[0] ?? null, live: streamingLive }, undefined, ts);
          return refuseTerm(ws, d, "too many live streams", 1011);
        }
        // A keyed components retry whose outcome already settled replays it as the
        // exit frame instead of spawning a second install; the claim twins were never
        // taken on this path, so nothing frees here.
        if (d.componentsValue) {
          // This replay spawns nothing, so it must hand the cap slot claimed above
          // straight back (the spawn arm releases it in its `exited` handler): each
          // lost-socket retry otherwise stranded one slot, and 256 retries bricked
          // every terminal/desktop stream for the server's life. The release rides
          // the same `.then` arm that sends the exit frame, so a socket closed
          // mid-replay still frees it; the `close` handler cannot, since it has no
          // proc to kill on this arm and frees nothing for a never-spawned term.
          void d.componentsValue.then((value) => {
            streamDone();
            const ok = (JSON.parse(value) as { ok?: unknown }).ok === true;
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
            // -1: the page is behind and the frame is queued (past 16 MiB Bun drops
            // frames). Never pause the socket here: that stops
            // its input, not the PTY, so Ctrl-C could not end the output. Arm the stall
            // bound (`termStall`, `TERM_STALL_MS`): a reader that never drains would
            // otherwise pin the slot, the process group and its fds for the socket's
            // life. The timer kills the group; the exited path then frees the slot and
            // closes the socket.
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
            // No PTY on this host (headless CI sandbox, restricted /dev/ptmx, musl
            // target without ptys): Bun throws synchronously ("Failed to open PTY")
            // instead of degrading. Fall back to pipes so the validated argv still
            // runs; only a real missing binary (ENOENT) stays a spawn failure.
            if (!/pty/i.test(ptyError instanceof Error ? ptyError.message : String(ptyError))) throw ptyError;
            logLine("warn", "terminal PTY unavailable, falling back to pipes", { ...ridField(), argv0: d.argv[0] ?? null, ...(d.id ? { id: d.id } : {}), kind: "terminal", outcome: "spawn", ...errFields(ptyError) }, undefined, ts);
            proc = Bun.spawn([cfg.sortie, ...d.argv], {
              ...(d.cwd !== undefined ? { cwd: d.cwd } : {}),
              stdin: "pipe", stdout: "pipe", stderr: "pipe",
              ...GROUP_SPAWN,
              env: sessionEnv(process.env),
            });
            // No pty: stdout/stderr are pumped to the socket and stdin takes the
            // input frame in `message` (see the `pipeTerm` arm there).
            d.pipeTerm = true;
            // Register the readers for cancel, like the desktop arm, so a socket close
            // (or `stopAll`) releases them at once: a grandchild holding a pipe open
            // past the group kill otherwise keeps both readers pending — streams and
            // locks pinned — for the grandchild's life, long after the tab is gone.
            const readers: { cancel(): Promise<unknown>; releaseLock(): void }[] = [];
            d.stopStdout = () => { for (const r of readers) cancelReader(r); };
            for (const stream of [proc.stdout, proc.stderr] as ReadableStream<Uint8Array>[]) {
              void (async () => {
                const reader = stream.getReader();
                readers.push(reader);
                try {
                  for (;;) {
                    const { done, value } = await reader.read();
                    if (done) break;
                    termSend(value);
                  }
                } catch (e) {
                  // A cancel from the socket's close is the normal end; a live
                  // socket's read failure is a truncated terminal, named like the
                  // desktop stdout arm above instead of freezing silently.
                  if (ws.readyState === WebSocket.OPEN) logLine("error", "terminal pipe read failed", { ...ridField(), argv0: d.argv[0] ?? null, ...(d.id ? { id: d.id } : {}), kind: "terminal", ...errFields(e) }, undefined, ts);
                } finally { releaseReader(reader); }
              })();
            }
          }
        } catch (e) {
          streamDone();
          // Counted like the collector's spawn failure (collector.ts): the attempt is in the
          // total, but no live gauge was claimed (streamStart below never ran), so no end.
          reg.streamEnd("terminal", "spawn");
          d.provisionSlot?.();
          // The launch never started, so its key is free for the caller's retry.
          if (d.launchScopeKey) wsLaunches.release(d.launchScopeKey, d.claimToken);
          if (d.idempotencyKey) wsLaunches.release(d.idempotencyKey, d.claimToken);
          if (d.coalesceKey) componentUpdates.release(d.coalesceKey, d.coalesceToken);
          if (d.componentsKey) componentUpdates.release(d.componentsKey, d.coalesceToken);
          logLine("error", "terminal spawn failed", { ...ridField(), argv0: d.argv[0] ?? null, ...(d.id ? { id: d.id } : {}), kind: "terminal", outcome: "spawn", ...errFields(e) }, undefined, ts);
          if (ws.readyState === WebSocket.OPEN) sendExit(ws, d, -1, 1011, "cannot run sortie");
          return;
        }
        d.proc = proc;
        streamProcs.add(d);
        reg.streamStart();
        // A components install can outrun the claim TTL: heartbeat the claim while it runs,
        // or a duplicate terminal admitted past the TTL would race the same renames.
        if (d.coalesceKey) { const coalesceKey = d.coalesceKey; d.claimRefresh = everyMs(timers, () => componentUpdates.refresh(coalesceKey, d.coalesceToken), Math.floor(COMPONENTS_DEDUP_TTL_MS / 3)); }
        // So can a launch: a keyed retry after it succeeded would start a second machine.
        if (d.launchScopeKey) { const scopeKey = d.launchScopeKey; d.claimRefresh = everyMs(timers, () => wsLaunches.refresh(scopeKey, d.claimToken), Math.floor(LAUNCH_DEDUP_TTL_MS / 3)); }
        const provisionTimer = d.provisionSlot && timers.setTimeout(() => endOverdue(d), PROVISION_RUNTIME_MS);
        // `exited` can reject (a wait failure; see collectOutput in spawn.ts): settle
        // it with the runtime's exit code (-1) so the slot, provision slot and socket
        // cleanup below still run instead of leaking for the tab's life.
        const settledExited = proc.exited.then((code) => code, (e: unknown) => {
          logLine("error", "terminal exited promise rejected", { ...ridField(), argv0: d.argv[0] ?? null, ...(d.id ? { id: d.id } : {}), ...errFields(e) }, undefined, ts);
          return proc.exitCode ?? -1;
        });
        void settledExited.then((code) => {
          const outcome = streamOutcome(d, code);
          // The slot/metric bookkeeping sits in `finally`: a throw
          // in the log or socket half must not skip the stream-slot release and
          // strand the counter at its cap for the server's life. The send arm
          // already handles its own throw; the outer catch reports the rest.
          try {
            if (provisionTimer) timers.clearTimeout(provisionTimer);
            d.provisionSlot?.();
            clearOrphan(d);
            clearTermStall(d, timers);
            // The child is gone but a grandchild can hold its pipes: cancel the
            // pipe-term readers here too, as the desktop exited path does, or they
            // stay pending until that grandchild exits on its own.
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
              // The peer went away between the check and the send: the terminal already
              // ended and its bookkeeping below is done, so this is a lost exit frame,
              // not a failure to report by throwing out of the exited handler.
              logLine("warn", "terminal exit send failed, frame dropped", { ...ridField(), argv0: d.argv[0] ?? null, ...(d.id ? { id: d.id } : {}), exitCode: code, ...errFields(e) }, undefined, ts);
            }
          } catch (e) {
            logLine("error", "terminal exit cleanup failed", { ...ridField(), argv0: d.argv[0] ?? null, ...(d.id ? { id: d.id } : {}), exitCode: code, ...errFields(e) }, undefined, ts);
          } finally {
            reg.streamEnd("terminal", outcome);
            streamDone();
            if (d.claimRefresh) { d.claimRefresh(); d.claimRefresh = null; }
            // The dedup window runs from exit, not from claim: a launch client reaped at
            // the provisioning cap would otherwise leave its claim already TTL-expired at
            // exit, so the next retry under the same key provisions a second machine.
            // Refreshing the pair re-stamps the client key (the retained window) and the
            // hash guard in one stamp; the guard's twin entry is then freed so a later
            // deliberate relaunch runs again while the keyed retry still replays as a hit.
            // An exit of 1 to 127, or 130 after Ctrl-C, is sortie's own answer that the launch
            // failed: the page may still hold this key, and its next Launch must run.
            if (d.idempotencyKey && (code > 0 && code < 128 || code === 130)) wsLaunches.release(d.idempotencyKey, d.claimToken);
            else if (d.idempotencyKey) wsLaunches.refresh(d.idempotencyKey, d.claimToken);
            if (d.launchScopeKey) wsLaunches.release(d.launchScopeKey, d.claimToken);
            if (d.coalesceKey) componentUpdates.release(d.coalesceKey, d.coalesceToken);
            // A keyed update's outcome replaces its client twin (like a guarded replay):
            // the window runs from exit, so a lost-socket retry under the same key replays
            // the outcome instead of installing again, while the op guard frees above so a
            // later deliberate update runs again. A failed outcome frees the key instead,
            // like the HTTP twin, so the holder's retry re-runs.
            if (d.componentsKey && d.id) {
              if (code === 0) { componentUpdates.release(d.componentsKey, d.coalesceToken); componentUpdates.seedReplay(d.componentsKey, `components:${d.id}:update`, JSON.stringify({ ok: true, output: "" })); }
              else componentUpdates.release(d.componentsKey, d.coalesceToken);
            }
          }
        });
      },
      message(ws, msg) {
        const d = ws.data;
        if (d.kind === "desktop") {
          // A frame arriving after the VNC proc exited must not throw out of the
          // handler (Bun logs it as an uncaught error): the exited path already
          // owns closing the socket.
          if (typeof msg === "string" || !d.proc || d.proc.exitCode !== null) return;
          // A write to a just-exited proc's stdin must not throw out of message()
          // (Bun logs it uncaught and the socket may stay half-open): the exited
          // path owns closing it, so a write failure here is expected-close noise.
          // Every frame still queued fails with it: one line per stream.
          const onDesktopWriteErr = (e: unknown) => {
            if (d.inputFailed) return;
            d.inputFailed = true;
            logLine("warn", "desktop input write failed, dropping frame", { ...ridField(), id: d.id, ...errFields(e) }, undefined, ts);
          };
          try {
            let wrote: number | Promise<number>;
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
              wrote = d.proc.stdin.write(fwd);
            } else {
              wrote = d.proc.stdin.write(msg);
            }
            if (typeof wrote !== "number") void wrote.catch(onDesktopWriteErr);
            const flushed = d.proc.stdin.flush();
            if (typeof flushed !== "number") void flushed.catch(onDesktopWriteErr);
          } catch (e) {
            onDesktopWriteErr(e);
          }
          return;
        }
        if (d.kind === "term") {
          d.heard = true;
          d.end?.();
        }
        if (d.kind !== "term" || !d.proc || (!d.proc.terminal && !d.pipeTerm) || d.proc.exitCode !== null || typeof msg !== "string") return;
        const termProc = d.proc;
        let m: { t?: unknown; d?: unknown; c?: unknown; r?: unknown };
        try {
          m = JSON.parse(msg) as typeof m;
        } catch (e) {
          logLine("warn", "terminal input frame is not JSON, dropped", { ...ridField(), ...(d.id ? { id: d.id } : {}), ...errFields(e) }, undefined, ts);
          return; // malformed frame from the page: nothing to type
        }
        if (typeof m !== "object" || m === null) {
          // A JSON scalar carries no command; reading .t would throw. Logged like
          // the non-JSON arm above: a page sending scalars is desynced, invisibly
          // otherwise (the same frame in web/term.ts warns).
          logLine("warn", "terminal input frame is not an object, dropped", { ...ridField(), ...(d.id ? { id: d.id } : {}), frame: tailChars(redact(msg), 100) }, undefined, ts);
          return;
        }
        // A write/resize to a just-exited terminal must not throw out of message()
        // (Bun logs it uncaught): the exited path owns closing the socket, so a
        // failure here is the same expected-close noise as the desktop write above.
        const onTermWriteErr = (e: unknown) => {
          if (d.inputFailed) return;
          d.inputFailed = true;
          logLine("warn", "terminal input write failed, frame dropped", { ...ridField(), ...(d.id ? { id: d.id } : {}), ...errFields(e) }, undefined, ts);
        };
        try {
          // Piped fallback has no terminal: input goes to stdin, resize is a
          // no-op (a pipe carries no window size; the remote client reads its
          // own defaults). The pty arm is untouched.
          if (d.pipeTerm) {
            if (m.t === "i" && typeof m.d === "string" && typeof termProc.stdin === "object") {
              const wrote = termProc.stdin.write(m.d);
              if (typeof wrote !== "number") void wrote.catch(onTermWriteErr);
              const flushed = termProc.stdin.flush();
              if (typeof flushed !== "number") void flushed.catch(onTermWriteErr);
            }
          } else if (termProc.terminal) {
            const term = termProc.terminal;
            if (m.t === "i" && typeof m.d === "string") term.write(m.d);
            else if (m.t === "r") term.resize(dim(String(m.c), d.cols), dim(String(m.r), d.rows));
          }
        } catch (e) {
          onTermWriteErr(e);
        }
      },
      close(ws) {
        const d = ws.data;
        if (d.kind === "stats") {
          // Only the collector this socket subscribed to (pinned at open): a
          // release may have replaced it in `collectors` with a fresh one a new
          // watcher is already using, and this socket was never subscribed there.
          const c = d.collector;
          if (c?.subs.has(ws)) {
            c.subs.delete(ws);
            if (c.subs.size === 0) {
              // Cover one 30s profile refresh. Idle streams hold a slot but perform no sampling.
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
          // Release every backpressured pipe read parked in `wsDesktopSend`: its
          // stall timer would otherwise outlive the socket and fire on a dead
          // child. Releasing a waiter clears its timer and resolves it.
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
        if (!d.keepOnClose) {
          // Attach/logs/shell end with their tab (the remote run keeps going in tmux).
          // Cancel pipe-term readers first, as the desktop arm does: the child's
          // pipes outlive the group kill when a grandchild holds them, and a reader
          // left pending pins its stream past the tab's life.
          d.stopStdout?.();
          streamProcs.delete(d);
          endStream(d);
        } else if (streamProcs.has(d)) { // still running: `exitCode` is null after a death by signal too
          // `keepOnClose`: the local client works on without its tab, so its claim
          // heartbeat and pipe readers stay until it exits (a cancelled reader would
          // break its next write). Past its bound reap the local group (never the
          // remote run).
          // Clear any timer a duplicate close armed first: overwriting it would
          // strand the earlier timer (uncancellable) and kill the group twice.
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
  // The bound port resolves the CSP scope: a configured port of 0 (ephemeral, tests) binds an
  // ephemeral one, and the headers must name the port actually listened on. Re-scoped once here,
  // before the server is returned; no request can arrive before that.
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
  // Graceful shutdown seam: stop every telemetry collector and every live
  // terminal/desktop process group, then close the listener. Without the
  // stream kill, SIGTERM would orphan detached `sortie` children (desktop
  // VNC pipes, non-keepOnClose terminals) holding fds past the exit. A launch
  // or update in progress gets SIGTERM and ends itself: sortie then removes the
  // machine it was starting, up to two minutes past this process. `main` wires SIGTERM/SIGINT
  // to this; tests call `server.stop(true)` directly and never install
  // signal handlers.
  managerServer.stopAll = () => {
    // Each cleanup step is guarded: one throwing stop (a collector kill, a
    // history close) must not skip the remaining cleanup or the listener
    // close below — `main`'s signal handler already names a stopAll failure
    // and exits nonzero, but only for the first one, and a mid-stopAll throw
    // left every later stream group and the listener itself unreaped.
    let failure: unknown;
    const step = (run: () => void) => { try { run(); } catch (e) { failure ??= e; logLine("error", "shutdown cleanup step failed", { ...errFields(e) }, undefined, ts); } };
    step(() => clearProcessContext(reg, logSearch.append, ts));
    step(() => provisioning.stop());
    step(() => stopping.abort());
    step(() => paseoTunnels.stopAll());
    // Parked idle collectors hold a 45 s stop timer outside `Collector.stop`:
    // clear them here or they fire into a stopped server (a second `stop()` on a
    // collector whose map entry `stopAll` already dropped), exactly as the
    // keepOnClose orphan timers below are cleared for the same reason.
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


/** Whether this process was started with SIGHUP ignored, by its bit in the mask of ignored signals. Unreadable counts as ignored. */
async function hangupIgnored(): Promise<boolean> {
  try {
    const mask = process.platform === "linux"
      ? /^SigIgn:\s*([0-9a-f]+)$/m.exec(await Bun.file("/proc/self/status").text())?.[1]
      : /^\s*([0-9a-f]+)\s*$/i.exec(Bun.spawnSync(["ps", "-o", "sigignore=", "-p", String(process.pid)], { ...GROUP_SPAWN, env: childEnv(process.env), timeout: 2000 }).stdout.toString())?.[1];
    return mask === undefined || (Number.parseInt(mask.slice(-2), 16) & 1) === 1;
  } catch { return true; }
}

async function main() {
  // Help/version/usage are handled before loadConfig and before any sortie
  // spawn: they must work with an invalid env, no sortie on PATH, and no
  // network. Only a bare invocation serves.
  const cli = parseCliArgs(expandSeparator(rawArgv(), process.argv.slice(2)));
  // A closed pipe (`--help | head`) surfaces EPIPE: through process.stdout/
  // stderr Bun reports it asynchronously as an uncaught stack trace with
  // exit 1, reading as a runtime failure for a successful help/version the
  // reader simply stopped reading. Write the CLI text with synchronous
  // writeSync instead, swallowing EPIPE only (exit codes below still
  // stand); any other write error propagates.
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
  // Offline restore proof (docs/recovery.md): before loadConfig, like
  // help/version — a broken serving env (unknown key, bogus history
  // path) must not be able to make the proof itself fail, and sortie is
  // never spawned. Read-only: `verifyHistoryFile` opens the source
  // readonly, creates nothing, writes nothing. Exit 0 iff a real
  // restore open would accept the file; exit 1 naming the first failure
  // (privacy gate, integrity, foreign keys, schema pin, missing/empty).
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
      // ConfigError messages name the variable and (for paths/ports) the offending
      // spelling, never a secret value: the OTLP token is validated by shape only
      // and its error prints no value. errFields redacts like every other field.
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
    // Refuse a missing source before opening: `MetricHistory` creates a fresh
    // empty DB at a nonexistent path (its server-start behavior), which would
    // snapshot as a successful empty backup and mask a wrong-path cron job
    // until restore. A backup must exit 1 naming the path instead. Same for a
    // zero-byte source (a `touch`ed or truncated file): opening it would
    // initialize and snapshot a brand-new empty database as a success.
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
      // A close throw here would mask the backup failure named above (or
      // fail a written backup); name it beside the outcome instead.
      try { store?.close(); } catch (e) { logLine("warn", "history backup store close failed", { ...errFields(e) }, undefined, wallClock(cfg)); }
    }
    logLine("info", "history backup written", { dest: cli.dest }, undefined, wallClock(cfg));
    return;
  }
  // Startup logs before the server exists still carry this process's injected wall clock
  // (`cfg.now`, the same seam `startServer` uses), so a replay fixes their timestamps too.
  // The global capture is installed after `cfg` exists for the same reason: its lines take
  // the injected clock (`ts`) instead of the real one a replay cannot fix.
  const ts = wallClock(cfg);
  installGlobalErrorCapture(ts);
  // No `logFailure`: the fatal line below names the cause and remediation once;
  // the shared warn line there duplicated it (same failure, two severities).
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
    // A taken port is the common start failure: name the configured port, not just Bun's EADDRINUSE.
    // A configured history DB that fails to open (corrupt, wrong mode/owner, unreadable —
    // `MetricHistory` opens after `Bun.serve` inside `startServer`) reaches this same catch:
    // reporting it as `cannot bind` with the port sent the operator to free a port that was
    // never taken, and reporting a taken port as `cannot open history database` (when
    // history is merely configured) sends them to inspect a healthy DB while the port
    // stays taken. Discriminate on the error itself: Bun's bind failure names the
    // `listen` call (a taken port, one below 1024 without the right to it), a history
    // open failure never does.
    if (cfg.history && !(e instanceof Error && "syscall" in e && e.syscall === "listen")) {
      logLine("error", "cannot open history database", { history: cfg.history.file, ...errFields(e) }, undefined, ts);
    } else {
      logLine("error", "cannot bind", { host: BIND_HOST, port: cfg.port, ...errFields(e) }, undefined, ts);
    }
    process.exit(1);
  }
  // Graceful shutdown: SIGTERM/SIGINT from systemd/launchd/Ctrl-C must
  // not orphan detached streaming groups. Bun's default SIGTERM exit leaves
  // collector/terminal/desktop children running. Stop collectors and the
  // listener, then exit. `on`, not `once`: Ctrl-C under `sortie manager` arrives
  // twice (terminal and sortie), and without a listener the second one would end
  // this process in the middle of the cleanup.
  const onSignal = (sig: string) => {
    logLine("info", "shutdown signal", { signal: sig }, undefined, ts);
    try {
      server.stopAll();
    } catch (e) {
      // `stopAll` failing mid-cleanup can leave a collector or stream group
      // unreaped. Name it and exit nonzero: a swallowed failure exiting 0
      // reads as a clean shutdown to the supervisor, orphaning children
      // with no trace (the streams' own stop paths log their failures).
      try { logLine("error", "shutdown cleanup failed", { signal: sig, ...errFields(e) }, undefined, ts); } catch { /* exit below still ends the listener */ }
      process.exit(1);
    }
    process.exit(0);
  };
  process.on("SIGTERM", () => onSignal("SIGTERM"));
  process.on("SIGINT", () => onSignal("SIGINT"));
  // The terminal window was closed. A listener would undo `nohup`, which has the signal ignored.
  if (!await hangupIgnored()) process.on("SIGHUP", () => onSignal("SIGHUP"));
  // The ready line carries the full effective config (tokens excluded) so a misconfigured
  // start (wrong sortie, unexpected profiles dir, a budget/history/Nomad setting the
  // operator believes is on but a stray .env left off) is visible in the log, not
  // downstream as inexplicably unlimited launches or a silently disabled feature.
  // Absent optionals log explicitly (null/false), never by omission: logLine folds a
  // missing field away, so an absent key would read the same as a field never added.
  logLine("info", "ready", readyFields(cfg, server.port ?? cfg.port, schema), undefined, ts);
  // `sortie manager` reads this line, as spelled here, from stdout and opens the link. The token is
  // in no other output: the logs on stderr can be kept or shared.
  cliWrite(1, signInText(`http://${BIND_HOST}:${server.port}/login#${token}`, packageVersion(), screenOf(isatty(1), process.env)));
}

if (import.meta.main) await main();
