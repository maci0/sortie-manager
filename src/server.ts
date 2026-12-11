import type { Server, Subprocess } from "bun";
import { createHash, timingSafeEqual } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { basename, isAbsolute, join } from "node:path";
import { assetResponse as assetResponseBase, IMMUTABLE_CC, REVALIDATE_CC, type AssetCache } from "./assets.ts";
import { BIND_HOST, ConfigError, loadConfig, sessionEnv, type Config } from "./config.ts";
import { DESKTOP_SCRIPT, NOVNC_MODULE, NOVNC_ROOT, viewOnlyFilter } from "./desktop.ts";
import { launchArgv, LaunchError } from "./launch.ts";
import { copyCount, detachedArgv, launchCopies } from "./copies.ts";
import { parseProbe, probeScript, redact } from "./probes.ts";
import { GROUP_SPAWN, collectOutput, killGroup } from "./spawn.ts";
import { aggregate, journalScript, parseJournal, type RunStats } from "./gauntlet.ts";
import { addPage, addReading, counterSum, ratePerS, render, scrapeScript, type Page, type Reading } from "./metrics.ts";
import { deleteProfile, errnoCode, listProfiles, ProfileError, saveProfile } from "./profiles.ts";
import { parseSchema, sortieJSON, type Schema, type SortieResult } from "./sortie.ts";
import { SESSION_ID } from "./session.ts";
import { Collector, type StatsData } from "./collector.ts";
import { componentsScript } from "./components.ts";
import { lastLines, tailChars, truncateUtf8 } from "./text.ts";
import { currentRequestId, enterRequest, errFields, errMessage, logLine, requestId, routeOf, withRequestId } from "./log.ts";
import { Registry } from "./registry.ts";
import { DedupLedger, idempotencyKey, validIdempotencyKey } from "./idempotency.ts";

const COOKIE = "sortie_manager";
const TOKEN_BYTES = 32;
/** Upper bound on one ssh probe; the remote scripts' own curls carry shorter deadlines. */
const SSH_PROBE_TIMEOUT_MS = 60_000;
/** Kept output per probe. The scrape script caps its page at 2 MB remotely; a journal's 5,000 tail events are the largest answer. */
const SSH_STDOUT_KEEP_BYTES = 8 * 1024 * 1024;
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
/** Probes queued behind SSH_PARALLEL. Past this a probe is refused at once (a spawn-shaped failure, so TTL caches evict it) instead of queueing without bound: queued probes hold HTTP handlers, and a wedged fleet would pile them up for the server's lifetime. */
const SSH_MAX_WAITING = 512;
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
/** Component-update coalescing window: an overlapping update of one machine runs once; a later call runs again. */
const COMPONENTS_DEDUP_TTL_MS = 10 * 60_000;
const COMPONENTS_DEDUP_MAX = 1024;
/** Fleet-action dedup window: a keyed retry of one logical release replays within it; overlapping unkeyed pull/prune/kill coalesce. */
const FLEET_ACTION_DEDUP_TTL_MS = 10 * 60_000;
const FLEET_ACTION_DEDUP_MAX = 512;
/**
 * Streaming spawns alive at once (`/ws/term`, `/ws/desktop`, one collector stream
 * per watched machine): each is a `sortie` process plus its fds pinned for the
 * socket's life, so the count is bounded here instead of by however many sockets
 * a client opens. Refused at once past the cap, never queued: a queued socket
 * holds its upgrade and a wedged fleet would pile them up.
 */
const STREAMING_MAX = 256;

/** Default clock for a server's elapsed-time reads: monotonic, and the one Registry uptime is built on when no `reg` is passed. See `wallClock` for the log-stamp instant. */
function serverClock(cfg: Config): () => number {
  return cfg.now ?? (() => performance.now());
}

/**
 * Clock for log-line `ts` stamps: an instant, not an elapsed read. An injected `cfg.now` is
 * read as that instant (a test's fixed epoch-ms), while the production default stays the real
 * wall clock: the monotonic default above counts ms since process start and is no instant
 * `Date` can stamp. Passing the monotonic clock here would stamp every production line 1970.
 */
function wallClock(cfg: Config): () => number {
  return cfg.now ?? (() => Date.now());
}

/**
 * One `sortie ssh` spawn that failed to start (binary missing): an answer the page can show.
 * The `cannot run` prefix matches sortieJSON's spawn errors, so callers can tell a
 * machine that is down from a binary that is missing (see the /api/gauntlet handler).
 */
function spawnFail(cfg: Config, e: unknown): { out: string; err: string; code: number; spawn: true } {
  return { out: "", err: `cannot run ${cfg.sortie}: ${e instanceof Error ? e.message : String(e)}`, code: -1, spawn: true };
}

/**
 * Document policy for one server: same-origin scripts, styles and fonts only; no framing or
 * objects. `img-src blob:` covers the desktop screenshot download; `connect-src` covers fetch
 * and the stats, terminal and desktop sockets, which the page opens only on its own origin over
 * loopback ws — the explicit loopback hosts at this server's bound port, not bare `ws:`/`wss:`,
 * so injected or compromised page code cannot exfiltrate over an arbitrary socket. A hardcoded
 * default port would block every socket on a server run on any other port (`'self'` covers
 * fetch but not the `ws://` URLs the page builds from `location.origin`). The page has no
 * inline script or style and no eval path, so `script-src 'self'` holds; three.js compiles
 * shaders via WebGL/WebGPU programs, not JS eval.
 */
function cspFor(port: number): string {
  // The bound port, plus the default 7777: a page served under the default listener stays
  // socket-capable even when this process bound elsewhere (loopback-only either way).
  const ports = port === 7777 ? [7777] : [port, 7777];
  const wsHosts = ports.flatMap((p) => [`ws://127.0.0.1:${p}`, `ws://localhost:${p}`, `ws://[::1]:${p}`]).join(" ");
  return `default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' blob: data:; connect-src 'self' ${wsHosts}; worker-src 'self' blob:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`;
}
/** The shared security headers, scoped to one server's port (its CSP `connect-src`). Per-server state: no module-scope header set names a port. */
function securityHeaders(port: number): Readonly<Record<string, string>> {
  return {
    "content-security-policy": cspFor(port),
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "referrer-policy": "no-referrer",
  };
}
/**
 * Fragment login page: the printed link is `/login#<token>`. Fragments are never sent to a
 * server, logged, or put in a Referer, so the credential stays out of every sink the query
 * form hit. The page reads the fragment, clears it from the address bar, and posts the token
 * to `/login`, which sets the cookie and redirects to `/`. No inline script in the app bundle
 * sense: this page's own CSP still allows only same-origin scripts, and the script here is
 * inline, so the page carries a nonce-free `script-src 'self'` would block it — hence the
 * relaxed policy on this page only (`script-src 'unsafe-inline'`, still `default-src 'none'`,
 * no framing, no objects). The script touches only `location.hash` and one same-origin fetch.
 */
const LOGIN_PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>sortie-manager sign-in</title>
<meta name="referrer" content="no-referrer">
<meta name="theme-color" content="#0a1424">
<style>
/* Same glass-cockpit tokens as web/style.css: night plate, B612, magenta only for the mark. Sign-in carries
   the palette without loading it: one line, no font fetch, same night plate as the app it opens onto. Flat:
   no shadow, no gradient. */
body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #0a1424; color: #d7e2f0; font: 0.9375rem/1.4 "B612", system-ui, sans-serif; }
main { width: min(26rem, 92vw); padding: 1.25rem 1.5rem; background: #12203a; border: 1px solid rgba(79, 216, 232, 0.16); border-left: 0.25rem solid #e26ad4; }
h1 { margin: 0 0 0.75rem; font-size: 1.125rem; letter-spacing: 0.04em; color: #e26ad4; }
h1 span { color: #8fa4bf; font-weight: 400; }
#signin-status { margin: 0; color: #8fa4bf; font-size: 0.8125rem; }
</style>
</head>
<body>
<main>
<h1>sortie <span>manager</span></h1>
<p id="signin-status" role="status" aria-live="polite">Signing in…</p>
</main>
<script>
(function () {
  var t = "";
  try { t = decodeURIComponent((location.hash || "").slice(1)); } catch (e) { t = (location.hash || "").slice(1); }
  try { history.replaceState(null, "", location.pathname); } catch (e) {}
  if (!t) { document.getElementById("signin-status").textContent = "Open the link sortie-manager printed at startup."; return; }
  fetch("/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ t: t })
  }).then(function (r) {
    if (r.redirected || r.ok) { location.href = "/"; return; }
    document.getElementById("signin-status").textContent = "Sign-in refused. Open the link sortie-manager printed at startup.";
  }).catch(function () {
    document.getElementById("signin-status").textContent = "Sign-in refused. Open the link sortie-manager printed at startup.";
  });
})();
</script>
</body>
</html>
`;
/** The login page's own headers: the shared set with its inline-script policy substituted. */
function loginHeaders(port: number): Readonly<Record<string, string>> {
  return {
    ...securityHeaders(port),
    "content-security-policy":
      "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  };
}

type TermData = { kind: "term"; argv: string[]; cwd?: string; cols: number; rows: number; keepOnClose: boolean; idempotencyKey?: string; claimToken?: object; coalesceKey?: string | undefined; coalesceToken?: object | undefined; proc?: Subprocess; id?: string };
type DesktopData = { kind: "desktop"; id: string; viewOnly: boolean; carry: Uint8Array; proc?: Subprocess<"pipe", "pipe", "pipe">; stopStdout?: () => void };
type WSData = TermData | StatsData | DesktopData;
/** A WebSocket close reason holds at most 123 bytes of UTF-8 (RFC 6455, section 5.5). */
const CLOSE_REASON_MAX = 123;
const PID_MAX = 4194304;
/** Login throttling: the only credential is a per-start bearer token, so refused sign-ins are
 * capped in a sliding window. Past the cap every sign-in (right token included) is refused
 * until the window slides past — a guessing burst slows to the window rate, and the operator's
 * own link still works once the burst passes. Loopback-only, so this is defense in depth on
 * top of a 192-bit token, never a lockout the operator cannot wait out. */
const LOGIN_MAX_FAILURES = 10;
const LOGIN_WINDOW_MS = 60_000;
const COMMIT_ID = /^[0-9a-f]{7,40}$/;

/* `json`/`fromSortie`/`bad` are per-server closures inside `startServer` (they carry that
 * server's port-scoped security headers); see the definitions there. */

/** Digest of a presented credential, compared against the server token's precomputed digest.
 * Hashing first keeps the compare constant-time at every input length: timingSafeEqual
 * needs equal lengths, and a length short-circuit would leak the token length by timing. */
function digestOf(a: string): Buffer {
  return createHash("sha256").update(a).digest();
}

function cookieOf(req: Request, name: string): string | undefined {
  for (const part of (req.headers.get("cookie") ?? "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return v.join("=");
  }
  return undefined;
}

function dim(v: string | null, fallback: number): number {
  // Decimal digits only: Number() also reads hex (`0x10` → 16), binary and exponent forms the
  // page never sends, so a crafted value would size the terminal instead of falling back.
  if (v === null || !/^\d+$/.test(v)) return fallback;
  const n = Number(v);
  return n > 0 && n <= MAX_DIM ? n : fallback;
}

async function body(req: Request): Promise<unknown> {
  // Count bytes as they arrive: `req.text()` would buffer an unbounded body before any size check.
  // Bytes, not UTF-16 units: "é" × 300k is 300k units but 600k bytes of body.
  const reader = req.body?.getReader();
  if (!reader) return {};
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let text = "";
  let bytes = 0;
  // The lock is released on every exit, success included: a reader left locked pins
  // the request body stream (and the connection behind it) past this handler.
  try {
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
      await reader.cancel().catch(() => {});
      throw new LaunchError("request body is not valid UTF-8");
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Already released or cancelled: nothing to give back.
    }
  }
  if (!text) return {};
  if (text.startsWith("\uFEFF")) throw new LaunchError("request body is not JSON");
  try {
    // A literal `null` body names no fields: hand back the empty object every
    // route's missing-field guard already answers, never a null to dereference.
    return (JSON.parse(text) as unknown) ?? {};
  } catch {
    throw new LaunchError("request body is not JSON");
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
      // Only check and update exist (the HTTP twin at `POST .../components` refuses the rest):
      // any other mode would silently run an update.
      return mode === "check" || mode === "update" ? ["ssh", id, componentsScript(id, mode === "check")] : null;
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
 * The built document and its chunks by file name. Built once at startup so the first request pays nothing.
 *
 * Bun's chunk hash is not a content hash: the same source built from a different
 * directory gets different chunk names (verified by building from two paths and
 * diffing: contents equal modulo the embedded names). Rename every chunk to
 * `chunk-<sha256(canonical content)[:8]>.<ext>`, where canonical content has every
 * chunk reference (file name or bare hash in the preload table) replaced by one
 * placeholder, so names depend only on source content. Two chunks with identical
 * canonical content get one name; their final contents are then also identical.
 *
 * Font outputs are the exception: their canonical name is the pinned file under
 * `/fonts/`, and the HTML preloads (renamed to `chunk-<hash>.woff2` like every
 * chunk) are rewritten to it. Serving `chunk-…woff2` would 404 — fontFile serves
 * only canonical names — so the preloads would waste a round trip each and fonts
 * would still waterfall behind the CSS.
 */
async function buildPage(): Promise<{ html: string; assets: Map<string, Uint8Array>; fonts: Map<string, Uint8Array> }> {
  const result = await Bun.build({
    entrypoints: [join(import.meta.dir, "..", "web", "index.html")],
    target: "browser",
    minify: true,
    splitting: true,
  });
  if (!result.success) throw new Error(`page build failed: ${result.logs.map((l) => l.message).join("; ")}`);
  // Keyed by decoded byte length of the pinned @fontsource woff2 files (web/fonts/*.woff2,
  // byte-identical to node_modules copies). A size miss after a fontsource bump must fail
  // the build, not silently ship inline base64: the handler below throws on a miss.
  const fontFiles: Record<number, string> = { 21160: "b612-latin-400-normal.woff2", 13244: "b612-latin-700-normal.woff2", 19048: "b612-mono-latin-400-normal.woff2" };
  const fontBase = (name: string): string | null => {
    // Hoisted out of the loop below: Object.values/regex per output instead of once per build.
    for (const file of fontFileList) {
      if (name === file || name.startsWith(`${file.slice(0, -6)}-`)) return file;
    }
    return null;
  };
  const fontFileList = Object.values(fontFiles);
  const raw = new Map<string, string>();
  const fonts = new Map<string, Uint8Array>();
  for (const out of result.outputs) {
    const name = basename(out.path);
    if (name.endsWith(".woff2")) {
      // Font preloads are emitted as hashed assets; serve them byte-exact under the canonical
      // /fonts/<file> name instead of renaming them to chunk-* (no route serves those) or
      // decoding binary as text (lossy: invalid sequences become U+FFFD).
      const file = fontBase(name);
      if (!file) throw new Error(`page build: unexpected font asset ${name}; update fontFiles in buildPage`);
      fonts.set(file, new Uint8Array(await out.arrayBuffer()));
      continue;
    }
    let text = await out.text();
    if (name.endsWith(".css")) {
      // Bun inlines small font url()s as base64; serve the woff2 files instead so the CSS stays cacheable text and fonts cache separately.
      // @fontsource also ships a woff fallback per face (142 KB inlined base64 no woff2-capable
      // browser ever reads): drop it, leaving one woff2-only @font-face per family/weight.
      text = text.replace(/url\(data:font\/woff2;base64,([A-Za-z0-9+/=]+)\)/g, (_m, b64: string) => {
        const padding = b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0;
        const size = Math.ceil((b64.length * 3) / 4) - padding;
        const file = fontFiles[size];
        if (!file) throw new Error(`page build: inlined woff2 of ${size} bytes has no web/fonts file; update fontFiles in buildPage`);
        return `url(/fonts/${file})`;
      });
      text = text.replace(/,url\(data:font\/woff;base64,[A-Za-z0-9+/=]+\)format\(woff\)/g, "");
      const seenFaces = new Set<string>();
      text = text.replace(/@font-face\{[^}]+\}/g, (face) => {
        const key = face.replace(/src:[^;]+;/, "");
        if (seenFaces.has(key)) return "";
        seenFaces.add(key);
        return face;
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
  const fontFilesByBase = new Map(Object.values(fontFiles).map((f) => [f, f] as const));
  const names = new Map<string, string>([["index.html", "index.html"]]);
  for (const name of raw.keys()) {
    if (name === "index.html") continue;
    names.set(name, `chunk-${hash8(canonical(raw.get(name)!))}.${name.split(".").pop()}`);
  }
  if (new Set(names.values()).size !== names.size) throw new Error("page build produced colliding chunk names");
  // Font outputs rename to `chunk-<hash>.woff2` like every chunk, but the handler serves
  // fonts only by canonical pinned name (fontFile) and the CSS requests `/fonts/<file>`.
  // Map each renamed font chunk to its canonical file (base = name minus Bun's hash
  // segment, the part fontBaseOf's capture keeps) so the HTML rewrite points preloads
  // at the CSS URLs:
  // one fetch reused, instead of a 404 per preload plus the CSS waterfall it existed to
  // short-circuit. A pinned font with no output fails the build, like a size miss above.
  const fontCanonical = new Map<string, string>();
  for (const [name, renamed] of names) {
    const base = name.replace(/-[A-Za-z0-9_]+\.woff2$/, ".woff2");
    const file = fontFilesByBase.get(base) ?? fontFilesByBase.get(name);
    if (file) fontCanonical.set(renamed, file);
  }
  // Font outputs never enter `raw`/`names` (served byte-exact from `fonts` above),
  // so seed their original hashed names here: the html rewrite below then matches
  // the Bun-emitted preload hrefs, and the pinned-font check below sees every font.
  const canonicalFonts = new Set(fontCanonical.values());
  for (const out of result.outputs) {
    const name = basename(out.path);
    if (!name.endsWith(".woff2")) continue;
    const file = fontBase(name);
    if (file && !canonicalFonts.has(file)) {
      fontCanonical.set(name, file);
      canonicalFonts.add(file);
    }
  }
  for (const file of fontFilesByBase.values()) {
    if (!canonicalFonts.has(file)) throw new Error(`page build: no chunk output for pinned font ${file}; update fontFiles in buildPage`);
  }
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
    // Fonts are served from the pinned files by fontFile, never as chunk bytes (their
    // raw text() is a lossy UTF-8 decode of binary, not the font bytes).
    if (fontCanonical.has(names.get(name)!)) continue;
    assets.set(names.get(name)!, new TextEncoder().encode(rewrite(raw.get(name)!)));
  }
  // Point each hashed font preload at its canonical /fonts/<file> URL: replace the
  // renamed chunk-<hash>.woff2 with fonts/<file>, so pageHtml makes it absolute.
  let html = rewrite(raw.get("index.html")!);
  for (const [renamed, file] of fontCanonical) html = html.split(renamed).join(`fonts/${file}`);
  // Fonts are also emitted as byte-exact assets (not in `raw`/`names`); a size miss
  // after a fontsource bump must fail the build, like the CSS inline check above.
  if (fonts.size && fonts.size !== Object.keys(fontFiles).length) throw new Error(`page build: emitted ${fonts.size} font assets, expected ${Object.keys(fontFiles).length}`);
  return { html, assets, fonts };
}

export type ManagerServer = Server<WSData> & { stopAll(): void };

export function startServer(cfg: Config, schema: Schema, token: string, regIn?: Registry): ManagerServer {
  // Cache lifetimes, token-rate spans, probe/HTTP durations and uptime all measure elapsed
  // time, so they share this one clock: the default is monotonic (a wall-clock step would
  // stretch a 45 s journal TTL by the step, or void it), and a test drives it instead.
  const now = serverClock(cfg);
  const ts = wallClock(cfg);
  // This server's security headers: the CSP `connect-src` must name the port this process
  // actually binds. `cfg.port` is the configured port (0 = ephemeral, resolved at bind below,
  // where `secHeaders` is re-scoped to the bound port), so no module-scope header set ever
  // names another server's port.
  let secHeaders = securityHeaders(cfg.port);
  const json = (body: unknown, status = 200): Response => Response.json(body, { status, headers: { "cache-control": "no-store", ...secHeaders } });
  const fromSortie = (r: SortieResult): Response => {
    if (r.ok) return json(r.data);
    // usage errors are the caller's fault; everything else is sortie or the machine failing.
    // Messages carry sortie/remote stderr verbatim: redact credential-shaped values like every
    // other displayed remote tail (probes, components), keeping the error shape unchanged.
    return json({ error: { kind: r.kind, message: redact(r.message) } }, r.kind === "usage" ? 400 : 502);
  };
  const bad = (message: string, status = 400): Response => json({ error: { kind: "usage", message } }, status);
  // Refused-login timestamps (this server's clock) for the throttle below; pruned on each login
  // attempt, so the list never outgrows the window.
  const loginFailures: number[] = [];
  // The token's digest is fixed for the server's life: precompute it once instead of
  // re-hashing the token on every authed request (denied/hasSession/login all compare
  // against it). The candidate still hashes per request, so the compare stays constant-time.
  const tokenDigest = digestOf(token);
  const reg = regIn ?? new Registry(now);
  // A caller-supplied registry with no clock of its own reads this server's clock too:
  // uptime must not run on a second real clock a test's injected `cfg.now` cannot advance.
  reg.bindClock(now);
  const assetCache: AssetCache = new Map();
  const collectors = new Map<string, Collector>();
  const launches = new DedupLedger<string>(LAUNCH_DEDUP_TTL_MS, LAUNCH_DEDUP_MAX, now);
  const componentUpdates = new DedupLedger<string>(COMPONENTS_DEDUP_TTL_MS, COMPONENTS_DEDUP_MAX, now);
  // Keyed retries replay (release); unkeyed duplicates coalesce while in flight (release, pull, prune, kill).
  const fleetActions = new DedupLedger<SortieResult>(FLEET_ACTION_DEDUP_TTL_MS, FLEET_ACTION_DEDUP_MAX, now);
  const killActions = new DedupLedger<{ ok: true } | { ok: false; message: string }>(FLEET_ACTION_DEDUP_TTL_MS, FLEET_ACTION_DEDUP_MAX, now);
  // Terminal launches claim here instead of `launches`: a terminal result is a live stream,
  // not a replayable JSON body, so the two transports keep separate key spaces.
  const wsLaunches = new DedupLedger<string>(LAUNCH_DEDUP_TTL_MS, LAUNCH_DEDUP_MAX, now);
  const journals = new Map<string, { at: number; answer: Promise<RunStats | { error: string }> }>();
  /** Live streaming spawns (see STREAMING_MAX): claimed before each spawn, released when it exits or its socket closes. */
  let streamingLive = 0;
  /** Live terminal/desktop procs, so `stopAll` kills them as it stops collectors (see stopAll). */
  const streamProcs = new Set<{ proc?: Subprocess; stopStdout?: () => void }>();
  // `streamSlot`/`streamDone` own only the server's cap counter. The registry live
  // gauge is claimed by the concrete spawn paths (`streamStart` on spawn, `streamEnd`
  // on exit) so one claim cannot double-count gauge and total.
  const streamSlot = (): boolean => {
    if (streamingLive >= STREAMING_MAX) return false;
    streamingLive++;
    return true;
  };
  const streamDone = (): void => {
    streamingLive = Math.max(0, streamingLive - 1);
  };

  let sshFree = SSH_PARALLEL;
  const sshWaiting: (() => void)[] = [];
  /** One `sortie ssh ID SCRIPT` run to completion, at most SSH_PARALLEL at a time. Never rejects: a failed spawn or a timeout is a result, so one machine cannot poison a cached fleet answer or strand a semaphore slot. Failures log once here, at warn. */
  async function sshProbe(id: string, script: string, kind = "probe", rid?: string): Promise<{ out: string; err: string; code: number; spawn?: boolean }> {
    // Explicit rid wins, else the bound request id (log.ts): the failure line then pivots on the
    // response's `x-request-id` like the access line. Null outside a request (a WebSocket-driven
    // probe, a test), where the machine id is the pivot instead.
    const effRid = rid ?? currentRequestId();
    const ridField = effRid !== null ? { rid: effRid } : {};
    if (sshFree > 0 && sshWaiting.length === 0) sshFree--;
    else if (sshWaiting.length >= SSH_MAX_WAITING) {
      // Refused, not queued: the caller still gets a prompt answer (callers render a failed probe),
      // and no handler is held for a wedged fleet's backlog. Spawn-shaped so TTL caches evict it
      // and the next ask retries promptly instead of caching the refusal.
      reg.sshRefused(kind);
      logLine("warn", "ssh probe refused: queue full", { ...ridField, id, waiting: sshWaiting.length }, undefined, ts);
      return { out: "", err: `cannot run ${cfg.sortie}: ssh probe queue full (${sshWaiting.length} waiting)`, code: -1, spawn: true };
    } else {
      // FIFO: a caller arriving while waiters exist queues behind them instead of stealing a freed slot.
      reg.sshQueued();
      await new Promise<void>((go) => sshWaiting.push(go));
      reg.sshDequeued();
    }
    const started = now();
    reg.sshStart(kind);
    try {
      let proc: Subprocess<"ignore", "pipe", "pipe">;
      try {
        proc = Bun.spawn([cfg.sortie, "ssh", id, script], { stdin: "ignore", stdout: "pipe", stderr: "pipe", ...GROUP_SPAWN });
      } catch (e) {
        // A missing sortie binary is an answer, not a crash: callers already render a failed probe.
        // Log it like every other probe failure: a fleet-wide spawn outage otherwise shows only as
        // cached per-machine errors, and a TTL-evicted answer retries on every poll with no trace.
        reg.sshEnd("spawn", (now() - started) / 1000, kind);
        logLine("warn", "ssh probe failed", { ...ridField, id, kind, exitCode: -1, outcome: "spawn", ...errFields(e) }, undefined, ts);
        return spawnFail(cfg, e);
      }
      const { out, err, code, timedOut } = await collectOutput(proc, { timeoutMs: SSH_PROBE_TIMEOUT_MS, maxBytes: SSH_STDOUT_KEEP_BYTES });
      const outcome = timedOut ? "timeout" : code === 0 ? "ok" : `exit_${code}`;
      const secs = (now() - started) / 1000;
      reg.sshEnd(outcome, secs, kind);
      if (timedOut || code !== 0) logLine("warn", "ssh probe failed", { ...ridField, id, kind, exitCode: code, outcome, durationMs: Math.round(secs * 1000), stderr: tailChars(lastLines(err, 1), 500) || null }, undefined, ts);
      return timedOut ? { out, err: err || `ssh probe for ${id} timed out after ${SSH_PROBE_TIMEOUT_MS} ms`, code: -1 } : { out, err, code };
    } catch (e) {
      const secs = (now() - started) / 1000;
      reg.sshEnd("error", secs, kind);
      logLine("warn", "ssh probe failed", { ...ridField, id, kind, exitCode: -1, outcome: "error", durationMs: Math.round(secs * 1000), ...errFields(e) }, undefined, ts);
      return { out: "", err: `ssh probe for ${id} failed: ${errMessage(e)}`, code: -1 };
    } finally {
      const next = sshWaiting.shift(); // hand the slot straight to the next waiter; it stays dequeued, so the queue never grows stale
      if (next) next();
      else sshFree++;
    }
  }

  /** Drops expired settled entries, so machines that left the fleet do not accumulate for the server's lifetime. In-flight entries stay: they join concurrent asks. */
  function pruneExpired<K>(cache: Map<K, { at: number; settled?: boolean }>, ttlMs: number): void {
    const t = now();
    for (const [k, v] of cache) {
      if (!v.settled) continue;
      if (t - v.at >= ttlMs) cache.delete(k);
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
    if (hit && (now() - hit.at < ttlMs || !hit.settled)) return hit.answer;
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
    void deferred.catch(() => {});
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
    // prefix joiner captured settles with the chain, exactly once.
    void chained.catch(() => {});
    void chained.then(settleEntry, failEntry);
    // Joiners after this point get the chain itself (settled/at/evict state lives there);
    // a prefix joiner already holds the deferred, which now mirrors it.
    entry.answer = chained;
    return entry.answer;
  }

  /** One machine's gauntlet journal stats; concurrent and recent asks share one SSH call. */
  function journal(id: string, rid?: string): Promise<RunStats | { error: string; spawn?: boolean }> {
    return ttlCached(journals, id, JOURNAL_TTL_MS, async () => {
      const { out, err, code, spawn } = await sshProbe(id, journalScript(id), "journal", rid);
      const stats = parseJournal(out);
      if (stats) return stats;
      const error = redact(lastLines(err, 1)) || `journal probe exited ${code}`;
      return spawn ? { error, spawn: true } : { error };
    }, (r) => "error" in r);
  }
  type Scrape = { ok: true; text: string } | { ok: false; error: string; spawn?: boolean };
  const scrapes = new Map<string, { at: number; answer: Promise<Scrape> }>();
  /** Output tokens per machine at each scrape, oldest first. */
  const readings = new Map<string, Reading[]>();

  /** One machine's gauntlet Prometheus page over `sortie ssh`; concurrent and recent asks share one call. */
  function scrape(id: string, rid?: string): Promise<Scrape> {
    return ttlCached(scrapes, id, SCRAPE_TTL_MS, async (current) => {
      const at = now();
      // Sweep expired readings only when the map outgrows the fleet bound: a full scan on every
      // cache miss made each scrape O(fleet). Per-machine lists stay bounded by addReading's
      // keepMs filter, and release deletes a gone machine's entry, so the cap is a backstop.
      if (readings.size > MAX_FLEET_IDS) for (const [rid, r] of readings) if (!r.length || at - r.at(-1)!.at >= RATE_KEEP_MS) readings.delete(rid);
      const { out, err, code, spawn } = await sshProbe(id, scrapeScript(id), "scrape", rid);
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
        const error = redact(lastLines(err, 1)) || `metrics scrape exited ${code}`;
        return spawn ? { ok: false, error, spawn: true } : { ok: false, error };
      }
      return { ok: true, text: out };
    }, (r) => !r.ok);
  }

  const liveRate = (id: string) => ratePerS(readings.get(id) ?? [], RATE_SPAN_MS);

  const lsCache = new Map<string, { at: number; answer: Promise<SortieResult> }>();
  function lsCached(rid?: string): Promise<SortieResult> {
    return ttlCached(lsCache, "ls", LS_TTL_MS, () => sortieJSON(cfg, ["ls"], undefined, { logFailure: true, metrics: reg, ...(rid ? { rid } : {}) }), (r) => !r.ok && r.kind === "spawn");
  }
  /** A fleet change must show on the next poll, not a TTL later: drop the cached `ls` after any mutating fleet call. */
  const lsBust = (): void => {
    lsCache.delete("ls");
  };

  /** Every running gauntlet machine's page, labelled with machine and repo, plus whether each answered. Fleet data only: unauthenticated scrapes get `selfMetrics` instead. */
  async function fleetMetrics(rid?: string): Promise<string> {
    const ls = await lsCached(rid);
    if (!ls.ok) throw new Error(`sortie ls: ${ls.message}`);
    type LsItem = { id: string; profile: string; machine: string; repo: string | null };
    const items = ((ls.data as { items?: LsItem[] }).items ?? []).filter((i) => i.profile === "gauntlet" && i.machine === "running");
    const pages = await Promise.all(items.map((i) => scrape(i.id, rid)));
    const page: Page = new Map([["sortie_manager_scrape_up", { help: "Whether the machine's gauntlet metrics answered the last scrape.", type: "gauge", samples: [] }]]);
    items.forEach((i, n) => {
      const labels = { machine: i.id, repo: i.repo ?? "" };
      const p = pages[n];
      addPage(page, `# TYPE sortie_manager_scrape_up gauge\nsortie_manager_scrape_up ${p?.ok ? 1 : 0}\n`, labels);
      if (p?.ok) addPage(page, p.text, labels);
    });
    const self: string[] = [];
    reg.renderInto(self);
    return render(page) + self.join("\n") + (self.length ? "\n" : "");
  }

  /** This process's own series only (RED and SSH outcomes, log.ts). No fleet data and no SSH fan-out, so the cookie-free Prometheus scrape can read it. */
  function selfMetrics(): string {
    const self: string[] = [];
    reg.renderInto(self);
    return self.join("\n") + (self.length ? "\n" : "");
  }

  /** True only for a valid session cookie (Host is checked separately by the caller). */
  function hasSession(req: Request): boolean {
    const c = cookieOf(req, COOKIE);
    return !!c && timingSafeEqual(digestOf(c), tokenDigest);
  }

  async function assetResponse(cache: AssetCache, req: Request, bytes: Uint8Array, contentType: string, cacheControl: string, level: number, key: string): Promise<Response> {
    const res = await assetResponseBase(cache, req, bytes, contentType, cacheControl, level, key);
    for (const [k, v] of Object.entries(secHeaders)) res.headers.set(k, v);
    return res;
  }

  /** B612 latin woff2 from the pinned @fontsource packages; the file name is the version of the bytes, so it caches forever. */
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
    const m = /^(.+)-[A-Za-z0-9_-]+\.woff2$/.exec(base);
    return m && fontByName.has(`${m[1]}.woff2`) ? `${m[1]}.woff2` : null;
  };
  // Cache by resolved file name, never by request pathname: hashed-variant URLs are
  // attacker-chosen (any [A-Za-z0-9_-]+ suffix before .woff2 matches fontBaseOf), so a pathname key
  // would hold one copy of the same bytes per distinct URL without bound (unbounded copies of three files).
  // The canonical file is also the asset-cache key, so ETag/304 identity is unchanged.
  const fontBytes = new Map<string, Uint8Array>();
  function fontFile(pathname: string): Uint8Array | null {
    const base = pathname.split("/").pop() ?? "";
    const file = fontBaseOf(base) ?? (FONTS[pathname] ? FONTS[pathname]!.split("/").pop()! : null);
    if (!file) return null;
    // Key by resolved file, not request pathname: hashed aliases are unbounded, the files are three.
    const cached = fontBytes.get(file);
    if (cached) return cached;
    const dir = file.includes("mono") ? "b612-mono" : "b612";
    try {
      const bytes = readFileSync(join(import.meta.dir, "..", "node_modules", "@fontsource", dir, "files", file));
      fontBytes.set(file, bytes);
      return bytes;
    } catch (e) {
      // A pinned-package font missing at runtime is a broken install, not a missing URL:
      // log it (once per file, since successes cache and failures do not) so the 404 is diagnosable.
      reg.pageFailure("font_file");
      logLine("error", "font file unavailable", { file, ...errFields(e) }, undefined, ts);
      return null;
    }
  }

  // Static files read once: xterm.css ships with the checkout, noVNC's version is pinned by bun.lock.
  let xtermCss: Buffer | null = null;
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
      pageHtmlCache = built.html
        .replaceAll('href="./chunk-', 'href="/chunk-')
        .replaceAll('src="./chunk-', 'src="/chunk-')
        .replaceAll('href="./fonts/', 'href="/fonts/')
        .replaceAll('href="./b612-', 'href="/b612-');
      // Modulepreload the entry beside its script tag: the browser queues it at script
      // priority for the same fetch. Without it, discovery waits for the HTML parse to
      // reach the script tag (after CSS + font preloads). The hashed name comes from the
      // rewritten document itself, so it cannot drift from the served chunk.
      const entryChunk = /src="\/(chunk-[A-Za-z0-9_-]+\.js)"/.exec(pageHtmlCache)?.[1];
      if (entryChunk) {
        const tag = `<link rel="modulepreload" href="/${entryChunk}">`;
        pageHtmlCache = pageHtmlCache.replace(/<script type="module"[^>]*>/, `${tag}$&`);
      }
      pageHtmlBytes = new TextEncoder().encode(pageHtmlCache);
      return pageHtmlCache;
    })();
    pageHtmlPromise = build;
    void build.catch(() => {
      if (pageHtmlPromise === build) pageHtmlPromise = null;
    });
    return build;
  }

  const allowedHosts = new Set([`${BIND_HOST}:${cfg.port}`, `localhost:${cfg.port}`]);
  const allowedOrigins = new Set([...allowedHosts].map((h) => `http://${h}`));

  /** Loopback Host (DNS rebinding), same-origin for anything that acts, and the session cookie. */
  function denied(req: Request, acts: boolean): Response | null {
    if (!allowedHosts.has(req.headers.get("host") ?? "")) return bad("unexpected Host header", 421);
    if (acts && !allowedOrigins.has(req.headers.get("origin") ?? "")) return bad("cross-origin request refused", 403);
    const c = cookieOf(req, COOKIE);
    if (!c || !timingSafeEqual(digestOf(c), tokenDigest)) return json({ error: { kind: "auth", message: "open the link sortie-manager printed at startup" } }, 401);
    return null;
  }

  async function api(req: Request, url: URL, rid: string): Promise<Response> {
    const p = url.pathname.split("/").filter(Boolean).slice(1); // after "api"
    const m = req.method;
    const id = p[1] ?? "";
    if (p[0] === "sessions" && p.length >= 2 && !SESSION_ID.test(id)) return bad("invalid session id");
    if (m === "GET" && p.join("/") === "meta") {
      return json({ ...schema, intervalS: cfg.intervalS, profilesDir: cfg.profilesDir });
    }
    // Field load sample (web/app.ts reportLoadTiming): log-only, no retention, no fan-out.
    // A malformed sample is a 400 the page ignores; nothing here reaches a client identifier.
    if (m === "POST" && p.join("/") === "perf") {
      const b = (await body(req)) as { ttfb?: unknown; domContentLoaded?: unknown; load?: unknown; transfer?: unknown; encoded?: unknown; decoded?: unknown; type?: unknown; saveData?: unknown };
      const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 3_600_000 ? Math.round(v) : null);
      const ttfb = num(b.ttfb);
      const domContentLoaded = num(b.domContentLoaded);
      const loadMs = num(b.load);
      const transfer = num(b.transfer);
      const encoded = num(b.encoded);
      const decoded = num(b.decoded);
      const type = b.type === "cache" || b.type === "http" || b.type === "h2" || b.type === "h3" ? b.type : "http";
      const saveData = b.saveData === true;
      // Order matters: an inverted sample (ttfb past load) is a clock that never reached
      // the work, not a fast load. Refuse it so it cannot be averaged into a verdict.
      if (ttfb === null || domContentLoaded === null || loadMs === null || domContentLoaded < ttfb || loadMs < domContentLoaded) return bad("perf sample needs non-decreasing ttfb, domContentLoaded and load timings");
      logLine("info", "perf sample", { ttfb, domContentLoaded, load: loadMs, transfer, encoded, decoded, type, saveData }, undefined, ts);
      return json({ ok: true });
    }
    if (m === "GET" && p.length === 1 && p[0] === "sessions") return fromSortie(await lsCached(rid));
    if (m === "GET" && p.length === 2 && p[0] === "sessions") return fromSortie(await sortieJSON(cfg, ["status", id], undefined, { logFailure: true, metrics: reg, rid }));
    if (m === "GET" && p.length === 3 && p[0] === "sessions" && p[2] === "probe") {
      const profile = url.searchParams.get("profile") ?? "";
      const script = probeScript(profile, id);
      if (script === null) return json({ cards: [] });
      const { out, err, code } = await sshProbe(id, script, "probe", rid);
      if (code !== 0 && !out.includes("@@end")) return json({ error: { kind: "remote", message: redact(tailChars(err.trim(), 500)) || `probe exited ${code}` } }, 502);
      return json({ cards: parseProbe(profile, out) });
    }
    if (m === "POST" && p.length === 3 && p[0] === "sessions" && p[2] === "pull") {
      // Overlapping pulls of one machine (double-click, lost response retried) run once:
      // the second `sortie pull` would re-fetch into the same checkout while the first runs.
      const pullRes = await fleetActions.coalesce(`pull:${id}`, `pull:${id}`, async () => sortieJSON(cfg, ["pull", id], undefined, { logFailure: true, metrics: reg, rid }));
      if (pullRes.kind === "mismatch") return bad("pull already in progress for this machine", 409);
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
        collectors.get(id)?.stop();
        collectors.delete(id);
        // Drop cached probe answers too: a scrape finishing after release must not resurrect readings for a gone machine.
        journals.delete(id);
        scrapes.delete(id);
        readings.delete(id);
        const r = await sortieJSON(cfg, ["rm", ...(b.force === true ? ["--force"] : []), id], undefined, { logFailure: true, metrics: reg, rid });
        lsBust();
        return r;
      };
      const key = idempotencyKey(req.headers);
      const hash = createHash("sha256").update(JSON.stringify({ op: "release", id, force: b.force === true })).digest("hex");
      const done = key ? await fleetActions.once(key, hash, runRelease) : await fleetActions.coalesce(`release:${id}:${hash}`, hash, runRelease);
      if (done.kind === "mismatch") return bad("idempotency-key was already used with a different release", 409);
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
        const { out, err, code } = await sshProbe(id, componentsScript(id, mode === "check"), "components", rid);
        // Bytes, not code units, and never a split character at the cut.
        const output = truncateUtf8(redact(lastLines(`${out}${err}`, COMPONENTS_LINES)), COMPONENTS_BYTES);
        return JSON.stringify({ ok: code === 0, output });
      };
      // An update installs binaries: two overlapping updates of one machine (double-click,
      // lost response retried, bulk + single) must not run twice and race the rename.
      // Coalesced, not ledgered: a later deliberate call runs again. Checks coalesce too,
      // so a burst of identical asks costs one remote run.
      const done = await componentUpdates.coalesce(`components:${id}:${mode}`, `components:${id}:${mode}`, run);
      if (done.kind === "mismatch") return bad("conflicting component request already in flight", 409);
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
      // the check and the signal: /proc/<pid>/stat field 22 is that same starttime.
      const done = await killActions.coalesce(killKey, killKey, async () => {
        const script = started === undefined ? `kill ${pid}` : `s=$(awk '{print $22}' /proc/${pid}/stat 2>/dev/null); [ "$s" = "${started}" ] || { echo "kill: (${pid}) - No such process" >&2; exit 1; }; kill ${pid}`;
        const { err, code } = await sshProbe(id, script, "kill", rid);
        return code === 0 ? { ok: true as const } : { ok: false as const, message: redact(lastLines(err, 1)) || `kill exited ${code}` };
      });
      if (done.kind === "mismatch") return bad("kill already in progress for this process", 409);
      return done.value.ok ? json({ ok: true }) : bad(done.value.message, 502);
    }
    if (m === "POST" && p.join("/") === "prune") {
      // Overlapping prunes run once; a later deliberate prune runs again.
      const done = await fleetActions.coalesce("prune", "prune", async () => sortieJSON(cfg, ["prune"], undefined, { logFailure: true, metrics: reg, rid }));
      if (done.kind === "mismatch") return bad("prune already in progress", 409);
      lsBust();
      return fromSortie(done.value);
    }
    if (m === "GET" && p.join("/") === "gauntlet") {
      const ids = (url.searchParams.get("ids") ?? "").split(",").filter(Boolean);
      if (ids.length > MAX_FLEET_IDS || !ids.every((x) => SESSION_ID.test(x))) return bad(`ids must be up to ${MAX_FLEET_IDS} session ids`);
      const [runs, scrapesForIds] = await Promise.all([Promise.all(ids.map((x) => journal(x, rid))), Promise.all(ids.map((x) => scrape(x, rid)))]);
      // A missing sortie binary is not a per-machine answer: when every journal probe failed to spawn, say so as 502.
      // The spawn error already names the binary (`cannot run <sortie>: …`); fall back to the bare form if it ever does not.
      const spawnRun = runs.find((r): r is { error: string; spawn: true } => "error" in r && r.spawn === true);
      if (ids.length > 0 && runs.every((r) => "error" in r && r.spawn) && scrapesForIds.every((s) => !s.ok && s.spawn)) {
        const spawnError = spawnRun && "error" in spawnRun && spawnRun.error.startsWith("cannot run ") ? spawnRun.error : `cannot run ${cfg.sortie}`;
        return json({ error: { kind: "spawn", message: spawnError } }, 502);
      }
      const machines: Record<string, (RunStats & { live: number | null }) | { error: string }> = {};
      const rates = ids.map((x) => liveRate(x));
      ids.forEach((x, i) => {
        const r = runs[i] ?? { error: "no answer" };
        if ("error" in r) {
          logLine("warn", "gauntlet journal probe failed", { rid, id: x, error: tailChars(r.error, 1000) || null }, undefined, ts);
          machines[x] = { error: r.error };
        } else {
          machines[x] = { ...r, live: rates[i] ?? null };
        }
      });
      // A fleet live rate only when every machine has one: a partial sum reads as a slow fleet.
      const liveSum = ids.length && rates.every((r) => r !== null && Number.isFinite(r)) ? rates.reduce<number>((a, r) => a + (r ?? 0), 0) : null;
      // A sum of finite rates can still overflow to Infinity, which JSON renders as null (no rate); clamp like gauntlet.ts.
      const live = liveSum !== null && Number.isFinite(liveSum) ? liveSum : liveSum !== null ? Number.MAX_SAFE_INTEGER : null;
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
      const r = await sortieJSON(cfg, args, dir, { logFailure: true, metrics: reg, rid });
      // doctor exits 1 for a failed check and still prints its report; only a report-less failure is an error.
      if (r.ok) return json(r.data);
      if (r.exitCode === 1 && r.kind === "error" && r.stdout) {
        try {
          return json(JSON.parse(r.stdout) as unknown);
        } catch (e) {
          // No report on stdout: fall through to the error envelope, naming why
          // the printed report was unusable instead of discarding it silently.
          logLine("warn", "doctor report unparseable", { rid, exitCode: r.exitCode, stdoutTail: tailChars(r.stdout, 500) || null, ...errFields(e) }, undefined, ts);
        }
      }
      return fromSortie(r);
    }
    if (m === "POST" && p.join("/") === "launch") {
      // N copies of one spec without terminals; a single launch keeps its terminal on /ws/launch.
      const b = ((await body(req)) ?? {}) as { spec?: unknown; count?: unknown };
      const count = copyCount(b.count);
      const { argv, cwd } = launchArgv(b.spec, schema);
      // A launch provisions a billable machine per copy and cannot be undone by a retry:
      // the same Idempotency-Key + payload replays the first result (joining it while
      // in flight) instead of launching a second fleet.
      const key = idempotencyKey(req.headers);
      if (!key) {
        const r = json({ results: await launchCopies(cfg, argv, cwd, count, { rid, metrics: reg }) });
        lsBust();
        return r;
      }
      const hash = createHash("sha256").update(JSON.stringify({ argv, cwd, count })).digest("hex");
      const done = await launches.once(key, hash, async () => JSON.stringify({ results: await launchCopies(cfg, argv, cwd, count, { rid, metrics: reg }) }));
      if (done.kind === "mismatch") return bad("idempotency-key was already used with a different launch", 409);
      lsBust();
      return new Response(done.value, { headers: { "content-type": "application/json", "cache-control": "no-store", ...secHeaders } });
    }
    if (p[0] === "profiles") {
      if (m === "GET" && p.length === 1) return json({ builtin: schema.profiles, custom: await listProfiles(cfg.profilesDir, ts) });
      const name = p[1] ?? "";
      if (m === "PUT" && p.length === 2) return json(await saveProfile(cfg.profilesDir, name, ((await body(req)) as { script?: unknown }).script, cfg.tmpName));
      if (m === "DELETE" && p.length === 2) {
        await deleteProfile(cfg.profilesDir, name);
        return json({ deleted: name });
      }
    }
    return bad("no such endpoint", 404);
  }

  // The page is built once, in memory, with code splitting: the entry chunk paints, terminals and GPU load on demand.
  // Building is async, so it runs lazily on the first page request and is shared by every later one.
  let bundlePromise: Promise<{ html: string; assets: Map<string, Uint8Array>; fonts: Map<string, Uint8Array> }> | null = null;
  const bundle = (): Promise<{ html: string; assets: Map<string, Uint8Array>; fonts: Map<string, Uint8Array> }> => {
    // A failed build must not be cached forever: drop the rejected promise so the next
    // request retries (a transient Bun.build failure would otherwise brick the page
    // until restart, with the error logged only on the first request). The drop is
    // identity-checked: a first build that fails late, after bundlePromise was already
    // replaced by a retry's build, must not clear the retry's promise.
    if (!bundlePromise) {
      let buildingPromise!: Promise<{ html: string; assets: Map<string, Uint8Array>; fonts: Map<string, Uint8Array> }>;
      buildingPromise = buildPage().catch((e: unknown) => {
        if (bundlePromise === buildingPromise) bundlePromise = null;
        throw e;
      });
      bundlePromise = buildingPromise;
    }
    return bundlePromise;
  };
  const server = Bun.serve<WSData>({
    hostname: BIND_HOST,
    port: cfg.port,
    async fetch(req, srv) {
      // One handler for the access log and RED metrics: every /api and /metrics reply carries
      // x-request-id, and its access/error lines carry the same id (log.ts). WebSockets and the
      // page bundle are not requests in that sense and stay unlogged.
      const started = now();
      const rid = requestId(req.headers, cfg.requestId);
      // Bind rid + this server's registry for the whole handling (log.ts `enterRequest`): the
      // dependency log lines (`sshProbe`, `sortieJSON`, launch copies) and its counters then
      // pivot on this request and land on this registry without threading either through.
      enterRequest(rid, reg);
      let url: URL;
      try {
        url = new URL(req.url);
      } catch {
        // Bun hands a malformed-Host request target through as a bare path, which `new URL`
        // rejects: an escaping exception here would reach Bun's stack-trace page (no security
        // headers, internal paths). Answer it like any other bad Host instead.
        return bad("unexpected Host header", 421);
      }
      const route = routeOf(url.pathname);
      const tracked = url.pathname.startsWith("/api/") || url.pathname === "/metrics";
      const finish = (res: Response): Response => {
        if (!tracked) return res;
        const seconds = (now() - started) / 1000;
        reg.observeHttp(route, res.status, seconds);
        logLine(res.status >= 500 ? "error" : "info", "request", { rid, method: req.method, route, status: res.status, durationMs: Math.round(seconds * 1000) }, undefined, ts);
        return withRequestId(res, rid);
      };
      const fail500 = (what: string, e: unknown, label = "other"): Response => {
        reg.pageFailure(label);
        logLine("error", what, { rid, method: req.method, route, ...errFields(e) }, undefined, ts);
        return finish(new Response("sortie-manager: unavailable; see its log\n", { status: 503, headers: secHeaders }));
      };
      const failApi500 = (what: string, e: unknown): Response => {
        reg.pageFailure("api_request");
        logLine("error", what, { rid, method: req.method, route, ...errFields(e) }, undefined, ts);
        return finish(json({ error: { kind: "internal", message: "internal error; see the sortie-manager log" } }, 500));
      };
      // Boundary guard (error-review): every fetch path below must answer via a handler,
      // never escape to Bun's stack-trace page (no security headers, internal paths, no log).
      const guarded = async (what: string, run: () => Promise<Response | undefined>): Promise<Response | undefined> => {
        try {
          return await run();
        } catch (e) {
          return fail500(what, e, "other");
        }
      };
      if (url.pathname === "/login") {
        if (!allowedHosts.has(req.headers.get("host") ?? "")) return bad("unexpected Host header", 421);
        // The printed link carries the token in the fragment, which browsers never send to the
        // server (no query log, no Referer, no proxy line). This small page reads it and posts
        // it back; the POST reply sets the cookie and redirects to /. A query `?t=` is refused
        // outright: accepting the bearer token in the query puts it in server/proxy logs,
        // browser history and Referer headers, for no gain — the fragment POST is the login.
        if (req.method === "POST") {
          if (!allowedOrigins.has(req.headers.get("origin") ?? "")) return bad("cross-origin request refused", 403);
          // Same malformed-body answer as /api: a bad login body is a refused sign-in (401), not an uncaught 500.
          let presented: unknown;
          try {
            presented = ((await body(req)) as { t?: unknown }).t;
          } catch (e) {
            if (e instanceof LaunchError) {
              logLine("warn", "login refused", { rid }, undefined, ts);
              return bad("wrong or missing token", 401);
            }
            // A non-body read failure (aborted/reset request) must not escape the fetch
            // handler unlogged to Bun's stack page: name it and answer 503, like fail500.
            return fail500("login body read failed", e, "other");
          }
          // Throttle: prune failures outside the window, then refuse while the window is full.
          // The full-window refusal is the same 401 as a wrong token, so a guesser learns nothing
          // (not even that the throttle tripped); a success clears the window.
          const cutoff = now() - LOGIN_WINDOW_MS;
          while (loginFailures.length && loginFailures[0]! < cutoff) loginFailures.shift();
          if (loginFailures.length >= LOGIN_MAX_FAILURES) {
            logLine("warn", "login refused", { rid }, undefined, ts);
            return bad("wrong or missing token", 401);
          }
          if (typeof presented !== "string" || !timingSafeEqual(digestOf(presented), tokenDigest)) {
            // A refused sign-in is the one auth event an operator needs in the log: a token-guessing
            // burst is otherwise invisible. The presented value is never logged — only that it failed.
            loginFailures.push(now());
            logLine("warn", "login refused", { rid }, undefined, ts);
            return bad("wrong or missing token", 401);
          }
          loginFailures.length = 0;
          return new Response(null, {
            status: 303,
            headers: { location: "/", "set-cookie": `${COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/`, ...secHeaders },
          });
        }
        if (req.method !== "GET") return bad("no such endpoint", 404);
        if (url.searchParams.has("t")) return bad("wrong or missing token", 401);
        return new Response(LOGIN_PAGE, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", ...loginHeaders(serverPort) } });
      }
      if (url.pathname === "/" && req.method === "GET") {
        const no = denied(req, false);
        if (no) return no;
        try {
          await pageHtml();
        } catch (e) {
          return fail500("page build failed", e, "page_build");
        }
        return await guarded("page asset failed", () => assetResponse(assetCache, req, pageHtmlBytes!, "text/html; charset=utf-8", "no-cache", 6, "document"));
      }
      if (req.method === "GET" && url.pathname === "/xterm.css") {
        const no = denied(req, false);
        if (no) return no;
        try {
          xtermCss ??= readFileSync(join(import.meta.dir, "..", "web", "xterm.css"));
          // Unhashed URL: long max-age with must-revalidate, so a changed file revalidates by ETag instead of serving stale for a year. Loaders use this stable URL (web/term.ts).
          return await guarded("page asset failed", () => assetResponse(assetCache, req, xtermCss!, "text/css; charset=utf-8", REVALIDATE_CC, 9, "xterm.css"));
        } catch (e) {
          // A file shipped in the checkout missing at runtime is a broken install, not a bad URL.
          return fail500("xterm.css unavailable", e, "xterm_css");
        }
      }
      if (req.method === "GET" && /^\/(?:chunk-[A-Za-z0-9_-]+\.(?:js|css)|fonts\/[^/]+\.woff2)$/.test(url.pathname)) {
        const no = denied(req, false);
        if (no) return no;
        const name = url.pathname.slice(1);
        let bytes: Uint8Array | undefined;
        try {
          bytes = (await bundle()).assets.get(name) ?? fontFile(url.pathname) ?? undefined;
        } catch (e) {
          return fail500("page build failed", e, "page_build");
        }
        if (!bytes) return bad("not found", 404);
        // Content-hashed chunk names are immutable; canonical font names are not (the same /fonts/<file> URL serves new bytes after an upgrade), so fonts revalidate.
        const cc = name.endsWith(".woff2") ? REVALIDATE_CC : IMMUTABLE_CC;
        const type = name.endsWith(".css") ? "text/css; charset=utf-8" : name.endsWith(".woff2") ? "font/woff2" : "text/javascript; charset=utf-8";
        return await guarded("page asset failed", () => assetResponse(assetCache, req, bytes, type, cc, 9, name));
      }
      if (req.method === "GET" && (FONTS[url.pathname] || fontBaseOf(url.pathname.split("/").pop() ?? "") !== null)) {
        const no = denied(req, false);
        if (no) return no;
        const file = fontBaseOf(url.pathname.split("/").pop() ?? "") ?? FONTS[url.pathname]?.split("/").pop();
        if (!file) return bad("not found", 404);
        let bytes: Uint8Array | null = null;
        try {
          bytes = (await bundle()).fonts.get(file) ?? fontFile(url.pathname);
        } catch (e) {
          return fail500("page build failed", e, "page_build");
        }
        if (!bytes) return bad("not found", 404);
        return await guarded("page asset failed", () => assetResponse(assetCache, req, bytes, "font/woff2", REVALIDATE_CC, 9, `/fonts/${file}`));
      }
      // noVNC is served as its own ES modules: its top-level await breaks inside the page bundle.
      const novnc = NOVNC_MODULE.exec(url.pathname);
      if (novnc && req.method === "GET") {
        const no = denied(req, false);
        if (no) return no;
        const mod = novnc[1]!;
        let bytes = novncBytes.get(mod);
        if (!bytes) {
          const file = Bun.file(join(NOVNC_ROOT, ...mod.split("/")));
          if (!(await file.exists())) return bad("not found", 404);
          try {
            novncVersion ??= readFileSync(join(NOVNC_ROOT, "package.json"), "utf8").match(/"version":\s*"([^"]+)"/)?.[1] ?? "unknown";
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
        // Unhashed module URLs (versioned only by the pinned package): revalidate by ETag after the long max-age, never stale-immutable across an upgrade.
        return await guarded("page asset failed", () => assetResponse(assetCache, req, bytes, "text/javascript; charset=utf-8", REVALIDATE_CC, 9, `novnc@${novncVersion}:${mod}`));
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
          const argv = detachedArgv(spec.argv);
          const wsKey = validIdempotencyKey(url.searchParams.get("idem"));
          if (wsKey) {
            // One logical launch, retried under one key (double submit, reconnect after a
            // lost socket): the first provisions, a duplicate is refused before it can
            // provision again, hashed on the spec so a key reused for a different launch conflicts.
            const hash = createHash("sha256").update(JSON.stringify({ argv: spec.argv, cwd: spec.cwd, count: 1 })).digest("hex");
            const c = wsLaunches.claim(wsKey, hash);
            if (c.verdict !== "claimed") return bad(c.verdict === "mismatch" ? "idempotency-key was already used with a different launch" : "launch already in progress or completed under this idempotency-key", 409);
            data = { kind: "term", argv, cwd: spec.cwd, cols, rows, keepOnClose: true, idempotencyKey: wsKey, claimToken: c.token };
          } else {
            data = { kind: "term", argv, cwd: spec.cwd, cols, rows, keepOnClose: true };
          }
        } else if (url.pathname === "/ws/term") {
          if (!SESSION_ID.test(id)) return bad("invalid session id");
          const kind = url.searchParams.get("kind") ?? "";
          const argv = termArgv(kind, id, url.searchParams.get("mode"));
          if (!argv) return bad("unknown terminal kind");
          // A components update installs binaries; an overlapping one (double-click, HTTP +
          // terminal, two tabs) would race the same renames. Claim it until the terminal
          // exits: a duplicate is refused, a later deliberate update runs again.
          const coalesceKey = kind === "components" ? `components:${id}:${url.searchParams.get("mode") === "check" ? "check" : "update"}` : undefined;
          const cc = coalesceKey ? componentUpdates.claim(coalesceKey, coalesceKey) : undefined;
          if (cc && cc.verdict !== "claimed") return bad("component update already in progress for this machine", 409);
          data = { kind: "term", argv, cols, rows, keepOnClose: kind === "components" && url.searchParams.get("mode") !== "check", coalesceKey, coalesceToken: cc?.verdict === "claimed" ? cc.token : undefined, id };
        } else {
          return bad("no such endpoint", 404);
        }
        if (srv.upgrade(req, { data })) return undefined;
        // The upgrade failed, so `open` never runs to release below: free the claims this
        // request took, or the key/machine stays blocked for the whole dedup TTL.
        if (data.kind === "term") {
          if (data.idempotencyKey) wsLaunches.release(data.idempotencyKey, data.claimToken);
          if (data.coalesceKey) componentUpdates.release(data.coalesceKey, data.coalesceToken);
        }
        logLine("warn", "websocket upgrade failed", { rid, route, kind: data.kind }, undefined, ts);
        return bad("websocket upgrade failed");
      }
      // Prometheus scrapes without the session cookie, on loopback behind the Host check. The
      // cookie-free page is this process's own series only: fleet pages (machine/repo labels, token
      // counts) and the SSH fan-out that fetches them require the session cookie.
      if (url.pathname === "/metrics" && req.method === "GET") {
        if (!allowedHosts.has(req.headers.get("host") ?? "")) return finish(bad("unexpected Host header", 421));
        // Prometheus ignores these; nosniff keeps a scraper or proxy from reinterpreting the text page. No CSP: /metrics is not a document.
        const metricsHeaders = { "content-type": "text/plain; version=0.0.4; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", "x-frame-options": "DENY", "referrer-policy": "no-referrer" };
        if (!hasSession(req)) {
          return finish(new Response(selfMetrics(), { headers: metricsHeaders }));
        }
        srv.timeout(req, 0);
        try {
          return finish(new Response(await fleetMetrics(rid), { headers: metricsHeaders }));
        } catch (e) {
          return fail500("fleet metrics failed", e, "fleet_metrics");
        }
      }
      if (url.pathname.startsWith("/api/")) {
        const no = denied(req, req.method !== "GET" && req.method !== "HEAD");
        if (no) return finish(no);
        // `ls` probes every machine and `rm` waits on a cloud API: sortieJSON bounds them instead.
        srv.timeout(req, 0);
        try {
          return finish(await api(req, url, rid));
        } catch (e) {
          if (e instanceof LaunchError || e instanceof ProfileError) return finish(bad(e.message));
          if (errnoCode(e) === "ENOENT") return finish(bad("not found", 404));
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
            if (!streamSlot()) {
              reg.streamRefused("telemetry");
              logLine("warn", "telemetry stream refused: streaming cap reached", { id: d.id, live: streamingLive }, undefined, ts);
              if (ws.readyState === WebSocket.OPEN) ws.close(1011, "too many live streams");
              return;
            }
            c = new Collector(cfg, d.id, (col) => {
              // Slot released means the stream is gone for good (stop, or a dead proc with
              // no retry pending): evict the parked collector too, or the map would hold it
              // forever and a re-watch would re-take a slot the server never re-charged.
              streamDone();
              if (collectors.get(d.id) === col) collectors.delete(d.id);
            }, reg);
            collectors.set(d.id, c);
          }
          // Subscribe before start(): a spawn failure broadcasts `down` and schedules
          // its retry only to current subscribers, so the first watcher must already be in.
          const first = c.subs.size === 0;
          c.subs.add(ws);
          if (first) c.start();
          // A socket can go non-OPEN between upgrade and this replay: sending then
          // throws out of open(), and the subscriber would stay registered to a
          // dead socket with no close handler to remove it.
          try {
            if (c.info && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ t: "info", info: c.info }));
            if (c.last && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ t: "m", m: c.last }));
          } catch (e) {
            c.subs.delete(ws);
            logLine("warn", "stats replay failed", { id: d.id, ...errFields(e) }, undefined, ts);
            if (c.subs.size === 0) c.stop();
          }
          return;
        }
        if (d.kind === "desktop") {
          if (!streamSlot()) {
            reg.streamRefused("desktop");
            logLine("warn", "desktop stream refused: streaming cap reached", { id: d.id, live: streamingLive }, undefined, ts);
            if (ws.readyState === WebSocket.OPEN) ws.close(1011, "too many live streams");
            return;
          }
          // Raw RFB both ways: the page's VNC client talks to the machine's server through this pipe.
          let vnc: Subprocess<"pipe", "pipe", "pipe">;
          try {
            vnc = Bun.spawn([cfg.sortie, "ssh", d.id, DESKTOP_SCRIPT], { stdin: "pipe", stdout: "pipe", stderr: "pipe", ...GROUP_SPAWN });
          } catch (e) {
            streamDone();
            logLine("error", "desktop spawn failed", { id: d.id, ...errFields(e) }, undefined, ts);
            if (ws.readyState === WebSocket.OPEN) ws.close(1011, truncateUtf8(`cannot run ${cfg.sortie} ssh ${d.id}`, CLOSE_REASON_MAX));
            return;
          }
          d.proc = vnc;
          streamProcs.add(d);
          reg.streamStart("desktop");
          let stderr = "";
          void (async () => {
            for await (const chunk of vnc.stderr.pipeThrough(new TextDecoderStream("utf-8"))) stderr = tailChars(stderr + chunk, STDERR_KEEP);
          })().catch((e) => logLine("error", "desktop stderr read failed", { id: d.id, ...errFields(e) }, undefined, ts));
          // The pipe is read through an explicit reader so the socket's close can cancel
          // it: `for await` with the readyState guard alone kept draining (and buffering
          // nowhere, but pinning the stream and the `sortie ssh` child) for the child's
          // life after the page left, since only the kill in `close` half-ended it.
          const stdoutReader = vnc.stdout.getReader();
          const stopStdout = () => void stdoutReader.cancel().catch(() => {});
          d.stopStdout = stopStdout;
          void (async () => {
            try {
              for (;;) {
                const { done, value } = await stdoutReader.read();
                if (done) break;
                if (ws.readyState === WebSocket.OPEN) ws.sendBinary(value);
              }
            } catch (e) {
              // A cancel from the socket's close is the normal end, not a read failure.
              if (ws.readyState === WebSocket.OPEN) logLine("error", "desktop stream read failed", { id: d.id, ...errFields(e) }, undefined, ts);
            } finally {
              try {
                stdoutReader.releaseLock();
              } catch {
                // Already released: nothing to give back.
              }
            }
          })();
          void (async () => {
            // Only the last line is reported; cap stderr so a streaming VNC error cannot buffer without bound.
            const code = await vnc.exited;
            streamProcs.delete(d);
            reg.streamEnd("desktop", code === 0 ? "ok" : "error");
            streamDone();
            // EOF on the child's stdin: the DESKTOP_SCRIPT's `cat >&3` then sees the
            // client side is gone and the script exits even if the VNC read never ends.
            // Without this the open pipe fd outlives the socket whenever this process
            // (not the kill in `close`) is what ends the stream.
            try { vnc.stdin.end(); } catch { /* already closed */ }
            const last = lastLines(stderr, 1);
            logLine(code === 0 ? "info" : "warn", "desktop stream ended", { id: d.id, exitCode: code, stderr: tailChars(last, 500) || null }, undefined, ts);
            if (ws.readyState === WebSocket.OPEN) ws.close(1011, truncateUtf8(last, CLOSE_REASON_MAX) || "desktop stream ended");
          })();
          return;
        }
        if (!streamSlot()) {
          reg.streamRefused("terminal");
          if (d.idempotencyKey) wsLaunches.release(d.idempotencyKey, d.claimToken);
          if (d.coalesceKey) componentUpdates.release(d.coalesceKey, d.coalesceToken);
          logLine("warn", "terminal stream refused: streaming cap reached", { argv0: d.argv[0] ?? null, live: streamingLive }, undefined, ts);
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ t: "exit", code: -1 }));
            ws.close(1011, "too many live streams");
          }
          return;
        }
        let proc: Subprocess;
        try {
          proc = Bun.spawn([cfg.sortie, ...d.argv], {
            ...(d.cwd !== undefined ? { cwd: d.cwd } : {}),
            ...GROUP_SPAWN,
            env: sessionEnv(process.env),
            terminal: {
              cols: d.cols,
              rows: d.rows,
              data(_t, bytes) {
                if (ws.readyState === WebSocket.OPEN) ws.sendBinary(bytes);
              },
            },
          });
        } catch (e) {
          streamDone();
          // The launch never started, so its key is free for the caller's retry.
          if (d.idempotencyKey) wsLaunches.release(d.idempotencyKey, d.claimToken);
          if (d.coalesceKey) componentUpdates.release(d.coalesceKey, d.coalesceToken);
          logLine("error", "terminal spawn failed", { argv0: d.argv[0] ?? null, ...(d.id ? { id: d.id } : {}), ...errFields(e) }, undefined, ts);
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ t: "exit", code: -1 }));
            ws.close(1011, `cannot run ${cfg.sortie}`);
          }
          return;
        }
        d.proc = proc;
        streamProcs.add(d);
        reg.streamStart("terminal");
        void proc.exited.then((code) => {
          streamProcs.delete(d);
          reg.streamEnd("terminal", code === 0 ? "ok" : "error");
          if (code !== 0) logLine("warn", "terminal exited nonzero", { argv0: d.argv[0] ?? null, ...(d.id ? { id: d.id } : {}), exitCode: code }, undefined, ts);
          else logLine("info", "terminal stream ended", { argv0: d.argv[0] ?? null, ...(d.id ? { id: d.id } : {}), exitCode: code }, undefined, ts);
          streamDone();
          if (d.coalesceKey) componentUpdates.release(d.coalesceKey, d.coalesceToken);
          // The launch ran (or the backend refused it): keep the launch claim for the dedup
          // window so a retried socket cannot provision a second machine.
          if (ws.readyState !== WebSocket.OPEN) return;
          ws.send(JSON.stringify({ t: "exit", code }));
          ws.close(1000, "process exited");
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
          try {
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
          } catch (e) {
            logLine("warn", "desktop input write failed, dropping frame", { id: d.id, ...errFields(e) }, undefined, ts);
          }
          return;
        }
        if (d.kind !== "term" || !d.proc?.terminal || d.proc.exitCode !== null || typeof msg !== "string") return;
        let m: { t?: unknown; d?: unknown; c?: unknown; r?: unknown };
        try {
          m = JSON.parse(msg) as typeof m;
        } catch (e) {
          logLine("warn", "terminal input frame is not JSON, dropped", { ...(d.id ? { id: d.id } : {}), ...errFields(e) }, undefined, ts);
          return; // malformed frame from the page: nothing to type
        }
        if (typeof m !== "object" || m === null) return; // a JSON scalar carries no command; reading .t would throw
        if (m.t === "i" && typeof m.d === "string") d.proc.terminal.write(m.d);
        else if (m.t === "r") d.proc.terminal.resize(dim(String(m.c), d.cols), dim(String(m.r), d.rows));
      },
      close(ws) {
        const d = ws.data;
        if (d.kind === "stats") {
          // Only the collector this socket subscribed to: a release may have
          // replaced it with a fresh one a new watcher is already using.
          const c = collectors.get(d.id);
          if (c && c.subs.has(ws)) {
            c.subs.delete(ws);
            if (c.subs.size === 0) {
              c.stop();
              if (collectors.get(d.id) === c) collectors.delete(d.id);
            }
          }
          return;
        }
        if (d.kind === "desktop") {
          streamProcs.delete(d);
          // Cancel the stdout reader first: the child's pipes outlive the group kill
          // when a grandchild holds them, and a reader left pending pins its stream.
          d.stopStdout?.();
          if (d.proc) {
            try { d.proc.stdin.end(); } catch { /* already closed */ }
            killGroup(d.proc);
          }
          return;
        }
        streamProcs.delete(d);
        // attach/logs/shell end with their tab (the remote run keeps going in tmux).
        if (!d.keepOnClose && d.proc) killGroup(d.proc);
      },
    },
  });
  // The bound port resolves the CSP scope: a configured port of 0 (ephemeral, tests) binds an
  // ephemeral one, and the headers must name the port actually listened on. Re-scoped once here,
  // before the server is returned; no request can arrive before that.
  const serverPort: number = server.port ?? cfg.port;
  if (serverPort !== cfg.port) secHeaders = securityHeaders(serverPort);
  const managerServer = server as ManagerServer;
  // Graceful shutdown seam: stop every telemetry collector and every live
  // terminal/desktop process group, then close the listener. Without the
  // stream kill, SIGTERM would orphan detached `sortie` children (desktop
  // VNC pipes, non-keepOnClose terminals) holding fds past the exit; a
  // keepOnClose launch is detached by design (its run continues in tmux),
  // so only its local client process is stopped. `main` wires SIGTERM/SIGINT
  // to this; tests call `server.stop(true)` directly and never install
  // signal handlers.
  managerServer.stopAll = () => {
    for (const c of collectors.values()) c.stop();
    collectors.clear();
    // Snapshot: killGroup/exited callbacks mutate the set as procs die.
    for (const d of [...streamProcs]) {
      d.stopStdout?.();
      if (d.proc) killGroup(d.proc);
    }
    streamProcs.clear();
    server.stop(true);
  };
  return managerServer;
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
  let server: ManagerServer;
  try {
    server = startServer(cfg, schema, token);
  } catch (e) {
    // A taken port is the common start failure: name the configured port, not just Bun's EADDRINUSE.
    logLine("error", "cannot bind", { host: BIND_HOST, port: cfg.port, ...errFields(e) });
    process.exit(1);
  }
  // Graceful shutdown: SIGTERM/SIGINT from systemd/launchd/Ctrl-C must
  // not orphan detached streaming groups. Bun's default SIGTERM exit leaves
  // collector/terminal/desktop children running. Stop collectors and the
  // listener, then exit; a second signal forces exit.
  let shuttingDown = false;
  const onSignal = (sig: string) => {
    if (shuttingDown) process.exit(1);
    shuttingDown = true;
    logLine("info", "shutdown signal", { signal: sig });
    try { server.stopAll(); } catch { /* best effort: exit below still ends the listener */ }
    process.exit(0);
  };
  process.once("SIGTERM", () => onSignal("SIGTERM"));
  process.once("SIGINT", () => onSignal("SIGINT"));
  // The login link stays a bare stdout line: it is the operator's entry point, not a log record.
  // The ready line carries the full effective config (token excluded) so a misconfigured
  // start (wrong sortie, unexpected profiles dir) is visible in the log, not downstream.
  logLine("info", "ready", { version: schema.version, profiles: schema.profiles.join(","), port: server.port ?? cfg.port, sortie: cfg.sortie, intervalS: cfg.intervalS, profilesDir: cfg.profilesDir });
  console.log(`open http://${BIND_HOST}:${server.port}/login#${token}`);
}

if (import.meta.main) await main();
