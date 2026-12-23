import { codepoint } from "../codepoint.ts";
import { defined } from "../defined.ts";
import "@fontsource/b612/400.css";
import "@fontsource/b612/700.css";
import "@fontsource/b612-mono/400.css";
import { byId, dd, dropPeriod, el, fillRows, isProcessList, keepItems, meter, missing, natural, num, remoteText, share, svg, showDialogRestoringFocus, withRestoredFocus } from "./dom.ts";
import { compareCreated, LAMP_NAME, LAMP_ORDER } from "./dashboard.ts";
import { disclosure as dashCard } from "./disclosure.ts";
import type { Dock } from "./term.ts";
import { Activity } from "./alerts.ts";
import type { TelemetrySample } from "./telemetry.ts";
import { lampOf, layout, pickMachine, stepMachine, type Graph, type Lamp, type ScopeView, type TopologyView } from "./viz/model.ts";
import type { PresetForm } from "./presets.ts";
import type { AgentTelemetry } from "./agent-telemetry.ts";
import type { FleetStats } from "./gauntlet.ts";
import { formatBytes, formatCount } from "./bytes.ts";
import { browserClocks, dateOf, parseHttpDateMs, parseInstantMs, ServerClock } from "./time.ts";
import { everyMs, REAL_BROWSER_TIMERS, withDeadline, type BrowserTimers } from "./timers.ts";
import type { Card, Item, Run } from "./types.ts";

const FLEET_POLL_MS = 15_000;
const PROBE_POLL_MS = 30_000;
/** Faster polls reread the server's 45 s journal cache. */
const GAUNTLET_POLL_MS = 60_000;
const MODE_KEY = "sortie-manager.graphics";
const GROUP_KEY = "sortie-manager.group";
const SORT_KEY = "sortie-manager.sort";
const LAUNCH_KEY = "sortie-manager.launch";
const PRESETS_KEY = "sortie-manager.presets";
const PRESET_TRASH_KEY = "sortie-manager.presets.trash";
/** Releases or pulls running at once from a bulk action: each is a sortie process on this computer. */
const BULK_PARALLEL = 4;
const BULK_FAILURES_SHOWN = 3;
const TIP_OFFSET_PX = 14;
const NO_PICK_TITLE = "Fleet summary";
const PICK_HINT = "Select a machine for details.";

type Status = { run: string | null; machine: string; machine_error: string | null };
type Meta = {
  workloadTTL?: boolean;
  sessionName?: boolean;
  labels?: boolean;
  rendezvous?: string[];
  launchLimits?: { maxMachines?: number; maxTtlSeconds?: number };
  metricHistory?: boolean;
  nomadJobs?: string[];
  version: string;
  profiles: string[];
  backends: string[];
  intervalS: number;
};
type Custom = { name: string; path: string; script: string };

type Metrics = TelemetrySample & {
  load: [number, number, number];
  procsRunning: number | null;
  procsTotal: number | null;
  stealPct: number | null;
  corePct: (number | null)[];
  ctxtPerS: number | null;
  memCachedKiB: number | null;
  swapUsedKiB: number | null;
  ifaces: { name: string; rxBps: number | null; txBps: number | null }[];
  diskBusyPct: number | null;
  netBadPerS: number | null;
  oomKills: number | null;
  tcpInUse: number | null;
  tcpRetransPerS: number | null;
  psi: Record<string, number | null>;
  fs: { mount: string; type: string; sizeKiB: number; usedKiB: number }[];
  top: { pid: number; started: number; cpu: number; mem: number | null; elapsedS: number; comm: string }[];
};
type Info = { kernel: string; hostname: string; cpus: number; cpuModel: string | null; os: string | null; pageKiB: number | null };

const $ = byId;

const tbody = (id: string) => defined($(id).querySelector("tbody"));

class ApiError extends Error {
  readonly kind: string;
  constructor(message: string, kind: string) {
    super(message);
    this.kind = kind;
  }
}

/** `e` as a displayable message without trusting its shape: Error message, else String(e). No final period: callers add their own. */
const errMessage = (e: unknown): string => dropPeriod(e instanceof Error ? e.message : String(e));

const serverClock = new ServerClock();

/** The one browser timer queue: production real timers; a seeded harness substitutes its simulated queue so polls, the api() timeout and revoke timers replay from one seed (`web/timers.ts`). */
const browserTimers: BrowserTimers = REAL_BROWSER_TIMERS;

/** A stalled /api reply (server wedged mid-probe) must fail as "network", not hang the poll forever: the caller sets status/toast text. A read gets two server probe bounds (SSH_PROBE_TIMEOUT_MS 60 s each). An action (any call naming a method) gets the server's longest bound, a 20 min pull (PULL_TIMEOUT_MS), plus a minute: giving up sooner called a running pull failed and unlocked Release over it. A caller passing its own signal keeps it too: joined through `AbortSignal.any`, never replaced, so the call still times out and still cancels with the caller. */
const API_TIMEOUT_MS = 120_000;
const ACTION_TIMEOUT_MS = 21 * 60_000;
async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const timeout = new AbortController();
  const timeoutMs = init?.method ? ACTION_TIMEOUT_MS : API_TIMEOUT_MS;
  const timer = browserTimers.setTimeout(() => timeout.abort(), timeoutMs);
  // Join caller and timeout signals: spreading `init` after an own `signal`
  // key would silently drop the timeout for any caller passing a signal,
  // letting that call hang forever.
  const signal = init?.signal ? AbortSignal.any([init.signal, timeout.signal]) : timeout.signal;
  let res: Response;
  try {
    // A bodyless GET carries no headers at all: the head preloads /api/meta with no custom
    // headers, and a fetch bearing one cannot reuse that preload, so boot would download meta
    // twice. Requests with a body or a mutating method keep the JSON content-type they had;
    // a caller's own headers still replace the default.
    const method = init?.method?.toUpperCase();
    const headers = init?.headers ?? (init?.body || method === "POST" || method === "PUT" || method === "DELETE" ? { "content-type": "application/json" } : undefined);
    res = await fetch(`/api/${path}`, { ...init, signal, ...(headers ? { headers } : {}) });
    // Anchor elapsed ages (`since`) to the server's own clock: the stamps they
    // age were minted remotely, so the browser wall clock is the wrong clock
    // whenever this device is skewed or stepped (see ServerClock in time.ts).
    // HTTP-date only (GMT forms in `parseHttpDateMs`): a zone-less spelling must
    // not anchor by the browser's zone, and a valid epoch-0 header must anchor
    // (hence null, never a falsy-default idiom).
    serverClock.observe(parseHttpDateMs(res.headers.get("date")), browserClocks.mono());
  } catch (e) {
    browserTimers.clearTimeout(timer);
    // Name a timeout distinctly: an aborted fetch otherwise reads as a
    // generic network failure, indistinguishable from a dead server.
    const timedOut = timeout.signal.aborted && init?.signal?.aborted !== true;
    throw new ApiError(timedOut ? `${path}: timed out after ${timeoutMs / 1000}s` : `${path}: ${errMessage(e)}`, "network");
  }
  let body: T & { error?: { kind: string; message: string } };
  try {
    // The timer stays armed across the body read: headers already arrived, but a
    // server wedged mid-body would otherwise hang the poll forever unbounded.
    body = (await res.json()) as typeof body;
  } catch (e) {
    browserTimers.clearTimeout(timer);
    throw new ApiError(`${path}: HTTP ${res.status} with no JSON body (${(e as Error).message})`, "protocol");
  }
  browserTimers.clearTimeout(timer);
  // A JSON scalar/null body ("null", "42") parses fine but is not the envelope every
  // caller reads fields off: name it here instead of a TypeError downstream.
  if (typeof body !== "object" || body === null) throw new ApiError(`${path}: HTTP ${res.status} with a non-object JSON body`, "protocol");
  if (!res.ok || body.error) throw new ApiError(body.error?.message ?? `HTTP ${res.status}`, body.error?.kind ?? "http");
  return body;
}

/** `localStorage` throws (private mode, quota); a remembered value is a convenience, never a reason to break the page. */
function storeGet(k: string): string | null {
  try {
    return localStorage.getItem(k);
  } catch (e) {
    console.warn(`sortie-manager: cannot load ${k}`, e);
    return null;
  }
}
function storeSet(k: string, v: string): boolean {
  try {
    localStorage.setItem(k, v);
    return true;
  } catch (e) {
    console.warn(`sortie-manager: cannot save ${k}`, e);
    return false;
  }
}

/**
 * One field sample of how this page actually loaded on this device: Navigation Timing, sent
 * once to the server log on first paint. No endpoint, no cookie, no fleet data; a failed send
 * is silent. Future passes judge rewrites against these numbers instead of a fast LAN.
 */

/**
 * Stored presets, or a loud refusal when storage holds unreadable data. A corrupt
 * or wrong-shaped stored value used to parse as "no presets" everywhere, so Save
 * overwrote a damaged-but-recoverable list as if it were empty and Export
 * downloaded an empty backup over the real one — silent data loss behind a
 * console warning only the developer tools showed. Reads that fail here surface
 * in the launch status the user is looking at; the missing key stays quiet.
 */
function storedPresets(): { list: ReturnType<typeof import("./presets.ts")["parsePresets"]>; corrupt: boolean } {
  const { parsePresets } = launchPresets;
  const raw = storeGet(PRESETS_KEY);
  if (raw === null) return { list: [], corrupt: false };
  const list = parsePresets(raw);
  // `[]` (with optional whitespace) is a valid empty store; anything else that parses to empty is corrupt data.
  const corrupt = list.length === 0 && !/^\[\s*\]$/.test(raw.trim());
  if (corrupt) console.warn(`sortie-manager: stored presets for ${PRESETS_KEY} are unreadable; refusing to treat them as empty`);
  return { list, corrupt };
}

/** Refuse a preset write (save/delete/export/import-merge) while stored data is unreadable:
 * overwriting it would destroy the only copy the recovery docs name. Returns true when refused. */
function refuseCorruptPresets(): boolean {
  if (!storedPresets().corrupt) return false;
  setStatus("launch-status", "Stored presets are unreadable in this browser, so nothing was changed. Your saved presets were not overwritten or emptied. Check site data/storage, then reload.", "bad");
  return true;
}

/** Stored preset trash, refusing writes while unreadable (`storedTrash` in
 * `web/presets.ts` corrupt rule): a corrupt trash parsed as empty used to be
 * overwritten with `[victim]` alone, destroying every older restore copy. */
function storedTrash(): { list: ReturnType<typeof import("./presets.ts")["parseTrash"]>; corrupt: boolean } {
  const { trashCorrupt, parseTrash } = launchPresets;
  const raw = storeGet(PRESET_TRASH_KEY);
  const corrupt = trashCorrupt(raw);
  if (corrupt) console.warn(`sortie-manager: stored preset trash for ${PRESET_TRASH_KEY} is unreadable; refusing to treat it as empty`);
  return { list: parseTrash(raw), corrupt };
}

/** Refuse while the trash a write must preserve into is unreadable. */
function refuseCorruptTrash(): boolean {
  if (!storedTrash().corrupt) return false;
  setStatus("launch-status", "Stored preset trash is unreadable in this browser, so nothing was changed. Your saved presets and their restore copies were not overwritten. Check site data/storage, then reload.", "bad");
  return true;
}

function reportLoadTiming(): void {
  const run = () => {
    try {
      const nav = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
      // No response, or load not yet fired (end 0 falls through to start 0): the sample
      // never reached the work, so sending the starts would pass an unloaded page as fast.
      if (!nav?.responseStart || !nav.loadEventEnd) return;
      const sample = {
        ttfb: Math.round(nav.responseStart),
        domContentLoaded: Math.round(nav.domContentLoadedEventEnd || nav.domContentLoadedEventStart),
        load: Math.round(nav.loadEventEnd || nav.loadEventStart),
        transfer: nav.transferSize,
        encoded: nav.encodedBodySize,
        decoded: nav.decodedBodySize,
        // `nextHopProtocol` verbatim ("http/1.1", "http/2", "h2", …); server admits those.
        type: nav.transferSize === 0 ? "cache" : nav.nextHopProtocol || "http",
        saveData: (navigator as Navigator & { connection?: { saveData?: boolean } }).connection?.saveData ?? false,
      };
      // A stalled perf POST must not pin the keepalive slot past unload: bound it
      // like the sibling artifact fetch (65 s), well inside the api() timeout.
      const deadline = withDeadline(browserTimers, 65_000);
      void fetch("/api/perf", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(sample), keepalive: true, signal: deadline.signal }).finally(() => deadline.disarm()).catch((e: unknown) => console.warn("sortie-manager: timing report failed", e));
    } catch (e) {
      // No measurement: the page is already usable; reporting must never delay or break it.
      console.warn("sortie-manager: timing unavailable", e);
    }
  };
  if (document.readyState === "complete") run();
  else addEventListener("load", run, { once: true });
}
reportLoadTiming();

const na = "n/a";
/** KiB starting at the KiB unit, so a huge malformed counter never forms `v * 1024` (Infinity past ~1e308, which read n/a). Zero stays "0 B": 0 KiB is 0 bytes either way. */
const kib = (v: number | null) => (v === null || !Number.isFinite(v) ? na : v === 0 ? formatBytes(0) : formatBytes(v, "", 1));
const pct = (v: number | null) => (v === null || !Number.isFinite(v) ? na : `${v.toFixed(0)}%`);
/** Lines changed: each side is its own measurement, so an unmeasured side reads n/a, never 0. */
const linesChanged = (s: { linesAdded: number | null; linesRemoved: number | null }): string =>
  s.linesAdded === null && s.linesRemoved === null ? na : `+${s.linesAdded ?? na} / -${s.linesRemoved ?? na}`;
function duration(s: number): string {
  if (!Number.isFinite(s) || s < 0) return na;
  s = Math.floor(s);
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  return d ? `${d}d ${h}h` : h ? `${h}h ${m}m` : `${m}m`;
}
function since(iso: string): string {
  // Only a zone-bearing stamp names an instant. A naive one must not be read in this browser's
  // zone (it would shift by hours, and a fall-back hour is ambiguous); it shows as n/a.
  const at = parseInstantMs(iso);
  if (at === null) return na;
  // Measure absolute elapsed time. A `duration` day is 86400 s, though matching wall times
  // across DST can be 23 or 25 h apart. Use ServerClock (HTTP Date plus monotonic elapsed)
  // to exclude browser skew. Clamp future stamps to 0 only for genuine machine/server skew.
  return duration(Math.max(0, (serverClock.now(browserClocks.wall(), browserClocks.mono()) - at) / 1000));
}

/** Local rendering of a stamp's instant, or n/a when the stamp names no instant. The zone
 * abbreviation keeps the fall-back repeated hour readable: 1:30 AM occurs twice that night
 * (EDT then EST) and without it two different instants render identically. */
function localTime(iso: string): string {
  const at = parseInstantMs(iso);
  const d = at === null ? null : dateOf(at);
  return d === null ? na : d.toLocaleString(undefined, { timeZoneName: "short" });
}
const age = (iso: string): string => { const s = since(iso); return s === na ? na : `${s} ago`; };

/** Styled yes/no replacement for browser confirm. The submit button always carries the
 *  caller's verb (Release, Discard edits, …): a bare "OK" here would be the one control
 *  in the cockpit that does not name what it does, so an empty label falls back to
 *  "Confirm", never to the library default. */
function ask(title: string, text: string, okLabel: string, danger = false): Promise<boolean> {
  const d = $<HTMLDialogElement>("confirm");
  if (d.open) return Promise.resolve(false);
  $("confirm-title").textContent = title;
  // Session ids stay on one line: they would otherwise break at their hyphen.
  $("confirm-text").replaceChildren(...text.split(/(\d+-\d{6})/).map((part, n) => {
    const span = el("span", {}, part);
    if (n % 2) span.style.whiteSpace = "nowrap";
    return span;
  }));
  const ok = $("confirm-ok");
  ok.textContent = okLabel || "Confirm";
  ok.className = danger ? "danger" : "primary";
  d.returnValue = "";
  // Return focus after close: confirm usually opens after an await (WCAG 2.4.3).
  return withRestoredFocus(d, () => {
    d.showModal();
    // Safe default first: Enter/Space must not confirm a destructive action by accident (WCAG 3.2.1).
    (danger ? $("confirm-cancel") : ok).focus();
    return new Promise<boolean>((resolve) => d.addEventListener("close", () => resolve(d.returnValue === "ok"), { once: true }));
  });
}

function icon(d: string): SVGElement {
  const mark = svg("svg", { class: "icon", viewBox: "0 0 24 24", "aria-hidden": "true" });
  mark.append(svg("path", { d }));
  return mark;
}

/** One figure with its name, and a line of detail under it. */
function kpi(value: string, name: string, sub = "", symbol?: string): HTMLElement {
  return el("div", { className: "kpi" }, el("span", { className: value === na ? "kpi-value missing" : "kpi-value" }, value), el("span", { className: "kpi-name" }, ...(symbol ? [icon(symbol)] : []), name), ...(sub ? [el("span", { className: "kpi-sub" }, sub)] : []));
}

function setStatus(id: string, text: string, tone: "" | "good" | "bad" = "") {
  const s = $(id);
  s.className = `status-line ${tone}`;
  // Clear first so an identical repeated message re-announces (WCAG 4.1.3).
  if (s.textContent === text) s.textContent = "";
  s.textContent = text;
}

/**
 * Set by boot's meta fetch; `undefined` until it lands. Fleet rendering reads it
 * only for the version suffix, so boot fetches meta and sessions in parallel
 * (the head preloads meta) and the fleet paints without waiting on meta.
 */
let meta: Meta | undefined;
let items: Item[] = [];
/** False until the first successful fleet poll: an empty list before that means "not loaded yet", not "no machines". */
let fleetLoaded = false;
/** True once the first fleet poll has failed: the empty state names the retry, never "Reading…" forever. */
let fleetFailed = false;
let selected: string | null = null;
/** Last `status` answer for the selected machine; kept across fleet refreshes until its machine state changes. */
let lastStatus: Status | undefined;
let statsWS: WebSocket | null = null;
let stopProbePoll: (() => void) | null = null;
type TelemetryModule = typeof import("./telemetry.ts");
let telemetryMod: TelemetryModule | null = null;
let telemetryPromise: Promise<void> | null = null;
let telemetry: InstanceType<TelemetryModule["TelemetryHistory"]> | null = null;
let telemetryView: ReturnType<TelemetryModule["mountTelemetry"]> | null = null;
/** Samples that arrived while the telemetry chunk was loading: replayed in order once it lands, so deferring the chunk loses no sample (the first paint is the fleet list, never telemetry). Bounded to the chart's own window (`HISTORY`, `viz/model.ts`): a chunk that never lands (offline, failed load) must not buffer one sample per tick for the page's life, and replaying more than the window would only be shifted out of `TelemetryHistory` anyway. */
let telemetryBuffer: Metrics[] = [];
const TELEMETRY_BUFFER_MAX = 150;
function ensureTelemetry(): Promise<void> {
  telemetryPromise ??= import("./telemetry.ts").then((mod) => {
    telemetryMod = mod;
    telemetry = new mod.TelemetryHistory();
    telemetryView = mod.mountTelemetry($("scope"));
    if (selected) {
      telemetry?.select(selected);
      const buffered = telemetryBuffer;
      telemetryBuffer = [];
      for (const m of buffered) renderMetrics(m);
    }
  }, (e: unknown) => {
    // A rejected chunk load must not cache forever: drop the promise (like
    // dock()/insightsModule()) so the next pick retries the import instead of
    // replaying the same rejection. Every failed pick says so: the pick reset
    // the line to "Opening telemetry…".
    telemetryPromise = null;
    telemetryBuffer = [];
    console.warn("sortie-manager: telemetry chart import failed", e);
    setStatus("telemetry-state", "Telemetry chart failed to load. Pick the machine again to retry.", "bad");
  });
  return telemetryPromise;
}
/** Last gauntlet journal answer per running gauntlet machine. */
let runs: Record<string, Run | { error: string }> = {};
let agentTraces: Record<string, AgentTelemetry> = {};
let topo: TopologyView | null = null;
let scope: ScopeView | null = null;
const mode = () => (storeGet(MODE_KEY) === "potato" ? "potato" : "auto");
const gpuAllowed = () => mode() === "auto" && (topo?.renderer ?? "") !== "Canvas 2D";

/** Bumped on every mountGraphics call: a mount superseded while awaiting the GPU module must not publish over its successor. */
let graphicsGen = 0;

/** Visual-only canvases: hosts already carry the accessible name/live text, so hide the bitmaps from AT (WCAG 1.1.1). */
function hideCanvases(host: HTMLElement) {
  for (const c of host.querySelectorAll("canvas")) {
    c.setAttribute("aria-hidden", "true");
    c.setAttribute("focusable", "false");
    c.tabIndex = -1;
  }
}

/** Publish the mounted views (`topo`/`scope`): wire picking, hide the bitmaps from AT, name the renderer, paint. */
function publishViews(topoHost: HTMLElement, scopeHost: HTMLElement) {
  topo?.onPick((id) => select(id));
  hideCanvases(topoHost);
  hideCanvases(scopeHost);
  $("renderer").textContent = topo?.renderer ?? "";
  drawTopology();
  drawScope();
}

/** Canvas 2D renderer module (`web/viz/potato.ts`), split from the entry chunk (98,051 B raw / 33,392 B gzip): every auto-mode visit needs it as the interim/fallback paint, but statically importing it priced that paint into the first-interactive entry. Waiting one round trip for it would only waterfall the map behind the fleet poll, so `src/server.ts` modulepreloads it low beside the entry (like lanes/telemetry/wall) — the bytes still arrive before first paint on a warm connection, and a chunk failure names itself instead of silently losing the map (the canvas hosts keep their accessible live text). */
type PotatoModule = typeof import("./viz/potato.ts");
let potatoPromise: Promise<PotatoModule> | null = null;
/** The potato module, imported once and reused; a rejected load clears the cache so the next mount retries and names the failure again. */
function potatoModule(): Promise<PotatoModule> {
  potatoPromise ??= import("./viz/potato.ts").catch((e: unknown) => {
    potatoPromise = null;
    throw e;
  });
  return potatoPromise;
}

/** Paints the topology/scope with the Canvas 2D renderers, once their chunk lands. Superseded mounts (gen mismatch) dispose what they built instead of publishing over their successor. */
async function mountPotato(topoHost: HTMLElement, scopeHost: HTMLElement, gen: number): Promise<void> {
  let mod: PotatoModule;
  try {
    mod = await potatoModule();
  } catch (e) {
    if (gen !== graphicsGen) return;
    console.warn("sortie-manager: plain graphics failed to load, topology unavailable", e);
    setStatus("action-status", "Plain graphics failed to load, so the topology map is unavailable. Reload the page to try again.", "bad");
    return;
  }
  if (gen !== graphicsGen) return;
  topo ??= new mod.PotatoTopology(topoHost);
  scope ??= new mod.PotatoScope(scopeHost);
  publishViews(topoHost, scopeHost);
}

async function mountGraphics() {
  const gen = ++graphicsGen;
  // Awaited: GPU dispose is async three.js teardown — a successor mounts on the same
  // hosts only after the old context is freed and its canvas listener dropped.
  // Both disposes run even when the first rejects (a WebGPU device already lost can throw):
  // an unguarded await stranded the second view's live context/canvas in the host and,
  // with the gen already bumped, left no mounted view at all — the first failure is named
  // after both frees ran, never substituted for the remount below.
  let disposeFailure: unknown;
  const disposeStep = async (run: (() => void | Promise<void>) | null | undefined) => {
    try {
      await run?.();
    } catch (e) {
      disposeFailure ??= e;
      console.warn("sortie-manager: graphics view dispose failed during remount", e);
    }
  };
  await disposeStep(topo?.dispose.bind(topo));
  await disposeStep(scope?.dispose.bind(scope));
  topo = null;
  scope = null;
  if (disposeFailure !== undefined) console.warn("sortie-manager: graphics remount continued after a failed view dispose", disposeFailure);
  document.body.classList.toggle("potato", mode() === "potato");
  const topoHost = $("topology");
  const scopeHost = $("scope");
  // Potato first so the map paints without waiting on the GPU chunk; the GPU
  // path below replaces it in place on success (or leaves it on failure).
  // Awaited only to join its failure naming (mountPotato never throws on a
  // chunk failure — it names it on the status line — so this mount's later
  // GPU attempt still runs; it just finds no interim paint to replace).
  if (mode() === "auto") await mountPotato(topoHost, scopeHost, gen);
  if (mode() === "auto") {
    try {
      // The GPU chunk is the largest lazy transfer (~209 KB brotli); potato already
      // painted, so fetch it at idle instead of competing with the fleet poll and
      // font/CSS downloads for the first interactive moment. Fallback timers keep
      // it arriving in browsers without requestIdleCallback (timeout caps the wait).
      await new Promise<void>((done) => {
        const ric = (window as Window & { requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number }).requestIdleCallback;
        if (ric) ric.call(window, done, { timeout: 2000 });
        else browserTimers.setTimeout(done, 0);
      });
      if (gen !== graphicsGen) return;
      // Data-saver and slow (2g/3g) connections keep the potato paint: the GPU chunk is a ~259 KB gz (1 MB raw) upgrade for a map potato already drew, and the user asked the browser to save data / is on a connection where that download dwarfs the first paint. Switching the Graphics radios to Full remounts and fetches it then.
      const connection = (navigator as Navigator & { connection?: { saveData?: boolean; effectiveType?: string } }).connection;
      if (connection?.saveData || connection?.effectiveType === "2g" || connection?.effectiveType === "3g") return;
      // No WebGL2 and no WebGPU means the GPU chunk (~209 KB brotli) can only fall
      // back to the potato paint already on screen: probe before paying for it.
      // A probe context is cheap and its failure is the same answer the chunk's
      // own renderer init would give, one download later.
      const gpuCapable = "gpu" in navigator || (() => {
        try {
          const probe = document.createElement("canvas").getContext("webgl2");
          // Free the probe context at once: a live-but-unreachable context still counts against the
          // browser's WebGL context quota, and an over-quota browser force-loses the oldest context —
          // which could be a real renderer's, not this probe's.
          probe?.getExtension("WEBGL_lose_context")?.loseContext();
          return probe !== null;
        } catch (e) {
          // A throwing probe (blocked canvas, quota) reads as "no GPU" below:
          // name it, or a browser that could render GPU stays on potato with
          // no trace — the import-failure catch further down never sees it.
          console.warn("sortie-manager: WebGL2 probe failed, staying on Canvas 2D", e);
          return false;
        }
      })();
      if (!gpuCapable) return;
      const gpu = await import("./viz/gpu.ts");
      if (gen !== graphicsGen) return; // a newer mount owns the hosts now
      const lost = () => {
        storeSet(MODE_KEY, "potato");
        setStatus("action-status", "GPU lost. Using plain graphics.", "bad");
        syncModeRadios();
        void mountGraphics().catch((e: unknown) => console.warn("sortie-manager: graphics mount failed", e));
      };
      const newTopo = await gpu.createGpuTopology(topoHost, lost);
      if (gen !== graphicsGen) {
        await newTopo.dispose();
        return;
      }
      // GPU replaces the interim potato paint only once both views exist, so a
      // half-mounted GPU never blanks the map potato already drew.
      let newScope: ScopeView;
      try {
        newScope = await gpu.createGpuScope(scopeHost, lost);
      } catch (e) {
        await newTopo.dispose();
        throw e;
      }
      if (gen !== graphicsGen) {
        await newScope.dispose();
        await newTopo.dispose();
        return;
      }
      const oldTopo = topo as TopologyView | null;
      const oldScope = scope as ScopeView | null;
      await oldTopo?.dispose();
      await oldScope?.dispose();
      topo = newTopo;
      scope = newScope;
      publishViews(topoHost, scopeHost);
      return;
    } catch (e) {
      console.warn("GPU renderer unavailable, using Canvas 2D", e);
      if (gen !== graphicsGen) return;
      // Potato already painted above; fall through to the final mount, which is a no-op redraw.
    }
  }
  if (gen !== graphicsGen) return;
  await mountPotato(topoHost, scopeHost, gen);
}

function syncModeRadios() {
  for (const r of document.querySelectorAll<HTMLInputElement>('input[name="render"]')) r.checked = r.value === mode();
}

let lastGraph: Graph | null = null;
/**
 * Memo for layout(lastGraph, w, h): layout is a pure function of the graph object and the
 * host size, and hover/keyboard stepping recomputed it on every mousemove while the graph
 * and size stood still. Keyed by graph identity plus size, so a new draw (new graph object)
 * or a resize can never return a stale layout; the cached value is the exact layout result.
 */
let lastLayout: { graph: Graph; w: number; h: number; layout: ReturnType<typeof layout> } | null = null;
function layoutOf(g: Graph, w: number, h: number): ReturnType<typeof layout> {
  if (lastLayout && lastLayout.graph === g && lastLayout.w === w && lastLayout.h === h) return lastLayout.layout;
  const computed = layout(g, w, h);
  lastLayout = { graph: g, w, h, layout: computed };
  return computed;
}

/** The lanes chunk (grouped panels beside the topology), imported once and reused by every draw. */
let lanesPromise: Promise<typeof import("./lanes.ts")["lanes"]> | null = null;

function drawTopology() {
  const g: Graph = {
    machines: visibleItems().map((i) => {
      const rate = tokRate(i.id);
      return {
        id: i.id,
        rate,
        label: shortName(i),
        detail: rate === null ? i.profile : `${tok(rate)} tok/s`,
        lamp: lampOf(i.machine),
        backend: hubOf(i), // one hub per SSH host
      };
    }),
    selected,
    activity: selected ? (telemetry?.networkActivity() ?? null) : null,
  };
  lastGraph = g;
  // Hand the renderer the layout for this graph at the topology host size it measures, so
  // layout and its grouping pass run once per draw instead of once per side. The renderer
  // re-measures the same host element, so the size is the one it would compute with.
  const host = $("topology");
  // Cache the lanes import: drawTopology runs on every fleet poll, pick and
  // sample, and a fresh import() each time re-walks the module graph (and, on
  // failure, re-promises) for a chunk that is already loaded. A rejected load
  // clears the cache so the next draw retries, matching dock()'s shape.
  lanesPromise ??= import("./lanes.ts").then(
    ({ lanes }) => lanes,
    (e: unknown) => {
      lanesPromise = null;
      throw e;
    },
  );
  void guard(lanesPromise.then((lanes) => {
    if (lastGraph === g) lanes(g, visibleItems(), select, drawTopology, items.length ? "" : emptyFleetText());
  }), "action-status");
  topo?.render(g, layoutOf(g, host.clientWidth, host.clientHeight));
}

function topologyName(i: Item) {
  const rate = tokRate(i.id);
  return [shortName(i), i.profile, hubOf(i), i.machine, rate === null ? "" : `${tok(rate)} tok/s`].filter(Boolean).join(" · ");
}

/** Names the machine under the pointer: the packed grid draws no labels. */
function hoverTopology(e: MouseEvent) {
  // `mousemove` fires faster than the frame rate; coalesce to one layout-thrashing pick
  // per animation frame (read bounds, then write the tip) instead of one per event.
  // The latest coordinates win, so the tip still tracks the pointer at display rate.
  hoverPos = { clientX: e.clientX, clientY: e.clientY };
  if (hoverFrame !== null) return;
  hoverFrame = requestAnimationFrame(() => {
    hoverFrame = null;
    const { clientX, clientY } = hoverPos;
    const host = $("topology");
    const tip = $("topo-tip");
    const r = host.getBoundingClientRect();
    const id = lastGraph && pickMachine(layoutOf(lastGraph, r.width, r.height), clientX - r.left, clientY - r.top);
    const i = id ? items.find((x) => x.id === id) : undefined;
    host.style.cursor = i ? "pointer" : "";
    tip.hidden = !i;
    if (!i) return;
    tip.textContent = topologyName(i);
    const box = defined(tip.parentElement).getBoundingClientRect();
    tip.style.left = `${Math.max(0, Math.min(clientX - box.left + TIP_OFFSET_PX, box.width - tip.offsetWidth - TIP_OFFSET_PX))}px`;
    tip.style.top = `${clientY - box.top + TIP_OFFSET_PX}px`;
  });
}
/** Pending hover frame id, or null when idle (see hoverTopology). */
let hoverFrame: number | null = null;
/** Latest pointer position awaiting that frame. */
let hoverPos = { clientX: 0, clientY: 0 };

function drawScope() {
  if (!telemetry || !telemetryView || !telemetryMod) return;
  const charts = telemetry.charts();
  const { seconds, samples, means } = telemetry.summary();
  const elapsed = seconds < 60 ? `${Math.floor(seconds)}s` : duration(seconds);
  telemetryView.history.textContent = samples
    ? `Average over ${elapsed} (${samples} sample${samples === 1 ? "" : "s"}) · CPU ${pct(means.cpu)} · Memory ${pct(means.mem)} · GPU ${pct(means.gpu)} · Network in ${formatBytes(means.rx, "/s")}, out ${formatBytes(means.tx, "/s")} · Disk read ${formatBytes(means.rd, "/s")}, write ${formatBytes(means.wr, "/s")}`
    : "";
  scope?.render(charts, charts.map((c: { key: string }) => defined(document.querySelector<HTMLElement>(`.scope-row[data-chart="${c.key}"]`))));
}

const GROUPINGS = ["none", "repo", "backend", "profile", "state"] as const;
const SORTS = ["state", "created", "oldest", "name", "rate"] as const;
type GroupBy = (typeof GROUPINGS)[number];
type SortBy = (typeof SORTS)[number];
const stored = <T extends string>(key: string, allowed: readonly T[]): T => (allowed.find((a) => a === storeGet(key)) ?? allowed[0]) as T;

const view = $<HTMLSelectElement>("fleet-view");
let activeView = "";

function changeView(profile: string) {
  if (bulking) { view.value = activeView; setStatus("bulk-status", "a bulk action is already running; wait for it to finish", "bad"); return; }
  activeView = profile;
  view.value = profile;
  visibleMemo = null;
  stateFilter = null;
  collapsed.clear();
  checked.clear();
  lastTicked = null;
  bulkRetry = undefined;
  hideWall();
  if (selected) deselect();
  $("machine").scrollTop = 0;
  $("dashboard").replaceChildren();
  setFilter("");
}

let fleetQuery = "";
let stateFilter: Lamp | null = null;
let groupBy = stored(GROUP_KEY, GROUPINGS);
let sortBy = stored(SORT_KEY, SORTS);
/** Group names folded shut, and machines ticked for a bulk action. */
const collapsed = new Set<string>();
const checked = new Set<string>();
let activity: Activity;

// Trailing slashes name no segment: "org/repo/" shows "repo", never the empty pop "".
const shortName = (i: Item) => i.name || (i.repo ? (i.repo.split("/").filter(Boolean).pop() ?? i.repo) : i.id);
const hubOf = (i: Item) => (i.host ? `${i.backend} ${i.host}` : i.backend);
const lampRank = (i: Item) => LAMP_ORDER.indexOf(lampOf(i.machine));
/** Case-fold for matching: lone surrogates clean to U+FFFD first, like stored text (`truncateUtf8`
 * on the server), NFC (so NFD input matches NFC fields), full folding via upper+lower
 * (ß folds to ss; the round runs twice so capital ẞ folds to ss too), and final sigma to σ.
 * İ still folds to i̇, so ASCII "i" does not match it. Invisible format characters
 * (zero-width space/joiners, bidi marks, word joiner, soft hyphen, variation selectors, BOM:
 * none removed by `trim()` mid-string) are dropped on both sides like the server log fold.
 * Kept in step with `src/log-search.ts`. */
const fold = (s: string): string => s.toWellFormed().normalize("NFC").replace(/(?:[\u00ad\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]|[\ufe00-\ufe0f])/gu, "").toUpperCase().toLowerCase().toUpperCase().toLowerCase().replaceAll("ς", "σ");

/** Folded search fields per item, keyed by the item object: `items` is replaced wholesale on
 * each poll and never mutated in place, so identity is a sound memo key. Folding is
 * normalize+upper+lower per field; one render folds every field several times over
 * (queried, visibleItems, chips) and pays it again on every 15 s poll. */
const foldedFields = new WeakMap<Item, (string | null)[]>();
function foldFields(i: Item): (string | null)[] {
  let hit = foldedFields.get(i);
  if (!hit) {
    hit = [i.name, ...(i.labels ?? []), i.repo, i.profile, i.backend, i.branch, i.machine, i.host, i.id, i.gauntlet_version].map((f) => (f === null || f === undefined ? null : fold(f)));
    foldedFields.set(i, hit);
  }
  return hit;
}

/** The text filter alone: a case-insensitive substring over the fields a row shows. The
 * profile scope folds NFC like every other profile identity here (`groupOf`, the custom-profile
 * match below): one machine reporting NFD and another NFC — a macOS-written sortie config — is
 * one profile, so the view option (NFC, built in `refreshFleet`) scopes both spellings instead
 * of hiding the NFD fleet behind an identical-looking twin option. */
function queried(): Item[] {
  const q = fold(fleetQuery.trim());
  const scope = view.value ? items.filter((i) => i.profile.normalize("NFC") === view.value.normalize("NFC")) : items;
  return q ? scope.filter((i) => foldFields(i).some((f) => f?.includes(q))) : scope;
}

const SORTERS: Record<SortBy, (a: Item, b: Item) => number> = {
  // By instant, not by string: offsets and fractional seconds make lexicographic order differ
  // from chronological order (for example, `12:21:15.500Z` sorts before `12:21:15Z` as text).
  created: (a, b) => compareCreated(a.created, b.created, true),
  oldest: (a, b) => compareCreated(a.created, b.created),
  name: (a, b) => natural(shortName(a), shortName(b)),
  state: (a, b) => lampRank(a) - lampRank(b) || SORTERS.created(a, b),
  rate: (a, b) => (tokRate(b.id) ?? -1) - (tokRate(a.id) ?? -1) || SORTERS.created(a, b),
};

/** The filtered and sorted fleet, memoized on its inputs: one render asks several times
 * (list, topology, bulk bar, dashboard), and each ask re-sorted O(n log n) and re-folded
 * the query. `items` is replaced wholesale per poll; `runs` is replaced wholesale per
 * gauntlet poll (visibleItems reads rates only under the rate sorter, so the memo keys on
 * `runs` only there); query, chip, sort and the profile view (`queried()` scopes by it,
 * and the Clear-filters remedy resets it without going through `changeView`) are the
 * remaining inputs. */
let visibleMemo: { items: Item[]; runs: typeof runs; q: string; state: Lamp | null; sort: SortBy; view: string; out: Item[] } | null = null;
function visibleItems(): Item[] {
  const keyRuns = sortBy === "rate" ? runs : null;
  if (visibleMemo && visibleMemo.items === items && visibleMemo.q === fleetQuery && visibleMemo.state === stateFilter && visibleMemo.sort === sortBy && visibleMemo.view === view.value && (sortBy !== "rate" || visibleMemo.runs === keyRuns)) return visibleMemo.out;
  const out = queried()
    .filter((i) => !stateFilter || lampOf(i.machine) === stateFilter)
    .sort((a, b) => SORTERS[sortBy](a, b) || natural(a.id, b.id));
  visibleMemo = { items, runs: keyRuns as typeof runs, q: fleetQuery, state: stateFilter, sort: sortBy, view: view.value, out };
  return out;
}

function groupOf(i: Item): string {
  // NFC-folded: one group per repo/host regardless of the spelling each machine reported.
  // The returned value is the group heading and the `collapsed` key, never a path to open.
  switch (groupBy) {
    case "repo":
      return (i.repo ?? "no repo").normalize("NFC");
    case "backend":
      return hubOf(i).normalize("NFC");
    case "profile":
      return i.profile.normalize("NFC");
    case "state":
      return LAMP_NAME[lampOf(i.machine)];
    default:
      return "";
  }
}

/** Bumped per poll: a slow earlier `sessions`/`gauntlet` answer must not overwrite a newer one once it lands. */
let fleetGen = 0;
let gauntletGen = 0;
/** Set when boot's meta fetch fails: the startup-failed line owns #fleet-count, so fleet polls stop writing it. */
let bootFailed = false;

/** Fleet size and version; meta and the first fleet read land in either order, so each calls it. */
function showFleetCount() {
  if (fleetLoaded && !bootFailed) $("fleet-count").textContent = `${items.length} machine${items.length === 1 ? "" : "s"}${meta ? ` · v${meta.version}` : ""}`;
}

async function refreshFleet(withStats = false) {
  const gen = ++fleetGen;
  let was: Item | undefined;
  try {
    const body = await api<{ items: Item[] }>("sessions");
    // A missing/non-array `items` is a protocol failure, not an empty fleet:
    // `?? []` here would blank `items`, prune checked/submits/collapsed state
    // below, and announce "0 machines" for a server that answered garbage.
    if (!Array.isArray(body.items)) throw new ApiError("sessions: response has no items array", "protocol");
    const fresh = body.items;
    if (gen !== fleetGen) return;
    was = current(); // read as the answer lands: the pick may have moved since the request
    items = fresh;
    // NFC-folded (see `queried`): one option per profile, not per spelling.
    const active = view.value.normalize("NFC");
    const profiles = new Set(items.map((i) => i.profile.normalize("NFC")));
    if (active) profiles.add(active);
    view.replaceChildren(new Option("All profiles", ""), ...[...profiles].sort(natural).map((name) => new Option(name, name)));
    view.value = active;
    fleetLoaded = true;
    fleetFailed = false;
    $("sync-time").textContent = `Updated ${dateOf(serverClock.now(browserClocks.wall(), browserClocks.mono()))?.toLocaleTimeString() ?? na}`;
  } catch (e) {
    if (gen !== fleetGen) return;
    // A boot failure stops the polls that would retry, so the list must stop
    // claiming it is still reading: say so and name the reload. A live poll
    // keeps retrying on its own, so "Reading…" there means in-flight.
    fleetFailed = bootFailed || !fleetLoaded;
    $("sync-time").textContent = "Refresh failed";
    if (fleetFailed) renderFleet();
    if (!bootFailed) $("fleet-count").textContent = e instanceof ApiError && e.kind === "auth" ? e.message : `fleet unavailable: ${errMessage(e)} (retrying automatically)`;
    return;
  }
  showFleetCount();
  // One id set per poll: membership per checked id was O(checked x fleet) on every 15 s poll.
  const present = new Set(items.map((i) => i.id));
  // A failed release keeps its submit key for the retry; once the machine leaves
  // the fleet there is nothing left to retry, so its entry goes with it. Pull
  // scopes are bare ids and kill scopes are `kill:<id>` (see `submitKey` calls).
  for (const kept of [checked, releaseSubmits, updateSubmits]) for (const id of kept.keys()) if (!present.has(id)) kept.delete(id);
  for (const scope of pullSubmits.keys()) if (!present.has(scope.startsWith("kill:") ? scope.slice(5) : scope)) pullSubmits.delete(scope);
  // Collapsed groups are panel state, not fleet state: drop names no current group produces,
  // or the set only grows across groupBy switches and repo renames for the page life.
  if (collapsed.size) {
    const groupsNow = new Set(items.map(groupOf));
    for (const name of collapsed) if (!groupsNow.has(name)) collapsed.delete(name);
  }
  activity.update(items.map((i) => ({ id: i.id, name: shortName(i), machine: i.machine })));
  if (selected && !current()) {
    deselect();
    // The machine vanished mid-watch (released elsewhere, pruned, or a failed poll that dropped it):
    // say so where the detail was, instead of silently landing on the summary.
    const name = was ? shortName(was) : "That machine";
    activity.toast(`${name} is no longer in the fleet`);
    $("machine-hint").textContent = `${name} left the fleet.`;
  }
  renderFleet();
  if (selected) {
    renderFacts(lastStatus);
    // The run's state was read for the old machine state: a stopped machine must not keep "Run running".
    if (was?.id === selected && was.machine !== current()?.machine) readStatus(selected);
  }
  if (withStats) await refreshGauntlet();
}

let lastTicked: string | null = null;

function fleetRow(i: Item): HTMLLIElement {
  const lamp = lampOf(i.machine);
  const rate = tokRate(i.id);
  const box = el("input", { type: "checkbox", checked: checked.has(i.id) });
  box.setAttribute("aria-label", `Select ${shortName(i)} ${i.id}`);
  // Shift-click ticks or unticks every row from the last clicked one to this one.
  box.addEventListener("click", (e) => {
    const shown = Array.from($("fleet").querySelectorAll<HTMLElement>(".pick"), (x) => defined(x.dataset.id));
    const from = shown.indexOf(lastTicked ?? "");
    const to = shown.indexOf(i.id);
    const range = e.shiftKey && from >= 0 ? shown.slice(Math.min(from, to), Math.max(from, to) + 1) : [i.id];
    for (const id of range) {
      if (box.checked) checked.add(id);
      else checked.delete(id);
    }
    lastTicked = i.id;
    if (range.length > 1) renderFleet();
    else syncBulk();
  });
  const b = el("button", { type: "button", className: "pick" });
  b.setAttribute("aria-label", `${shortName(i)}, ${i.id}, ${i.machine}, ${i.profile}, ${hubOf(i)}, started ${age(i.created)}${i.branch ? `, branch ${i.branch}` : ""}${i.labels?.length ? `, labels ${i.labels.join(", ")}` : ""}${i.id === selected ? ", currently selected" : ""}`);
  // No title on the pick button: it duplicated the aria-label on hover (WCAG 4.1.2),
  // like the End button; the clipped-spans tooltip below stays on non-interactive text.
  b.dataset.id = i.id;
  b.dataset.focusKey = `pick:${i.id}`;
  if (i.id === selected) b.setAttribute("aria-current", "true");
  const state = el("span", { className: "visually-hidden" }, ` (${i.machine})`);
  // A clipped .repo/.profile/.rate span hid more than the row tooltip (hover-only,
  // unreachable by touch/keyboard): the full line rides `title` on the clipped
  // element itself, like the resources row label (resources.ts).
  const repoSpan = el("span", { className: "repo" }, shortName(i));
  repoSpan.title = shortName(i);
  const rateSpan = el("span", { className: `rate ${lamp}${lamp === "running" && rate !== null ? " live" : ""}` }, lamp !== "running" ? i.machine :
      rate !== null ? `${tok(rate)} tok/s` : i.profile === "gauntlet" ? na : i.id);
  if (lamp !== "running") rateSpan.title = i.machine;
  else if (rate === null && i.profile !== "gauntlet") rateSpan.title = i.id;
  const profileParts = [i.name && i.repo ? i.repo : "", i.profile, hubOf(i), i.branch ?? ""].filter(Boolean).join(" · ");
  const profileSpan = el("span", { className: "profile" }, profileParts);
  profileSpan.title = profileSpan.textContent ?? "";
  b.append(state,
    el("span", { className: `lamp ${lamp}`, "aria-hidden": "true" }),
    repoSpan,
    rateSpan,
    profileSpan,
    el("span", { className: "age" }, since(i.created)),
  );
  b.addEventListener("click", (e) => select(i.id, e.detail === 0));
  return el("li", { className: "row" }, box, b);
}

function emptyFleetText() {
  if (fleetLoaded) return "sortie ls returned no machines. Launch one to start.";
  if (bootFailed) return "Could not read the fleet because startup failed. Press Retry in the header or reload the page.";
  return fleetFailed ? "Could not read the fleet. Retrying automatically…" : "Reading the fleet…";
}

function renderFleet() {
  const all = queried();
  // One pass counts every chip: filtering per chip is O(chips x fleet) on each keystroke and poll.
  const lampCounts = new Map<string, number>();
  for (const i of all) lampCounts.set(lampOf(i.machine), (lampCounts.get(lampOf(i.machine)) ?? 0) + 1);
  for (const chip of $("state-chips").querySelectorAll<HTMLButtonElement>("button")) {
    defined(chip.querySelector(".n")).textContent = String(lampCounts.get(chip.dataset.lamp ?? "") ?? 0);
    chip.setAttribute("aria-pressed", String(chip.dataset.lamp === stateFilter));
  }
  const shown = visibleItems();
  $("visible-count").textContent = fleetLoaded ? String(shown.length) : "";
  const rows: HTMLElement[] = [];
  if (groupBy === "none") rows.push(...shown.map(fleetRow));
  else {
    const byGroup = new Map<string, Item[]>();
    for (const i of shown) {
      const name = groupOf(i);
      const ms = byGroup.get(name);
      if (ms) ms.push(i);
      else byGroup.set(name, [i]);
    }
    const names = [...byGroup.keys()].sort((a, b) => (groupBy === "state" ? LAMP_ORDER.findIndex((l) => LAMP_NAME[l] === a) - LAMP_ORDER.findIndex((l) => LAMP_NAME[l] === b) : natural(a, b)));
    for (const name of names) {
      const ms = byGroup.get(name) ?? [];
      const failed = ms.filter((i) => lampOf(i.machine) === "failed").length;
      const groupName = el("span", { className: "group-name" }, name);
      groupName.title = name;
      const head = el("button", { type: "button", className: "group-head" }, el("span", { className: "visually-hidden" }, collapsed.has(name) ? "Collapsed: " : "Expanded: "), groupName, el("span", { className: "count" }, String(ms.length)), ...(failed && groupBy !== "state" ? [el("span", { className: "bad" }, `${failed} failed`)] : []));
      head.dataset.group = name;
      head.setAttribute("aria-expanded", String(!collapsed.has(name)));
      head.addEventListener("click", () => {
        if (!collapsed.delete(name)) collapsed.add(name);
        renderFleet();
      });
      rows.push(el("li", { className: "group" }, head));
      if (!collapsed.has(name)) rows.push(...ms.map(fleetRow));
    }
  }
  // Restore keyboard focus after each list rebuild, including the per-machine checkbox.
  const focusEl = document.activeElement instanceof HTMLElement && $("fleet").contains(document.activeElement) ? document.activeElement : null;
  const focusIsCheckbox = focusEl?.getAttribute("type") === "checkbox";
  const focusId = focusEl?.closest<HTMLElement>("[data-id]")?.dataset.id ?? (focusIsCheckbox ? focusEl?.parentElement?.querySelector<HTMLElement>(".pick")?.dataset.id : undefined);
  const focusGroup = focusEl?.classList.contains("group-head") ? focusEl.dataset.group : undefined;
  const emptyNote = el("li", { className: "fleet-empty" }, items.length ? "No machines match the filter or state." : emptyFleetText());
  if (fleetLoaded && !items.length) {
    const launchBtn = el("button", { type: "button", className: "mini" }, "Launch a machine");
    launchBtn.addEventListener("click", () => void guard(openLaunch(), "action-status"));
    emptyNote.append(" ", launchBtn);
  }
  $("fleet-scope").hidden = !(fleetQuery || view.value || stateFilter);
  $("filter-count").textContent = `${shown.length} of ${items.length} machines${stateFilter ? ` · ${LAMP_NAME[stateFilter]}` : ""}`;
  $("fleet").replaceChildren(...(rows.length ? rows : [emptyNote]));
  const restore = focusId ? $("fleet").querySelector<HTMLElement>(`.pick[data-id="${CSS.escape(focusId)}"]`) : undefined;
  if (restore) (focusIsCheckbox ? restore.parentElement?.querySelector<HTMLInputElement>('input[type="checkbox"]') : restore)?.focus();
  else if (focusGroup !== undefined) [...$("fleet").querySelectorAll<HTMLElement>(".group-head")].find((h) => h.dataset.group === focusGroup)?.focus();
  syncBulk();
  // Announce only when the count changed (polls rebuild every 2 s; re-setting identical text
  // would re-announce the same count forever) and only while the filter holds focus.
  if (document.activeElement === $("fleet-filter")) {
    const countText = shown.length === items.length ? `${items.length} machine${items.length === 1 ? "" : "s"} shown` : `Showing ${shown.length} of ${items.length} machines`;
    const live = $("fleet-live");
    if (live.textContent !== countText) live.textContent = countText;
  }
  drawTopology();
  renderDashboard();
}

function setFilter(text: string) {
  const filter = $<HTMLInputElement>("fleet-filter");
  filter.value = fleetQuery = text;
  renderFleet();
}
// The desktops wall is painted on the first dashboard, but its streams connect only on
// "Show desktops": keep its code (and the desktop lazy-load it drives) out of the entry
// chunk, which every visit parses before first paint. `hideWall` stays a synchronous
// no-op until the chunk lands (there is nothing to stop before it does), and a failed
// chunk load is named in the card placeholder in place of the wall, never silent.
type WallModule = typeof import("./wall.ts");
type WallDeps = Parameters<WallModule["wallCard"]>[0];
let wallPromise: Promise<WallModule> | null = null;
let wallMod: WallModule | null = null;
function wallModule(): Promise<WallModule> {
  wallPromise ??= import("./wall.ts").then((mod) => {
    wallMod = mod;
    return mod;
  }).catch((e: unknown) => {
    wallPromise = null;
    throw e;
  });
  return wallPromise;
}
function hideWall() {
  wallMod?.hideWall();
}
async function wallCardDeps(): Promise<HTMLElement> {
  const deps: WallDeps = { checked, items: () => items, visibleItems, shortName, select, openDesktop, showDesktopLazy };
  try {
    const mod = await wallModule();
    return mod.wallCard(deps);
  } catch (e) {
    console.warn("sortie-manager: desktops wall import failed", e);
    const card = dashCard("Desktops", el("p", { className: "hint" }, "Could not load the desktops wall, so nothing connected. Reload the page, then try again."));
    card.classList.add("wide");
    return card;
  }
}
let stopWorkload = () => {};

/** The dashboard chunk is painted on every fleet poll while visible, so the module is imported once and reused; a failed load clears the cache so the next poll retries instead of replaying the rejection. */
let insightsPromise: Promise<typeof import("./insights.ts")> | null = null;
function insightsModule(): Promise<typeof import("./insights.ts")> {
  insightsPromise ??= import("./insights.ts").catch((e: unknown) => {
    insightsPromise = null;
    throw e;
  });
  return insightsPromise;
}

function renderDashboard() {
  const box = $("dashboard");
  const scoped = (view.value && view.value !== "gauntlet") || fleetQuery.trim() || stateFilter;
  $("fleet-stats").hidden = Boolean(scoped) || selected !== null;
  if (!selected) $("machine-title").textContent = view.value ? `${view.value} overview` : NO_PICK_TITLE;
  box.hidden = selected !== null || items.length === 0;
  if (box.hidden || !view.value) stopWorkload();
  if (box.hidden) return hideWall();
  return guard(insightsModule().then(paintDashboard), "action-status");
}

function emptyDashboard(): HTMLElement {
  const clear = el("button", { type: "button", className: "mini" }, "Clear filters");
  clear.addEventListener("click", clearFilters);
  return el("p", { className: "hint" }, "No machines match the current filter, profile view or state. ", clear);
}

function clearFilters() {
  if (bulking) {
    setStatus("bulk-status", "a bulk action is already running; wait for it to finish", "bad");
    return;
  }
  stateFilter = null;
  activeView = view.value = "";
  setFilter("");
  $<HTMLInputElement>("fleet-filter").focus();
}

async function paintDashboard({ overview }: typeof import("./insights.ts")) {
  const box = $("dashboard");
  if (box.hidden) return;
  // `stopSampling` is owned by `profile-views.ts`, already in this chunk's graph:
  // bind it from its owner directly (cached, so stopping stays synchronous)
  // instead of through an `insights.ts` re-export facade.
  // A failed load leaves `stopWorkload` a no-op: name it, or a dashboard paint
  // that cannot stop the workload sampler reads as a healthy stop when the
  // sampler keeps polling after the dashboard hides (a transitory chunk error
  // was indistinguishable from an intentional no-op, unlike every sibling lazy
  // import in this file, which names its failure).
  void import("./profile-views.ts").then(({ stopSampling }) => { stopWorkload = stopSampling; }).catch((e: unknown) => {
    console.warn("sortie-manager: profile-views import failed, workload sampler stop unavailable", e);
  });
  const dashFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const shown = visibleItems();
  if (!shown.length) stopWorkload();
  // Paint the dashboard without awaiting the semi-optional wall chunk: the
  // insights cards are first paint, the wall rides after (its deps resolve
  // from a low modulepreload, so the hop costs no extra round trip once the
  // preload lands; a cold or failed fetch must not blank the dashboard).
  // The wall appends itself when it resolves, guarded by the same hidden
  // check: a paint superseded while it loaded must not append to a dashboard
  // a newer paint replaced (replaceChildren below would drop it, but the
  // wall card is a singleton — see wallCardDeps — so dropping it here would
  // orphan the card from every later paint). hideWall() on hide covers a
  // wall that landed and then hides.
  box.replaceChildren(...(shown.length ? overview(shown, {
    view: view.value, now: serverClock.now(browserClocks.wall(), browserClocks.mono()), duration, since,
    setFilter, select, shortName, hubOf, runs, tokRate, tok, sorters: SORTERS, changeView, api, interval: meta?.intervalS ?? 2,
    nowMs: () => serverClock.now(browserClocks.wall(), browserClocks.mono()),
    monoMs: browserClocks.mono,
    timers: browserTimers,
  }) : [emptyDashboard()]));

  refocus(dashFocus, box);
  void wallCardDeps().then((wall) => {
    if (box.hidden) {
      hideWall();
      return;
    }
    box.append(wall);
  });
}

/** True while a bulk action runs: a second click (or a second verb during the first) must not re-run updates/releases on the same fleet. */
type BulkVerb = "pull" | "release" | "check" | "update";
let bulking = false;
/** True while a single-machine pull/release runs: a second click must not stack a second pull or release (bulk already guards). */
let acting = false;
function setActing(on: boolean) {
  acting = on;
  for (const b of document.querySelectorAll<HTMLButtonElement>('[data-act="pull"], [data-act="release"]')) setBusy(b, on);
}
function setBusy(b: HTMLButtonElement, on: boolean) {
  b.disabled = on;
  b.setAttribute("aria-busy", String(on));
}
let bulkCancel: AbortController | undefined;
let bulkRetry: { verb: BulkVerb; targets: Item[] } | undefined;

function bulkTargets(verb: BulkVerb, retry?: Item[]) {
  const previous = retry && new Map(retry.map((i) => [i.id, i.created]));
  return items.filter((i) => (previous ? previous.get(i.id) === i.created : checked.has(i.id)) &&
    (verb === "release" || (i.profile === "gauntlet" && (verb === "pull" || i.machine === "running"))));
}

function syncBulk() {
  view.disabled = bulking;
  const shown = visibleItems();
  const all = $<HTMLInputElement>("check-all");
  let visibleChecked = 0;
  for (const i of shown) if (checked.has(i.id)) visibleChecked++;
  all.checked = shown.length > 0 && visibleChecked === shown.length;
  all.indeterminate = visibleChecked > 0 && !all.checked;
  $("bulk").classList.toggle("has-selection", checked.size > 0);
  // A cancelled confirm names a button that an empty selection hides.
  if (!checked.size && /^\w+ cancelled/.test($("bulk-status").textContent)) setStatus("bulk-status", "");
  const hiddenChecked = checked.size - visibleChecked;
  const selection = `${visibleChecked} of ${shown.length} visible selected${hiddenChecked ? `, plus ${hiddenChecked} hidden` : ""}`;
  $("bulk-count").textContent = checked.size ? selection : "Select all visible";
  // The wrapping label's text is the accessible name, so the count rides on it:
  // a screen reader landing on the box otherwise hears only "mixed" with no
  // number and no total (WCAG 4.1.2). `indeterminate` already voices "mixed".
  all.setAttribute("aria-label", checked.size ? `Select all visible machines, ${selection}` : "Select all visible machines");
  const ticked = items.filter((i) => checked.has(i.id));
  const gauntlet = ticked.filter((i) => i.profile === "gauntlet");
  const runningGauntlet = gauntlet.filter((i) => i.machine === "running");
  const pull = $<HTMLButtonElement>("bulk-pull");
  const check = $<HTMLButtonElement>("bulk-check");
  const update = $<HTMLButtonElement>("bulk-update");
  const release = $<HTMLButtonElement>("bulk-release");
  // `aria-disabled`, not `disabled`: bulk-hint explains why each gate is shut, and a
  // natively disabled button leaves the tab order so that reason is unreachable (WCAG 2.1.1).
  // bulk() re-checks `bulking` and bulkOnce() re-checks targets, so inertness holds without `disabled`.
  for (const [btn, off] of [[pull, bulking || gauntlet.length === 0], [check, bulking || runningGauntlet.length === 0], [update, bulking || runningGauntlet.length === 0], [release, bulking || ticked.length === 0]] as const) {
    btn.setAttribute("aria-disabled", String(off));
  }
  $<HTMLButtonElement>("bulk-cancel").disabled = !bulkCancel || bulkCancel.signal.aborted;
  const retry = $<HTMLButtonElement>("bulk-retry");
  retry.hidden = !bulkRetry;
  retry.disabled = bulking || !bulkRetry || bulkTargets(bulkRetry.verb, bulkRetry.targets).length === 0;
  // Only selected machines expose the bulk buttons. The dynamic gate reason goes
  // in the aria-describedby hint (read by AT + touch), never `title` alone
  // (WCAG 3.3.1); mouse hover gets the same hint text. Gate reasons also live in
  // #bulk-status when a button is activated while gated (bulkOnce names the
  // missing selection there).
  const wait = bulking ? "Wait for the running bulk action to finish." : "";
  const needsRunning = runningGauntlet.length ? "" : "Check and Update need a ticked, running gauntlet machine.";
  const pullReason = wait || (gauntlet.length ? "" : ticked.length ? "Pull needs a ticked gauntlet machine." : "Tick machines first, then Pull.");
  const releaseReason = wait || (ticked.length ? "" : "Tick machines first, then Release.");
  // Name the exact missing step in the hint itself while gated, so a screen-reader
  // user who lands on an aria-disabled button hears its reason without activating it.
  // A shared reason (one bulk action running) is said once.
  const dynamic = [...new Set([wait, needsRunning, pullReason, releaseReason])].filter(Boolean).join(" ");
  $("bulk-hint").textContent = `Pull, Check and Update need gauntlet machines (Check/Update also need them running); Release works on any ticked machine.${dynamic ? ` ${dynamic}` : ""}`;
}

/** Pulls, releases, checks or updates every ticked machine, a few at a time, and reports each failure by machine. */
const BULK_BTN: Record<string, string> = { pull: "bulk-pull", release: "bulk-release", check: "bulk-check", update: "bulk-update" };

async function bulk(verb: BulkVerb, retry?: Item[]) {
  if (bulking) {
    // A second bulk click during a run must say why nothing happened, not just return:
    // the first line clears any stale success from the previous run so the busy
    // reason below is the line the user reads, not a leftover outcome.
    setStatus("bulk-status", "");
    setStatus("bulk-status", "a bulk action is already running; wait for it to finish", "bad");
    return;
  }
  bulking = true;
  syncBulk(); // aria-disables the sibling bulk buttons for the run; bulk() re-checks `bulking`, so a second click says why instead of queuing
  const btn = $(defined(BULK_BTN[verb]));
  btn.setAttribute("aria-busy", "true");
  btn.setAttribute("aria-disabled", "true");
  // finally below clears the guard on every exit, including a cancelled confirm.
  try { await bulkOnce(verb, retry); } catch (e) {
    setStatus("bulk-status", `Could not complete the bulk action: ${errMessage(e)}. Tick the machines again and retry.`, "bad");
  } finally {
    bulkCancel = undefined;
    bulking = false;
    btn.removeAttribute("aria-busy");
    syncBulk();
  }
}

async function bulkOnce(verb: BulkVerb, retry?: Item[]) {
  const targets = bulkTargets(verb, retry);
  if (!targets.length) {
    setStatus("bulk-status", verb === "release" ? "Select at least one machine to release" : verb === "pull" ? "Select a gauntlet machine to pull work from" : "Select a running gauntlet machine", "bad");
    return;
  }
  if (verb === "release" && !(await ask(`Release ${targets.length} machine${targets.length === 1 ? "" : "s"}?`, `This stops each run, releases the machine and deletes its deploy key. Work you have not pulled is lost. Sessions: ${targets.map((i) => i.id).join(", ")}.`, "Release", true))) { setStatus("bulk-status", `Release cancelled. ${targets.length} machine${targets.length === 1 ? " keeps" : "s keep"} running. Press Release to release ${targets.length === 1 ? "it" : "them"}.`); return; }
  if (verb === "update" && !(await ask(`Update gauntlet and microagent on ${targets.length} machine${targets.length === 1 ? "" : "s"}?`, "Each machine installs the latest verified release of both. A running gauntlet loop reloads the new binary at its next review boundary.", "Update"))) { setStatus("bulk-status", `Update cancelled. Nothing sent to ${targets.length} machine${targets.length === 1 ? "" : "s"}. Press Update to install the latest gauntlet and microagent.`); return; }
  // Import before asking would fail atomically; after the confirm, a failed chunk
  // must still name itself, or the generic catch below reads as a fleet failure.
  let runBulk: typeof import("./bulk.ts")["runBulk"];
  try {
    ({ runBulk } = await import("./bulk.ts"));
  } catch (e) {
    setStatus("bulk-status", `The bulk actions failed to load: ${errMessage(e)}. Reload the page and try again.`, "bad");
    return;
  }
  const [doing, did] = { pull: ["pulling", "Pulled"], release: ["releasing", "Released"], check: ["checking", "Checked"], update: ["updating", "Updated"] }[verb];
  let done = 0;
  let behind = 0;
  const behindNames: string[] = [];
  const doneNames: string[] = [];
  const currentNames: string[] = [];
  const failed: string[] = [];
  bulkRetry = undefined;
  const cancel = new AbortController();
  bulkCancel = cancel;
  syncBulk();
  const meter = $<HTMLProgressElement>("bulk-progress");
  meter.max = targets.length;
  meter.setAttribute("aria-valuemax", String(targets.length));
  meter.hidden = false;
  const progress = () => {
    meter.value = done + failed.length;
    // Native <progress> semantics are enough (WCAG 4.1.2); valuetext mirrors the
    // status line so AT that reads only the bar hears "3 of 12", not a bare percent.
    meter.setAttribute("aria-valuenow", String(meter.value));
    meter.setAttribute("aria-valuetext", `${meter.value} of ${targets.length}`);
    setStatus("bulk-status", `${cancel.signal.aborted ? "Stopping after active requests" : doing}: ${meter.value} of ${targets.length}`);
  };
  cancel.signal.addEventListener("abort", progress, { once: true });
  progress();
  const result = await runBulk(targets, BULK_PARALLEL, cancel.signal, async (i) => {
    try {
      if (verb === "check" || verb === "update") {
        const updPayload = JSON.stringify({ mode: verb });
        const headers = verb === "update" ? { "idempotency-key": submitKey(updateSubmits, i.id, updPayload) } : undefined;
        const r = await api<{ ok: boolean; output: string }>(`sessions/${encodeURIComponent(i.id)}/components`, { method: "POST", ...(headers ? { headers } : {}), body: updPayload });
        if (verb === "update" && r.ok) clearSubmitKey(updateSubmits, i.id);
        if (!r.ok) throw new Error(r.output.split("\n").at(-1) || "update command failed");
        // Both tools print "New release: <tag> (running <version>)" when they are behind.
        if (r.output.includes("New release:")) { behind++; behindNames.push(shortName(i)); } else if (verb === "check") currentNames.push(shortName(i));
      } else if (verb === "release") {
        const relPayload = "{}";
        await api(`sessions/${encodeURIComponent(i.id)}/release`, { method: "POST", headers: { "idempotency-key": submitKey(releaseSubmits, i.id, relPayload) }, body: relPayload });
        clearSubmitKey(releaseSubmits, i.id);
      } else if (verb === "pull") {
        const pullPayload = "{}";
        await api(`sessions/${encodeURIComponent(i.id)}/pull`, { method: "POST", headers: { "idempotency-key": submitKey(pullSubmits, i.id, pullPayload) }, body: pullPayload });
        clearSubmitKey(pullSubmits, i.id);
      } else await api(`sessions/${encodeURIComponent(i.id)}/${verb}`, { method: "POST", body: "{}" });
      done++;
      if (verb === "update") doneNames.push(shortName(i));
      if (verb === "release") checked.delete(i.id);
    } catch (e) {
      // A lost response keeps its submit key (see releaseSubmitKey): the bulk
      // Retry button replays that machine instead of re-running its action.
      if (verb === "update") releaseSubmitKey(updateSubmits, i.id, e);
      else if (verb === "release") releaseSubmitKey(releaseSubmits, i.id, e);
      else if (verb === "pull") releaseSubmitKey(pullSubmits, i.id, e);
      failed.push(`${shortName(i)} ${i.id}: ${errMessage(e)}`);
      throw e;
    } finally {
      progress();
    }
  });
  bulkCancel = undefined;
  bulkRetry = result.failed.length ? { verb, targets: result.failed } : undefined;
  syncBulk();
  const more = failed.length - BULK_FAILURES_SHOWN;
  const found = verb === "check" ? `${behind ? `, ${behind} with an update available: ${behindNames.join(", ")}` : ""}${currentNames.length ? `, ${currentNames.length} up to date: ${currentNames.join(", ")}` : ""}` : verb === "update" ? ` Updated: ${doneNames.join(", ") || "none"}` : "";
  setStatus("bulk-status", `${did} ${done} of ${targets.length}${found}${result.skipped ? `. Cancelled with ${result.skipped} not started` : ""}${failed.length ? `. ${failed.length} failed: ${failed.slice(0, BULK_FAILURES_SHOWN).join("; ")}${more > 0 ? `; and ${more} more` : ""}` : ""}`, failed.length ? "bad" : "good");
  await refreshFleet();
}

function tokRate(id: string): number | null {
  const r = runs[id];
  return r && !("error" in r) ? (r.live ?? r.tokPerS) : null;
}

/** Token counts/rates: the shared compact formatter in `bytes.ts` (`formatCount`). */
const tok = formatCount;

/** "X ok, Y failed, …" omits zero counts. */
function outcomes(s: { ok: number; failed: number; timeouts: number; skipped: number; other: number }): string {
  const parts = [["ok", s.ok], ["failed", s.failed], ["timed out", s.timeouts], ["skipped", s.skipped], ["other", s.other]] as const;
  return keepItems(parts.filter(([, n]) => n > 0).map(([label, n]) => `${n} ${label}`).join(", "));
}

async function refreshGauntlet() {
  const ids = items.filter((i) => i.profile === "gauntlet" && i.machine === "running").map((i) => i.id);
  const gen = ++gauntletGen;
  const box = $("totals");
  if (!ids.length) {
    setStatus("totals-note", "");
    box.hidden = true; // no gauntlet runs: nothing to total
    runs = {}; // a machine whose gauntlet stopped must not keep showing its last stats
    agentTraces = {};
    renderRunCard();
    return;
  }
  let r: { traces: Record<string, AgentTelemetry>; machines: Record<string, Run | { error: string }>; fleet: FleetStats & { live: number | null } };
  try {
    r = await api(`gauntlet?ids=${ids.join(",")}`);
  } catch (e) {
    if (gen !== gauntletGen) return;
    setStatus("totals-note", `Could not read gauntlet stats: ${errMessage(e)}. They retry automatically on the next fleet refresh; if this persists, check the manager logs.`, "bad");
    return;
  }
  if (gen !== gauntletGen) return;
  runs = r.machines;
  agentTraces = r.traces;
  const f = r.fleet;
  box.hidden = !f.machines; // no machine answered: the note says so, and zeros would read as measured
  $("totals-rate").textContent = tok(f.live ?? f.tokPerS);
  const failedMachines = ids.filter((x) => "error" in (runs[x] ?? { error: "" }));
  const note = failedMachines.length ? `${failedMachines.length} of ${ids.length} machines gave no journal stats; totals cover ${f.machines}` : `${f.machines} machine${f.machines === 1 ? "" : "s"}; ${f.live === null ? "rate counts reviews that finished in the last 10 minutes" : "live rate from gauntlet's token counters"}`;
  setStatus("totals-note", `${note}${f.truncated ? "; a long journal counts only its newest reviews" : ""}`, failedMachines.length ? "bad" : "");
  $("totals-list").replaceChildren(
    kpi(tok(f.tokens), "Tokens", `${f.tokens && Number.isFinite(f.thinking / f.tokens) ? Math.min(100, Math.round((f.thinking / f.tokens) * 100)) : 0}% thinking`, "M4 6a8 3 0 1 0 16 0a8 3 0 1 0-16 0v12a8 3 0 1 0 16 0V6M4 12a8 3 0 1 0 16 0"),
    kpi(String(f.reviews), "Reviews done", outcomes(f), "M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M8 12l3 3 5-6"),
    kpi(String(f.inFlight), "In flight", "", "M21 3 3 10l7 4 4 7zM10 14 21 3"),
    kpi(linesChanged(f), "Lines changed", "", "M7 7l-5 5 5 5m10-10 5 5-5 5M14 4l-4 16"),
  );
  // Name breaks a token tie, so equal-token agents render in one order whatever order the JSON keys arrived in.
  const agents = Object.entries(f.byAgent).sort((a, b) => b[1].tokens - a[1].tokens || codepoint(a[0], b[0]));
  const top = agents[0]?.[1].tokens || 1;
  $("agent-tokens").replaceChildren(
    ...agents.map(([name, a]) => {
      const agentSpan = el("span", { className: "agent" }, name);
      agentSpan.title = name;
      const row = el("li", {}, agentSpan, share(a.tokens / top), el("span", { className: "num" }, tok(a.tokens)));
      // The bar is decorative (aria-hidden in share()); the token count is the
      // text alternative, named per agent so AT need not rely on layout (WCAG 1.1.1/1.4.1).
      row.setAttribute("aria-label", `${name}: ${tok(a.tokens)} tokens`);
      return row;
    }),
  );
  renderFleet();
  if (selected) renderRunCard();
}

function renderRunCard() {
  const r = selected ? runs[selected] : undefined;
  const box = $("run-card");
  box.hidden = !r;
  const traces = selected ? agentTraces[selected] : undefined;
  const traceBox = $("run-traces");
  const hasTraces = Boolean(r && traces && (traces.reviews !== null || traces.microagentRuns !== null || traces.linkedRuns !== null));
  traceBox.hidden = !hasTraces;
  if (hasTraces && traces) {
    traceBox.replaceChildren(
      kpi(String(traces.reviews ?? na), "Gauntlet review spans"),
      kpi(String(traces.microagentRuns ?? na), "microagent runs"),
      kpi(String(traces.linkedRuns ?? na), "linked microagent runs", "OTLP spans from the last 30 minutes"),
    );
  } else {
    traceBox.replaceChildren();
  }
  if (!r) return;
  if ("error" in r) {
    box.replaceChildren(el("p", { className: "status-line bad" }, r.error));
    return;
  }
  // Sorted by name: the card's agent list is a pure function of the run's agent set, not of JSON key order.
  const agents = Object.entries(r.byAgent).sort((a, b) => codepoint(a[0], b[0]));
  box.replaceChildren(
    kpi(tok(r.live ?? r.tokPerS), "tok/s", r.live === null ? "over reviews finished in 10 minutes" : "live"),
    kpi(r.tokPerAgentS === null ? na : tok(r.tokPerAgentS), "tok/s per agent"),
    kpi(tok(r.tokens), "tokens", `${tok(r.thinking)} thinking`),
    kpi(String(r.reviews), "reviews done", `${outcomes(r)}${r.truncated ? "; newest reviews only (long journal)" : ""}`),
    kpi(String(r.inFlight), "in flight"),
    kpi(linesChanged(r), "lines changed"),
    kpi(String(agents.length), agents.length === 1 ? "agent" : "agents", keepItems(agents.map(([n, a]) => `${n} ${tok(a.tokens)}`).join(", "))),
    kpi(r.started ? since(r.started) : na, "run age", r.started ? localTime(r.started).replace(/ (?=[AP]M)/i, "\u00a0") : "no run yet"),
  );
}

function current(): Item | undefined {
  return items.find((i) => i.id === selected);
}

/** The distro-mark table (22.6 KB raw), imported once: renderFacts runs on every pick/status/fleet redraw, so a fresh import per render re-chains the same loaded chunk. A rejected load clears the cache so the next render retries (and names the missing mark again). */
let distroPromise: Promise<typeof import("./distro.ts")> | null = null;
function distroModule(): Promise<typeof import("./distro.ts")> {
  distroPromise ??= import("./distro.ts").catch((e: unknown) => {
    distroPromise = null;
    throw e;
  });
  return distroPromise;
}

/** Check/Update need a running gauntlet machine (the same gate the bulk bar uses); kept in sync from both select() and the 15 s poll, so a machine that stops loses them without a reselect. */
function stoppedReason(i: Item, what: string): string {
  return `${shortName(i)} is ${i.machine}, not running; ${what ? `${what === "desktop" ? "open " : ""}${what} needs` : "this needs a running machine"}. Pull its work or release it instead.`;
}

/** Verb + object for each template action, so the accessible name names the page's subject (WCAG 4.1.2).
 * The full help (what Attach vs Shell vs Clone does, Release stops the run)
 * rides aria-describedby=#machine-action-hint, not title-only hover (WCAG 1.3.1/4.1.2). */
/**
 * The closed machine-action set, once: `act()`'s arms, the live-machine gate, the
 * live-needing aria hints, the accessible names (`ACTION_VERB`) and the `[data-act]`
 * loop all read this table, so a new action cannot be wired in one place and missed
 * in another — the failure that let check/update reach a stopped machine through
 * act() while their buttons were hidden. `live` means the action ssh's into the
 * machine and so needs it running (check/update included: they run the components
 * terminal over ssh). Exhaustiveness is by construction: `act()` switches on
 * `MachineAction` with no default arm, and `syncGauntletActions` iterates this list.
 */
const MACHINE_ACTIONS = {
  attach: { verb: "Attach a terminal to the run on", live: true },
  logs: { verb: "Open logs for", live: true },
  shell: { verb: "Open a shell on", live: true },
  "session-shell": { verb: "Open a shell in the session directory of", live: true },
  artifacts: { verb: "Open artifacts for", live: true },
  desktop: { verb: "Open the desktop of", live: true },
  pull: { verb: "Pull work from", live: false },
  check: { verb: "Check gauntlet and microagent updates on", live: true },
  update: { verb: "Update gauntlet and microagent on", live: true },
  clone: { verb: "Clone the launch settings of", live: false },
  release: { verb: "Release", live: false },
  dmesg: { verb: "Follow the kernel log of", live: true },
} as const;
type MachineAction = keyof typeof MACHINE_ACTIONS;
/** Live-needing actions, precomputed once for the stopped-machine gate/hints below. */
const LIVE_ACTIONS: ReadonlySet<string> = new Set(Object.entries(MACHINE_ACTIONS).filter(([, a]) => a.live).map(([k]) => k));
const ACTION_VERB: Record<MachineAction, string> = Object.fromEntries(Object.entries(MACHINE_ACTIONS).map(([k, a]) => [k, a.verb])) as Record<MachineAction, string>;

function syncGauntletActions(i: Item) {
  // Every poll, not only the pick: the heading's lamp must not stay green over a machine that failed since.
  $("machine-title").replaceChildren(el("span", { className: `lamp ${lampOf(i.machine)}`, "aria-hidden": "true" }), el("span", { className: "visually-hidden" }, `${i.machine}: `), shortName(i));
  const live = i.profile === "gauntlet" && i.machine === "running";
  for (const a of ["check", "update"]) {
    const b = document.querySelector<HTMLButtonElement>(`[data-act="${a}"]`);
    if (b) b.hidden = !live;
  }
  // Name each action for this machine (WCAG 4.1.2): the visible label stays short,
  // but a screen reader listing terse verbs (Shell, Clone) cannot tell which machine
  // they act on. A stopped machine says why the action refuses — in the name itself,
  // and via aria-describedby (#machine-hint, the visible status line), not only in
  // `title`, which touch and keyboard users never reach (WCAG 3.3.1/4.1.2).
  // syncGauntletActions rewrites #machine-hint to the stopped reason so sighted and
  // AT users read the same words.
  const needsLive = i.machine === "running" ? null : stoppedReason(i, "");
  const hintText = needsLive ?? [i.repo ? `${i.repo}${i.branch ? ` (${i.branch})` : ""}` : "", hubOf(i), i.id].filter(Boolean).join(" · ");
  if ($("machine-hint").textContent !== hintText) $("machine-hint").textContent = hintText;
  for (const actName of Object.keys(MACHINE_ACTIONS) as MachineAction[]) {
    const b = document.querySelector<HTMLButtonElement>(`[data-act="${actName}"]`);
    if (!b) continue;
    const verb = ACTION_VERB[actName];
    const subject = actName === "release" ? `${shortName(i)} (${i.id})` : shortName(i);
    b.setAttribute("aria-label", `${verb} ${subject}${needsLive && LIVE_ACTIONS.has(actName) ? `. ${needsLive}` : ""}`);
    if (needsLive && LIVE_ACTIONS.has(actName)) b.setAttribute("aria-describedby", "machine-hint machine-action-hint");
    else b.setAttribute("aria-describedby", "machine-action-hint");
  }
}

function renderFacts(status?: Status) {
  const i = current();
  if (!i) return;
  syncGauntletActions(i);
  $("paseo-controls").hidden = i.profile !== "paseo";
  const connect = document.querySelector<HTMLButtonElement>("#paseo-connect");
  if (connect && i.profile === "paseo" && i.machine !== "running") connect.disabled = true;
  const rows: [string, string | Node[]][] = [
    ["Session ID", i.id],
    ...(i.name ? [["Name", i.name] as [string, string]] : []),
    ["Labels", i.labels?.length ? i.labels.map((l) => el("span", { className: "label-chip", lang: "und", dir: "auto" }, l)) : na],
    ["Checkout", i.dir ?? na],
    ["Machine", status?.machine_error ? `${i.machine} (status check failed: ${status.machine_error}). The fleet state above is still listed; reload the page to re-check.` : i.machine],
    ["Run", status?.run ?? "asking"],
    ["Started", `${localTime(i.created)} (${age(i.created)})`],
    ["Versions", `sortie ${i.sortie_version ?? na}, gauntlet ${i.gauntlet_version ?? na}, microagent ${i.microagent_version ?? na}`],
  ];
  $("facts").replaceChildren(
    ...rows.map(([k, v]) =>
      el(
        "div",
        { className: "fact" },
        el("dt", {}, k),
        Array.isArray(v) ? el("dd", { className: "label-chips" }, ...v) : remoteText(dd(v)),
      ),
    ),
  );
}

function readStatus(id: string) {
  void api<Status>(`sessions/${encodeURIComponent(id)}`).then(
    (s) => {
      if (id !== selected) return;
      lastStatus = s;
      renderFacts(s);
    },
    (e: Error) => id === selected && setStatus("action-status", `Could not read this machine's status: ${errMessage(e)}. The fleet state above is still listed; pick the machine again to re-check.`, "bad"),
  );
}

let openerKey: string | undefined;

function select(id: string, focusDetail = false) {
  if (id === selected) { deselect(); return; }
  const i = items.find((x) => x.id === id);
  if (!i) return;
  openerKey = document.activeElement?.getAttribute("data-focus-key") ?? undefined;
  selected = id;
  $<HTMLDetailsElement>("job-timeline").open = false;
  document.getElementById("job-timeline-results")?.replaceChildren();
  const timelineStatus = document.getElementById("job-timeline-status");
  if (timelineStatus) timelineStatus.textContent = "";
  syncGauntletActions(i); // names the heading before it takes focus
  // Keyboard selection (map Enter, dashboard/launch flows) moves focus to the detail heading so the
  // new content is in reading order; a plain fleet-row click keeps focus on the row the user is on (WCAG 2.4.3).
  if (focusDetail) $("machine-title").focus();
  $("machine-body").hidden = false;
  $("machine-actions").hidden = false;
  // On a stacked (small-viewport) page the detail sits below the fleet/map: a tap
  // that changes nothing visible reads as a missed tap. Bring it into view; on
  // desktop the panels are side by side and the page never scrolls, so stay put.
  // prefers-reduced-motion: an instant jump, never the smooth scroll (WCAG 2.3.3).
  if (window.matchMedia("(max-width: 60rem), (max-height: 42rem)").matches) $("machine").scrollIntoView({ behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth", block: "start" });
  $<HTMLButtonElement>("back-to-summary").hidden = false;
  stopWorkload();
  $("dashboard").hidden = true;
  $("fleet-stats").hidden = true;
  $("machine").scrollTop = 0;
  history.replaceState(null, "", `#${id}`);
  for (const b of document.querySelectorAll<HTMLButtonElement>("[data-profile]")) b.hidden = b.dataset.profile !== i.profile;
  $("profile-title").textContent = `Profile: ${i.profile}`;
  $("profile-cards").replaceChildren(); // the last machine's cards must not stand under this one's name while its probe runs
  for (const b of $("fleet").querySelectorAll<HTMLButtonElement>(".pick")) {
    if (b.dataset.id === id) b.setAttribute("aria-current", "true");
    else b.removeAttribute("aria-current");
  }
  drawTopology();
  lastStatus = undefined;
  renderFacts();
  setStatus("action-status", "");
  readStatus(id);
  renderRunCard();
  watchStats(id);
  paseo?.connection(null);
  void probe(id, i.profile);
  if (stopProbePoll) stopProbePoll();
  stopProbePoll = everyMs(browserTimers, () => { if (selected === id && !document.hidden) void probe(id, i.profile); }, PROBE_POLL_MS);
}

function deselect() {
  telemetryBuffer = [];
  pendingSample = null;
  statsWS?.close();
  statsWS = null;
  if (stopProbePoll) stopProbePoll();
  selected = null;
  $("fleet").querySelector("[aria-current]")?.removeAttribute("aria-current");
  $("machine").scrollTop = 0;
  $("machine-title").textContent = NO_PICK_TITLE;
  $("machine-hint").textContent = PICK_HINT;
  $("machine-body").hidden = true;
  $("machine-actions").hidden = true;
  $<HTMLButtonElement>("back-to-summary").hidden = true;
  history.replaceState(null, "", location.pathname);
  setStatus("action-status", "");
  drawTopology();
  return renderDashboard();
}

function watchStats(id: string) {
  telemetryBuffer = [];
  pendingSample = null;
  statsWS?.close();
  telemetry?.select(id);
  void ensureTelemetry().then(() => {
    if (selected === id && telemetry && telemetryMod) drawScope();
  });
  clearLiveTelemetry();
  $("kernel").replaceChildren();
  drawScope();
  drawTopology();
  const picked = items.find((i) => i.id === id);
  $("telemetry-state").textContent = picked && picked.machine !== "running" ? `Telemetry unavailable while machine is ${picked.machine}` : "Opening telemetry…";
  function disconnected(message: string) {
    pendingSample = null;
    $("telemetry-state").textContent = message;
    if ((telemetry?.disconnect() ?? false) && picked?.machine === "running") activity.toast(`${shortName(picked)}: telemetry disconnected`, "caution");
    clearLiveTelemetry();
    if (!document.hidden) {
      drawScope();
      drawTopology();
    }
  }
  const ws = new WebSocket(`${location.origin.replace(/^http/, "ws")}/ws/stats?id=${encodeURIComponent(id)}`);
  statsWS = ws;
  ws.addEventListener("message", (e) => {
    if (ws !== statsWS) return;
    let msg: { t: string; info?: Info; m?: Metrics; message?: string; retryMs?: number };
    try {
      msg = JSON.parse(e.data as string) as typeof msg;
    } catch (err) {
      console.warn("sortie-manager: bad telemetry frame", err);
      return;
    }
    // A JSON scalar/null frame carries no command; reading .t of null would throw
    // out of the listener (the server twin guards this shape the same way).
    if (typeof msg !== "object" || msg === null) return;
    if (msg.t === "info" && msg.info) renderInfo(msg.info);
    if (msg.t === "m" && msg.m) renderMetrics(msg.m);
    if (msg.t === "down") {
      const secs = Math.round((msg.retryMs ?? 0) / 1000);
      disconnected(`Stream lost, retrying${secs > 0 ? ` in ${secs}s` : ""}: ${msg.message ?? ""}`);
    }
  });
  // Name a socket that never opened (refused stream) distinctly from a live
  // stream lost mid-read: the close that follows says "closed", which reads as
  // an ended stream when nothing ever ran.
  ws.addEventListener("error", () => {
    if (ws !== statsWS) return;
    disconnected(`Telemetry stream for ${picked ? shortName(picked) : id} could not open; pick the machine again to retry`);
  });
  ws.addEventListener("close", () => {
    if (ws !== statsWS) return;
    disconnected("Telemetry stream closed; pick the machine again to reopen it");
  });
}

function clearLiveTelemetry() {
  for (const key of ["cpu", "mem", "net", "disk"]) $(`v-${key}`).textContent = na;
  if (telemetryView) telemetryView.gpu.textContent = na;
  for (const key of ["cores", "pressure"]) $(key).replaceChildren();
  for (const key of ["filesystems", "processes", "ifaces"]) tbody(key).replaceChildren();
}

function renderInfo(i: Info) {
  const osCell = remoteText(dd(i.os || na));
  $("kernel").replaceChildren(
    el("dt", {}, "Host"),
    el("dd", { lang: "und", dir: "auto" }, i.hostname),
    el("dt", {}, "Kernel"),
    el("dd", { lang: "und", dir: "auto" }, i.kernel),
    el("dt", {}, "OS"),
    osCell,
    el("dt", {}, "CPU"),
    el("dd", { lang: "und", dir: "auto" }, `${i.cpus} x ${i.cpuModel ?? "unknown model"}`),
  );
  // The distro mark table (~23 KB) loads only when a machine's detail first needs it;
  // the OS name is already on screen, and the icon swaps in beside it on arrival.
  if (i.os) {
    const os = i.os;
    void distroModule().then(
      ({ distroIcon }) => {
        if (osCell.isConnected) osCell.prepend(distroIcon(os));
      },
      (e: unknown) => {
        // A failed chunk must not silently lose the mark: name it beside the OS text.
        console.warn("sortie-manager: distro marks failed to load", e);
        if (osCell.isConnected && !osCell.querySelector(".distro-missing")) {
          const missing = el("span", { className: "distro-missing" }, " (mark unavailable)");
          osCell.append(missing);
        }
      },
    );
  }
}

/** Newest sample received while the tab was hidden; its visible redraw waits for the tab to return. */
let pendingSample: Metrics | null = null;

/** Percent text for a meter value labeled in words (filesystem used): whole percent, or n/a when missing (never zero). */
function pctText(v: number): string {
  if (!Number.isFinite(v)) return na;
  // `v * 100` overflows for a ratio past ~1e306 (malformed df counters): saturate instead of printing "Infinity% full".
  const p = v * 100;
  return `${Math.round(Number.isFinite(p) ? p : v > 0 ? Number.MAX_SAFE_INTEGER : 0)}% full`;
}

const killing = new Set<string>();

async function endProcess(pid: number, started: number, comm: string) {
  const i = current();
  if (!i || !(await ask(`End ${comm} (pid ${pid}) on ${shortName(i)}?`, "Sends SIGTERM. The process may ignore it; nothing is restarted.", "End process", true))) {
    // Like every other declined confirm, name what did not happen; silence here
    // read as if the press had been lost (the process panel stays put either way).
    // Name the control by its accessible name, not its × glyph: AT announces
    // "End <comm>, pid <pid>", so "its × button" sends a screen-reader user
    // hunting for a control that never says × (WCAG 2.4.6, 4.1.2).
    if (i && selected === i.id) setStatus("action-status", `End cancelled. ${comm} (pid ${pid}) keeps running on ${shortName(i)}. Press End ${comm}, pid ${pid} to end it.`);
    return;
  }
  // The confirm awaited: if the user switched machines meanwhile, the kill must not land on the new one.
  if (selected !== i.id) return;
  const killId = `${i.id}:${pid}:${started}`;
  if (killing.has(killId)) return;
  killing.add(killId);
  const syncBtn = (busy: boolean) => {
    const btn = document.querySelector<HTMLButtonElement>(`[data-focus-key="end-${pid}"]`);
    if (btn) setBusy(btn, busy);
  };
  syncBtn(true);
  try {
    // The row's starttime rides along: if this pid was recycled while the confirm was open,
    // the server refuses instead of signalling the new process that inherited the number.
    // One key per clicked kill, held across a failure retry (see `submitKey`): a lost
    // response retried replays the settled kill instead of signalling again.
    const killPayload = JSON.stringify({ pid, started });
    await api(`sessions/${encodeURIComponent(i.id)}/kill`, { method: "POST", headers: { "idempotency-key": submitKey(pullSubmits, `kill:${i.id}`, killPayload) }, body: killPayload });
    clearSubmitKey(pullSubmits, `kill:${i.id}`);
    setStatus("action-status", `Sent SIGTERM to ${comm} (pid ${pid}) on ${shortName(i)}`, "good");
  } catch (e) {
    releaseSubmitKey(pullSubmits, `kill:${i.id}`, e);
    setStatus("action-status", `Could not end ${comm} (pid ${pid}) on ${shortName(i)}: ${errMessage(e)}. Press End ${comm}, pid ${pid} to try again.`, "bad");
  } finally {
    killing.delete(killId);
    syncBtn(false);
  }
}

function endButton(pid: number, started: number, comm: string): HTMLElement {
  // No title: it duplicated the aria-label on hover and is invisible to keyboard/touch (WCAG 4.1.2).
  const b = el("button", { type: "button", className: "close" }, "×");
  b.setAttribute("aria-label", `End ${comm}, pid ${pid}`);
  b.dataset.focusKey = `end-${pid}`;
  if (selected && killing.has(`${selected}:${pid}:${started}`)) setBusy(b, true);
  b.addEventListener("click", () => void endProcess(pid, started, comm));
  return b;
}

/** Focused element detached by a rebuild below: restored by identity after, so a telemetry tick never drops keyboard focus to body (WCAG 2.4.3). */
function refocus(before: HTMLElement | null, container: HTMLElement): void {
  if (!before || before === document.activeElement) return;
  const key = before.getAttribute("data-focus-key");
  if (!key) return;
  container.querySelector<HTMLElement>(`[data-focus-key="${CSS.escape(key)}"]`)?.focus();
}

function renderMetrics(m: Metrics, counted = false) {
  if (!telemetry || !telemetryView || !telemetryMod) {
    if (!counted) {
      telemetryBuffer.push(m);
      if (telemetryBuffer.length > TELEMETRY_BUFFER_MAX) telemetryBuffer.splice(0, telemetryBuffer.length - TELEMETRY_BUFFER_MAX);
    }
    return;
  }
  if (!counted) {
    const alerts = telemetry.record(m, { fs: m.fs, psiMemory: m.psi.memory ?? null, oomKills: m.oomKills });
    const i = current();
    if (i) for (const message of alerts) activity.toast(`${shortName(i)}: ${message}`, "failed");
  }
  if (document.hidden) {
    pendingSample = m;
    return;
  }
  pendingSample = null;
  const statsFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const status = $("telemetry-state");
  const live = meta ? `live, every ${meta.intervalS}s` : "live";
  if (status.textContent !== live) status.textContent = live;
  telemetryView.gpu.textContent = telemetryMod.gpuReadout(m);
  $("v-cpu").textContent = `${pct(m.cpuPct)} busy, ${pct(m.iowaitPct)} iowait, ${pct(m.stealPct)} steal`;
  $("v-mem").textContent = `${kib(m.memUsedKiB)} of ${kib(m.memTotalKiB)}, cache ${kib(m.memCachedKiB)}, swap ${kib(m.swapUsedKiB)}`;
  $("v-net").textContent = `in ${formatBytes(m.netRxBps, "/s")}, out ${formatBytes(m.netTxBps, "/s")}, TCP ${m.tcpInUse ?? na}`;
  $("v-disk").textContent = `read ${formatBytes(m.diskReadBps, "/s")}, write ${formatBytes(m.diskWriteBps, "/s")}`;
  $("cores").replaceChildren(
    ...m.corePct.map((c, i) => {
      const box = el("div", { className: `core${c === null ? " missing" : ""}`, role: "meter", "aria-label": `core ${i} CPU`, "aria-valuemin": "0", "aria-valuemax": "100" });
      if (c === null || !Number.isFinite(c)) box.setAttribute("aria-valuetext", na);
      else {
        box.setAttribute("aria-valuenow", String(Math.round(Math.min(100, Math.max(0, c)))));
        box.setAttribute("aria-valuetext", pct(c));
      }
      if (c !== null) {
        const f = el("span");
        f.style.height = `${Math.min(100, Math.max(0, c)).toFixed(0)}%`;
        box.append(f);
      }
      return box;
    }),
  );
  const pressure: [string, string][] = [
    ["Load", m.load.map((x) => (Number.isFinite(x) ? x.toFixed(2) : na)).join(", ")],
    ["Tasks", m.procsRunning === null || m.procsTotal === null ? na : `${m.procsRunning} running of ${m.procsTotal}`],
    ["Context switches", m.ctxtPerS === null ? na : `${Math.round(m.ctxtPerS)}/s`],
    ["CPU pressure", m.psi.cpu === null || m.psi.cpu === undefined ? na : `${m.psi.cpu}% (10s)`],
    ["Memory pressure", m.psi.memory === null || m.psi.memory === undefined ? na : `${m.psi.memory}% (10s)`],
    ["I/O pressure", m.psi.io === null || m.psi.io === undefined ? na : `${m.psi.io}% (10s)`],
    ["Disk busy", pct(m.diskBusyPct)],
    ["TCP retransmits", m.tcpRetransPerS === null ? na : `${Math.round(m.tcpRetransPerS)}/s`],
    ["Packet errors and drops", m.netBadPerS === null ? na : `${Math.round(m.netBadPerS)}/s`],
    ["OOM kills", m.oomKills === null ? na : `${m.oomKills} since boot`],
    ["Uptime", duration(m.uptimeS)],
  ];
  $("pressure").replaceChildren(...pressure.flatMap(([k, v]) => [el("dt", {}, k), dd(v)]));
  fillRows("filesystems", m.fs.map((f) =>
    el(
      "tr",
      {},
      el("td", {}, f.mount),
      el("td", {}, f.type),
      el("td", { className: missing(kib(f.usedKiB)) }, meter(f.sizeKiB ? f.usedKiB / f.sizeKiB : 0), el("span", { className: "visually-hidden" }, `${pctText(f.sizeKiB ? f.usedKiB / f.sizeKiB : Number.NaN)} `), kib(f.usedKiB)),
      num(kib(f.sizeKiB)),
    ),
  ));
  fillRows("processes", m.top.map((p) =>
    el("tr", {}, num(String(p.pid)), el("td", {}, p.comm), num(Number.isFinite(p.cpu) ? `${p.cpu}%` : na), num(p.mem === null || !Number.isFinite(p.mem) ? na : `${p.mem}%`), num(duration(p.elapsedS)), el("td", {}, endButton(p.pid, p.started, p.comm))),
  ));
  fillRows("ifaces", m.ifaces.map((f) => el("tr", {}, el("td", {}, f.name), num(formatBytes(f.rxBps, "/s")), num(formatBytes(f.txBps, "/s")))));
  refocus(statsFocus, $("machine"));
  drawScope();
  drawTopology();
}

const COMMIT_LINE = /^([0-9a-f]{7,40}) (.*)$/;

/** Card text: `git log --oneline` output as a hash and subject list, a lone "clean" in green, anything else verbatim. */
function linesBody(lines: string[]): HTMLElement {
  if (lines.length === 1 && lines[0] === "clean") return el("p", { className: "status-line good" }, "clean");
  const commits = lines.map((l) => COMMIT_LINE.exec(l));
  if (lines.length && commits.every((m) => m)) return el("ul", { className: "commits", tabIndex: 0, role: "region", "aria-label": "Recent commits. Scrollable.", lang: "und", dir: "auto" }, ...commits.map((m) => {
        const sha = m?.[1] ?? "";
        const open = el("button", { type: "button", className: "sha" }, sha);
        open.setAttribute("aria-label", `Show commit ${sha}: ${m?.[2] ?? ""}`);
        open.dataset.focusKey = `commit-${sha}`;
        open.addEventListener("click", () => void term("show", { mode: sha }));
        return el("li", {}, open, m?.[2] ?? "");
      }),
    );
  // Scrollable card text is keyboard-reachable (WCAG 2.1.1), like the peer-table region.
  // Remote lines carry no known language (WCAG 3.1.2): undetermined + auto direction.
  const pre = el("pre", { tabIndex: 0, role: "region", "aria-label": "Machine output", lang: "und", dir: "auto" }, lines.join("\n") || "(no output)");
  // Wrapping would split flags and break the pid columns; the region scrolls sideways instead.
  if (isProcessList(lines)) pre.style.whiteSpace = "pre";
  return pre;
}

/** Bumped per probe ask: the 30 s interval can overlap a slow probe, and only the newest may paint. */
let probeGen = 0;
let paseo: ReturnType<typeof import("./paseo.ts").mountPaseo> | undefined;

async function probe(id: string, profile: string) {
  const gen = ++probeGen;
  const probeFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const box = $("profile-cards");
  const picked = items.find((i) => i.id === id);
  if (profile !== "paseo" && picked && picked.machine !== "running" && id === selected) {
    box.replaceChildren(el("p", { className: "hint" }, `This machine is ${picked.machine}, not running, so its ${profile} profile cannot be probed. Pull its work or release it.`));
    return;
  }
  if (id === selected && !box.querySelector(".card")) box.replaceChildren(el("p", { className: "hint" }, `Asking ${profile} on this machine…`));
  try {
    let cards: Card[];
    if (profile === "paseo") {
      const [{ mountPaseo }, state] = await Promise.all([
        import("./paseo.ts"),
        api<{ version: string | null; localPort: number | null; agents: { total: number; running: number } | null }>(`sessions/${encodeURIComponent(id)}/paseo`),
      ]);
      if (id !== selected || gen !== probeGen || paseo?.pending(id)) return;
      paseo ??= mountPaseo(api, current, () => { ++probeGen; }, setStatus, errMessage);
      paseo.connection(state.localPort);
      cards = [{ kind: "kv", title: "Paseo daemon", rows: [["Version", state.version ?? "Unavailable"], ["Agents", state.agents ? `${state.agents.running} running · ${state.agents.total} total` : "Unavailable"]] }];
    } else {
      ({ cards } = await api<{ cards: Card[] }>(`sessions/${encodeURIComponent(id)}/probe?profile=${encodeURIComponent(profile)}`));
    }
    if (id !== selected || gen !== probeGen) return;
    box.replaceChildren(
      ...(cards.length
        ? cards.map((c) => {
            const card = el("section", { className: "card" }, el("h3", {}, c.title));
            // Remote profile text is data, not markup; its language is unknown and
            // may differ from the page (`lang="en"`), so it must not inherit the
            // page voice (WCAG 3.1.2 — passages in another language need `lang`).
            // `dir="auto"` lets the browser pick direction per passage; `lang="und"`
            // marks the language undetermined rather than falsely English.
            if (c.kind === "kv") card.append(el("dl", { className: "facts" }, ...c.rows.flatMap(([k, v]) => [el("dt", {}, k), el("dd", { lang: "und", dir: "auto" }, v)])));
            if (c.kind === "lines") card.append(linesBody(c.lines));
            if (c.kind === "progress") {
              const bar = el("div", { className: "progress", role: "progressbar" });
              bar.setAttribute("aria-valuemin", "0");
              bar.setAttribute("aria-valuemax", String(c.total));
              bar.setAttribute("aria-valuenow", String(Math.min(Math.max(c.done, 0), Math.max(c.total, 0))));
              bar.setAttribute("aria-label", c.label);
              bar.setAttribute("aria-valuetext", `${bar.getAttribute("aria-valuenow")} of ${bar.getAttribute("aria-valuemax")}`);
              const fill = el("span", { "aria-hidden": "true" });
              // Clamp the fill to the bar: done past total (or a negative read) would overflow/hide it.
              fill.style.width = `${Math.min(100, Math.max(0, (c.done / Math.max(c.total, 1)) * 100)).toFixed(1)}%`;
              bar.append(fill);
              card.append(bar, el("p", { className: "hint", lang: "und", dir: "auto" }, c.label));
            }
            return card;
          })
        : [el("p", { className: "hint" }, "This profile has nothing to show beyond telemetry. Open a shell to look around, or check its logs for output.")]),
    );
    refocus(probeFocus, box);
  } catch (e) {
    if (id === selected && gen === probeGen) box.replaceChildren(el("p", { className: "status-line bad" }, `Could not read the ${profile} profile: ${errMessage(e)}. It retries automatically; pick the machine again to retry now.`));
  }
}

// Terminals and desktops load on first use: xterm and noVNC are heavy, and most visits only watch the fleet.
let dockPromise: Promise<Dock> | null = null;
/* Warm the terminal chunk (~476 KB raw / ~125 KB gzip) on intent (hover/focus of a terminal action) so the click does not pay its download serially after it. Fired once per page; a failed warm clears both flags so the click retries and names the failure, like dock() itself. The GPU chunk stays idle-gated instead: at ~1 MB raw it is never worth warming on a hover. */
let dockWarmed = false;
function warmDock(): void {
  if (dockWarmed) return;
  dockWarmed = true;
  // Start /xterm.css beside the chunk, not after it parses: that dependency
  // was serial, so a warmed click still waited chunk-download + parse + css.
  // The stylesheet is adopted (and its failure named) by the Dock when the
  // chunk lands; a chunk failure clears both flags so the retry re-warms both.
  const css = document.querySelector<HTMLLinkElement>('link[href$="xterm.css"]');
  if (!css) {
    const link = document.createElement("link");
    link.rel = "stylesheet";
    link.href = "/xterm.css";
    link.addEventListener("error", () => { link.dataset.xtermCssFailed = "true"; });
    document.head.append(link);
  }
  void dock().catch((e: unknown) => {
    console.warn("sortie-manager: terminal chunk warm failed, will retry on next intent", e);
    dockWarmed = false; document.querySelector('link[href$="xterm.css"]')?.remove();
  });
}
/* Bind hover/focus warming to every terminal/desktop action button (machine actions + dock toggle): the first pointer dwell or keyboard focus on any of them starts the chunk fetch behind the click. */
function warmDockOnIntent(): void {
  const targets = document.querySelectorAll<HTMLButtonElement>('[data-act="attach"], [data-act="logs"], [data-act="shell"], [data-act="session-shell"], [data-act="dmesg"], [data-act="desktop"], #dock-toggle');
  for (const b of targets) {
    b.addEventListener("pointerenter", warmDock, { once: true });
    b.addEventListener("focus", warmDock, { once: true });
  }
}
function dock(): Promise<Dock> {
  // Drop a rejected load so the next terminal open retries instead of failing forever
  // on one transient chunk error (callers already report "did not load" per attempt).
  dockPromise ??= import("./term.ts")
    .then(({ Dock }) => new Dock(defined(document.querySelector(".dock")), $("tabs"), $("panes"), $<HTMLButtonElement>("dock-toggle"), gpuAllowed))
    .catch((e: unknown) => {
      dockPromise = null;
      throw e;
    });
  return dockPromise;
}
function openDesktop(title: string, id: string) {
  void dock().then(
    (d) => d.desktop(title, id),
    (e: unknown) => {
      console.warn("sortie-manager: desktop dock import failed", e);
      setStatus("action-status", "The desktop import failed. Reload the page to try again.", "bad");
    },
  ).catch((e: unknown) => {
    // A throw inside the success arm (`d.desktop(...)`) otherwise becomes an
    // unhandled rejection past the two-arg `then` above.
    console.warn("sortie-manager: desktop open failed", e);
    setStatus("action-status", "The desktop view failed to open. Reload the page to try again.", "bad");
  });
}
async function showDesktopLazy(target: HTMLElement, id: string, thumbnail: boolean): Promise<() => void> {
  try {
    const { showDesktop } = await import("./desktop.ts");
    return showDesktop(target, id, thumbnail);
  } catch (e) {
    console.warn("sortie-manager: desktop import failed", e);
    target.replaceChildren(el("p", { className: "hint" }, `Could not load the desktop view, so nothing connected. Reload the page, then press ${thumbnail ? "Show desktops" : "Desktop"} again.`));
    return () => {};
  }
}

function term(kind: string, extra: Record<string, string> = {}) {
  const i = current();
  if (!i) return Promise.resolve(null);
  const name = shortName(i);
  // Null prototype: a stray kind (`constructor`, `toString`) must fall through to the kind itself, never an inherited member stringified into the terminal title.
  const titles: Record<string, string> = Object.assign(Object.create(null) as Record<string, string>, { attach: "attach", logs: "logs", shell: "shell", "session-shell": "session shell", dmesg: "kernel log", show: `commit ${extra.mode?.slice(0, 7)}`, components: extra.mode === "check" ? "update check" : "update" });
  return dock().then(
    (d) => d.open(`${titles[kind] ?? kind} ${name}`, "/ws/term", { kind, id: i.id, ...extra }),
    () => {
      setStatus("action-status", "Could not open the terminal. It failed to load, so nothing ran. Reload the page, then press the terminal button again.", "bad");
      return null;
    },
  );
}

async function act(what: MachineAction, opener?: HTMLElement | null) {
  const i = current();
  if (!i) return;
  // Terminals, desktops and telemetry need a live machine; shelling into a stopped one
  // only surfaces a raw ssh refusal minutes later. Block here with the state named.
  // check/update run the components terminal over ssh too, so they need a live machine
  // as well: hiding their buttons is not a gate once the machine stops after selection.
  if (LIVE_ACTIONS.has(what) && i.machine !== "running") {
    setStatus("action-status", stoppedReason(i, what), "bad");
    return;
  }
  switch (what) {
    case "attach":
    case "logs":
    case "shell":
    case "session-shell":
    case "dmesg":
      void term(what);
      return;
    case "artifacts":
      try {
        const { openArtifacts } = await import("./artifacts.ts");
        if (current()?.id === i.id) openArtifacts(i.id, opener, browserTimers);
      } catch (e) {
        if (current()?.id === i.id) setStatus("action-status", `Could not open artifacts: ${errMessage(e)}. Press Artifacts to try again.`, "bad");
      }
      return;
    case "desktop":
      openDesktop(`desktop ${shortName(i)}`, i.id);
      return;
    case "clone": {
      if (!(await openLaunch(opener))) return;
      const form = $<HTMLFormElement>("launch-form");
      // Path identity folds NFC like every other profile identity here: a macOS profiles dir
      // lists NFD (`listProfiles` readdir) while sortie may report the NFC spelling, and a
      // byte compare would miss the custom and fall through to the name lookup (also missed),
      // cloning with no profile instead of the custom one.
      const custom = customs.find((c) => c.path.normalize("NFC") === i.profile.normalize("NFC")) ?? (meta?.profiles.some((p) => p.normalize("NFC") === i.profile.normalize("NFC")) ? undefined : customs.find((c) => c.name.normalize("NFC") === i.profile.normalize("NFC")));
      const profile = custom ? `custom:${custom.name}` : (meta?.profiles.find((p) => p.normalize("NFC") === i.profile.normalize("NFC")) ?? i.profile);
      for (const [k, v] of Object.entries({
        dir: i.dir ?? "",
        backend: i.backend,
        host: i.host ?? "",
        provider: "",
        profile,
        name: "",
        labels: i.labels?.join("\n") ?? "",
        rendezvous: "",
        envFile: "",
        image: "",
        message: "",
        args: "",
        count: "1",
        ttlSeconds: "",
      })) {
        const ctl = form.elements.namedItem(k) as HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement | null;
        if (ctl) ctl.value = v;
      }
      const offers = $<HTMLSelectElement>("launch-profile").value === profile;
      syncLaunchFields();
      syncLaunchCount();
      setStatus("launch-status", offers ? `Cloning ${shortName(i)}` : `${i.profile} is no longer offered; pick a profile before launching`, offers ? "" : "bad");
      return;
    }
    case "check":
      void term("components", { mode: "check" });
      return;
    case "update":
      if (!(await ask(`Update gauntlet and microagent on ${shortName(i)}?`, "A running gauntlet loop reloads the new binary at its next review boundary.", "Update"))) { if (selected === i.id) setStatus("action-status", `Update cancelled. Nothing sent to ${shortName(i)}. Press Update to install the latest gauntlet and microagent.`); return; }
      if (selected !== i.id) return; // confirm awaited: the machine the user confirmed on may no longer be selected
      // One key per clicked update, held across a lost-socket reopen (like the HTTP
      // twin): a retried socket replays the settled outcome instead of installing twice.
      void term("components", { mode: "update", idem: submitKey(updateSubmits, i.id, JSON.stringify({ mode: "update" })) }).then((code) => { if (code === 0) clearSubmitKey(updateSubmits, i.id); refreshFleet(); });
      return;
    case "pull": {
      if (acting) { setStatus("action-status", ACTION_BUSY, "bad"); return; }
      setActing(true);
      setStatus("action-status", `Pulling work from ${shortName(i)}…`);
      try {
        const pullPayload = "{}";
        const r = await api<{ refs: { ref: string; subject: string }[] }>(`sessions/${encodeURIComponent(i.id)}/pull`, { method: "POST", headers: { "idempotency-key": submitKey(pullSubmits, i.id, pullPayload) }, body: pullPayload });
        clearSubmitKey(pullSubmits, i.id);
        setStatus("action-status", `Pulled ${r.refs.length} refs from ${shortName(i)}: ${r.refs.map((x) => x.ref).join(", ") || "none"}`, "good");
      } catch (e) {
        releaseSubmitKey(pullSubmits, i.id, e);
        setStatus("action-status", `Could not pull work from ${shortName(i)}: ${errMessage(e)}. Press Pull work to try again.`, "bad");
      } finally {
        setActing(false);
      }
      return;
    }
    case "release": {
      if (acting) { setStatus("action-status", ACTION_BUSY, "bad"); return; }
      if (!(await ask(`Release ${shortName(i)}?`, `This stops the run on ${i.id}, releases the machine and deletes its deploy key. Work you have not pulled is lost.`, "Release", true))) { if (selected === i.id) setStatus("action-status", `Release cancelled. ${shortName(i)} keeps running. Press Release to release it.`); return; }
      if (selected !== i.id) return; // confirm awaited: do not release a machine the user no longer views as confirmed
      setActing(true);
      setStatus("action-status", `Releasing ${shortName(i)}…`);
      try {
        // Held across retries under this machine+payload scope: a lost response retried
        // replays server-side instead of running `rm` again (see `submitKey` below).
        const relPayload = "{}";
        await api(`sessions/${encodeURIComponent(i.id)}/release`, { method: "POST", headers: { "idempotency-key": submitKey(releaseSubmits, i.id, relPayload) }, body: relPayload });
        clearSubmitKey(releaseSubmits, i.id);
      } catch (e) {
        releaseSubmitKey(releaseSubmits, i.id, e);
        const msg = errMessage(e);
        if (!(await ask(`Could not release ${shortName(i)}. Force it?`, `${msg}. Forcing makes sortie forget the session even if the machine could not confirm.`, "Force release", true))) {
          setStatus("action-status", `Could not release ${shortName(i)}: ${msg}. Press Release to try again.`, "bad");
          setActing(false);
          return;
        }
        try {
          const relPayload = JSON.stringify({ force: true });
          await api(`sessions/${encodeURIComponent(i.id)}/release`, { method: "POST", headers: { "idempotency-key": submitKey(releaseSubmits, i.id, relPayload) }, body: relPayload });
          clearSubmitKey(releaseSubmits, i.id);
        } catch (e2) {
          releaseSubmitKey(releaseSubmits, i.id, e2);
          setStatus("action-status", `Could not force release ${shortName(i)}: ${errMessage(e2)}. Press Release to try again.`, "bad");
          setActing(false);
          return;
        }
      }
      setActing(false);
      checked.delete(i.id);
      if (selected === i.id) deselect();
      setStatus("action-status", `Released ${shortName(i)}`, "good");
      void refreshFleet();
    }
  }
}

let customs: Custom[] = [];
/** Generation of the latest profiles fetch: a slow earlier answer must not overwrite a newer one (openLaunch and openProfiles both write `customs` after an await). */
let customsGen = 0;
/** Boot's meta fetch; dialogs read it through `needMeta()` so an early click awaits rather than crashing on unset meta. */
let bootMeta: Promise<boolean> | null = null;
async function needMeta(): Promise<boolean> {
  return bootMeta !== null && (await bootMeta) && meta !== undefined;
}
// A failed boot meta is terminal for dialogs (no poll refetches it and the fleet
// count owns the Retry button), so the click that cannot open names that retry
// instead of asking the user to try again in a moment forever.
const META_LOAD_FAILED = "Could not load the manager settings. Press Retry in the header, or reload the page.";
const ACTION_BUSY = "Another action is already running on this machine; wait for it to finish";

function setupNomad(jobs: string[]) {
  const button = $<HTMLButtonElement>("open-nomad");
  button.hidden = false;
  button.onclick = async () => {
    button.disabled = true;
    try {
      const { mountNomad } = await import("./nomad.ts");
      const open = mountNomad(jobs, api, ask, fillSelect, errMessage, (s, p) => submitKey(nomadSubmits, s, p), (s) => clearSubmitKey(nomadSubmits, s), browserTimers);
      button.onclick = () => open(button);
      open(button);
    } catch (e) {
      activity.toast(`Could not open Nomad: ${errMessage(e)}. Press Nomad to try again.`, "failed");
    } finally {
      button.disabled = false;
    }
  };
}

function fillSelect(sel: HTMLSelectElement, values: [string, string][], chosen?: string) {
  // Option labels from sortie/preset names are remote text of unknown language
  // (WCAG 3.1.2): mark undetermined + auto direction, as profile output does.
  sel.replaceChildren(...values.map(([v, label]) => el("option", { value: v, selected: v === chosen, lang: "und", dir: "auto" }, label)));
}

/** The schema value to pre-select: the saved choice when sortie still offers it, else the preferred one, else the first offered. A remembered choice from an older sortie (a removed backend) must not leave the spec naming a value the select does not hold. Saved/preferred match NFC-folded (stored choices and presets are hand/imported text, possibly NFD, while option values come from `sortie ls` NFC) and the offered spelling is returned, so the select actually holds it. */
function pickOption(values: readonly string[], saved: string | undefined, preferred?: string): string {
  const folded = (want: string | undefined): string | undefined => (want === undefined ? undefined : values.find((v) => v.normalize("NFC") === want.normalize("NFC")));
  return folded(saved) ?? folded(preferred) ?? values[0] ?? "";
}

function launchProfiles(): [string, string][] {
  return [...(meta?.profiles ?? []).map((p) => [p, p] as [string, string]), ...customs.map((c) => [`custom:${c.name}`, `${c.name} (yours)`] as [string, string])];
}

// sortie rejects --image for gauntlet/shell/docker, --env-file for shell, profile args for
// built-in no-arg profiles, and --message/--rendezvous for ssh/provider.
function scriptProfile(profile: string): boolean {
  return profile !== "gauntlet" && profile !== "shell";
}
function supportsEnvFile(profile: string): boolean {
  return profile !== "shell";
}
function supportsImage(profile: string): boolean {
  return scriptProfile(profile) && profile !== "docker";
}
function supportsArgs(profile: string): boolean {
  return !launchPresets.NO_ARGS_PROFILES.has(profile);
}
function cloudBackend(backend: string): boolean {
  return backend !== "ssh" && backend !== "provider";
}

function syncLaunchFields() {
  const backend = $<HTMLSelectElement>("launch-backend").value;
  const profile = $<HTMLSelectElement>("launch-profile").value;
  // The ssh backend needs a host (src/launch.ts): a blank one used to pass client
  // validation, close the dialog, and fail server-side. Require it only while shown,
  // or a hidden required field would strand submission on an unfocusable control.
  (document.querySelector<HTMLInputElement>("#launch-form [name=host]") as HTMLInputElement).required = backend === "ssh";
  for (const l of document.querySelectorAll<HTMLElement>("[data-for-backend]")) l.hidden = l.dataset.forBackend !== backend;
  for (const l of document.querySelectorAll<HTMLElement>("[data-env-file]")) l.hidden = !supportsEnvFile(profile);
  for (const l of document.querySelectorAll<HTMLElement>("[data-image]")) l.hidden = !supportsImage(profile);
  for (const l of document.querySelectorAll<HTMLElement>("[data-args]")) l.hidden = !supportsArgs(profile);
  for (const l of document.querySelectorAll<HTMLElement>("[data-cloud-only]")) l.hidden = !cloudBackend(backend);
  const nameLabel = document.querySelector<HTMLElement>('[data-feature="sessionName"]');
  if (nameLabel) nameLabel.hidden = !meta?.sessionName;
  const labelsLabel = document.querySelector<HTMLElement>('[data-feature="labels"]');
  if (labelsLabel) labelsLabel.hidden = !meta?.labels;
  const rdvLabel = document.querySelector<HTMLElement>('[data-feature="rendezvous"]');
  if (rdvLabel) {
    const showRdv = Boolean(meta?.rendezvous?.length && cloudBackend(backend));
    rdvLabel.hidden = !showRdv;
    const sel = document.getElementById("launch-rendezvous") as HTMLSelectElement | null;
    if (sel) {
      for (const opt of sel.options) {
        if (opt.value === "tailnet" || opt.value === "boot") opt.disabled = backend === "agy";
      }
      if (backend === "agy" && (sel.value === "tailnet" || sel.value === "boot")) sel.value = "";
    }
  }
}

const LAUNCH_REMEMBERED = ["dir", "host", "provider", "envFile", "image"] as const;
const LAUNCH_DRAFT_KEY = "sortie-manager.launch-draft";
/** Text fields kept across a closed launch dialog (a failed validation or an accidental close must not wipe a half-typed spec). */
const LAUNCH_DRAFT_FIELDS = ["dir", "host", "provider", "name", "labels", "rendezvous", "envFile", "image", "message", "args", "count", "ttlSeconds"] as const;

function storeLaunchDraft(): void {
  const f = $<HTMLFormElement>("launch-form");
  const d: Record<string, string> = {};
  for (const k of LAUNCH_DRAFT_FIELDS) d[k] = (f.elements.namedItem(k) as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement | null)?.value ?? "";
  storeSet(LAUNCH_DRAFT_KEY, JSON.stringify(d));
}

let launchPresets: typeof import("./presets.ts");

async function openLaunch(opener?: HTMLElement | null): Promise<boolean> {
  const gen = ++customsGen;
  customs = [];
  try {
    const list = (await api<{ custom: Custom[] }>("profiles")).custom;
    if (gen === customsGen) customs = list;
  } catch (e) {
    console.warn("sortie-manager: custom profiles unavailable", e);
  }
  // The last launch's choices come back, so launching the next machine of a batch is one click.
  let last: Record<string, string> = {};
  try {
    const parsed: unknown = JSON.parse(storeGet(LAUNCH_KEY) ?? "{}");
    // Only an object is a remembered launch; "null" or a scalar reads as none below.
    if (typeof parsed === "object" && parsed !== null) last = parsed as Record<string, string>;
  } catch (e) {
    // a corrupt saved launch is the same as none; JSON.parse is the only thing that throws here.
    // Warn so a repeatedly-corrupt stored value is diagnosable instead of silent.
    console.warn("sortie-manager: invalid launch choices", e);
  }
  if (!(await needMeta()) || !meta) { setStatus("action-status", bootFailed ? META_LOAD_FAILED : "Launch options did not load. Press Launch again.", "bad"); return false; }
  fillSelect($("launch-backend"), meta.backends.map((b) => [b, b]), pickOption(meta.backends, last.backend, "grok"));
  fillSelect($("launch-profile"), launchProfiles(), pickOption(launchProfiles().map(([v]) => v), last.profile, "gauntlet"));
  const rdvSel = document.getElementById("launch-rendezvous") as HTMLSelectElement | null;
  if (rdvSel && meta.rendezvous?.length) {
    fillSelect(rdvSel, [["", "Default"], ...meta.rendezvous.map((v) => [v, v] as [string, string])], "");
  }
  const form = $<HTMLFormElement>("launch-form");
  launchPresets = await import("./presets.ts");
  // The budget setup creates the TTL input, so it runs before the draft fill below can
  // restore a saved lifetime into it (and must not clear a restored value).
  launchPresets.setupLaunchBudget(form, meta, syncLaunchCount);
  // A draft from a previous close reopens verbatim; the remembered last launch fills only what the draft leaves empty.
  let draft: Record<string, string> = {};
  try {
    const parsedDraft: unknown = JSON.parse(storeGet(LAUNCH_DRAFT_KEY) ?? "{}");
    if (typeof parsedDraft === "object" && parsedDraft !== null) draft = parsedDraft as Record<string, string>;
  } catch (e) {
    console.warn("sortie-manager: invalid launch draft", e);
  }
  for (const k of LAUNCH_DRAFT_FIELDS) {
    const input = form.elements.namedItem(k) as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement | null;
    if (!input) continue;
    // A non-empty draft value reopens verbatim; an emptied draft field falls back to the remembered
    // launch, then to blank: the page still holds the last launch's session name, which sortie refuses twice.
    const saved = draft[k] || last[k];
    input.value = typeof saved === "string" ? saved : k === "count" ? "1" : "";
  }
  syncLaunchFields();
  fillPresets("");
  syncLaunchCount();
  setStatus("launch-status", "");
  const dialog = $<HTMLDialogElement>("launch");
  showDialogRestoringFocus(dialog, opener);
  (form.elements.namedItem("dir") as HTMLInputElement).focus();
  return true;
}

function launchSpec(f: HTMLFormElement): Record<string, unknown> {
  const d = new FormData(f);
  const s = (k: string) => String(d.get(k) ?? "").trim();
  const backend = s("backend");
  const profile = s("profile");
  const count = Number(d.get("count") ?? 1);
  // NFC-folded like the clone lookup above: the select value is built from the current
  // `customs` names, but a value carried in from a preset/clone spelling (NFD) must still
  // resolve to its profileFile instead of launching with neither profile nor file.
  const custom = profile.startsWith("custom:") ? customs.find((c) => `custom:${c.name}`.normalize("NFC") === profile.normalize("NFC")) : undefined;
  return {
    dir: s("dir"),
    backend,
    host: backend === "ssh" ? s("host") : "",
    provider: backend === "provider" ? s("provider") : "",
    profile: custom ? "" : profile,
    profileFile: custom?.path ?? "",
    envFile: supportsEnvFile(profile) ? s("envFile") : "",
    image: supportsImage(profile) ? s("image") : "",
    message: cloudBackend(backend) ? s("message") : "",
    name: meta?.sessionName && count === 1 ? s("name") : "",
    labels: meta?.labels && s("labels") ? s("labels").split("\n").map((x) => x.trim()).filter(Boolean) : [],
    rendezvous: meta?.rendezvous?.length && cloudBackend(backend) ? s("rendezvous") : "",
    keep: d.get("keep") === "on",
    ttlSeconds: s("ttlSeconds") ? Number(s("ttlSeconds")) : undefined,
    args: supportsArgs(profile) && s("args") ? s("args").split("\n").map((x) => x.trim()).filter(Boolean) : [],
  };
}

/** True while a launch from this dialog is in flight: a second submit (Enter then click) must not spawn a duplicate fleet. */
let launching = false;
/**
 * Idempotency keys per logical submit, held across retries: a lost response retried
 * by pressing Launch again reuses the same key (server replays), while a changed
 * payload or a completed submit mints a new one.
 */
const launchSubmit = { key: "", payload: "" };
// Release and update scopes are session ids, dropped once that machine leaves the fleet (`refreshFleet`).
const releaseSubmits = new Map<string, { key: string; payload: string }>();
const updateSubmits = new Map<string, { key: string; payload: string }>();
const pullSubmits = new Map<string, { key: string; payload: string }>();
const pruneSubmits = new Map<string, { key: string; payload: string }>();
// Nomad scopes are `nomad:<job>:<action>`: no session id, so never in a map a fleet poll prunes.
const nomadSubmits = new Map<string, { key: string; payload: string }>();
// Profile scopes are `profile-put:<name>` / `profile-delete:<name>`.
const profileSubmits = new Map<string, { key: string; payload: string }>();

/** Production submit-key mint (see `submitKey`). */
const mintSubmitKey: () => string = () => crypto.randomUUID();
/** Test/simulation seam: pass a counter `mint` to `submitKey` so one seed replays every key. Production omits it and mints from `crypto.randomUUID()`; the key is never a credential (the session token is minted server-side). */
function submitKey(map: Map<string, { key: string; payload: string }> | { key: string; payload: string }, scope: string, payload: string, mint: () => string = mintSubmitKey): string {
  const entry = map instanceof Map ? (map.get(scope) ?? { key: "", payload: "" }) : map;
  if (!entry.key || entry.payload !== payload) {
    entry.key = mint();
    entry.payload = payload;
  }
  if (map instanceof Map) map.set(scope, entry);
  return entry.key;
}
function clearSubmitKey(map: Map<string, { key: string; payload: string }> | { key: string; payload: string }, scope: string): void {
  if (map instanceof Map) map.delete(scope);
  else {
    map.key = "";
    map.payload = "";
  }
}
/**
 * Release a held submit key after a failed attempt only when the failure proves the
 * server never executed: an `ApiError` of kind `network` or `protocol` may mean the
 * response was lost after the operation ran, so the key stays held and the retry
 * replays server-side instead of executing twice. Any other failure (an HTTP error
 * reply, a local throw) settled without running, so the next submit mints fresh.
 */
function releaseSubmitKey(map: Map<string, { key: string; payload: string }> | { key: string; payload: string }, scope: string, error: unknown): void {
  if (!(error instanceof ApiError) || !["network", "protocol"].includes(error.kind)) clearSubmitKey(map, scope);
}

async function launch(f: HTMLFormElement) {
  if (launching) { setStatus("launch-status", "A launch is already running. Wait for it to finish, then press Launch again.", "bad"); return; }
  launching = true;
  const go = $<HTMLButtonElement>("launch-go");
  const label = go.textContent;
  setBusy(go, true);
  go.textContent = "Launching…";
  try {
    await launchOnce(f);
  } finally {
    launching = false;
    setBusy(go, false);
    go.textContent = label;
  }
}

async function launchOnce(f: HTMLFormElement) {
  const spec = launchSpec(f);
  const d = new FormData(f);
  const attach = d.get("attach") === "on";
  storeSet(LAUNCH_KEY, JSON.stringify(Object.fromEntries(["backend", "profile", ...LAUNCH_REMEMBERED].map((k) => [k, String(d.get(k) ?? "")]))));
  const count = Number(d.get("count"));
  if (count > 1 || !attach) return queueLaunch(spec, count);
  const before = new Set(items.map((i) => i.id));
  // Local checkout path: split on either separator so a Windows path titles correctly.
  const termDock = await dock().catch((e: unknown) => {
    console.warn("sortie-manager: terminal import failed", e);
    return null;
  });
  if (!termDock) {
    // The launch dialog is closed by submit, so `launch-status` inside it reads as
    // silence: the fleet-page line (and its toast) is the one the user is looking at.
    activity.toast("Could not launch: the terminal failed to load, so nothing was started. Reload the page, then Launch again.", "failed");
    setStatus("fleet-action-status", "Could not launch: the terminal failed to load, so nothing was started. Reload the page, then Launch again.", "bad");
    return;
  }
  // One key per submit, held across retries (see `submitKey`): a reconnected or
  // retried socket for this submit is refused server-side instead of provisioning twice.
  const payload = JSON.stringify(spec);
  let code: number | null;
  try {
    code = await termDock.open(`launch ${String(spec.dir).split(/[/\\]/).filter(Boolean).pop()}`, "/ws/launch", { spec: payload, idem: submitKey(launchSubmit, "launch", payload) });
  } catch (e) {
    // The pane never opened. A client-side throw (terminal setup) happened before any
    // socket existed, so nothing launched and the key may go; a socket that closed
    // without an exit frame resolves null below and keeps its key there instead.
    clearSubmitKey(launchSubmit, "launch");
    activity.toast(`Could not launch: ${errMessage(e)}. Press Launch to try again.`, "failed");
    setStatus("fleet-action-status", `Could not launch: ${errMessage(e)}. Press Launch to try again.`, "bad");
    return;
  }
  await refreshFleet();
  if (code !== 0) {
    // No exit frame (null: the socket closed mid-launch) or a client killed by signal (128 and
    // up: the server's provisioning cap) may still have launched: keep the key so a resubmit
    // cannot provision twice. Any other exit is sortie's own answer, and the server refuses its
    // key for 10 minutes more, so the "try again" below needs a fresh one.
    const lost = code === null || code > 127;
    if (!lost) clearSubmitKey(launchSubmit, "launch");
    // The terminal tab already shows the launch output; name it here too, or a refused
    // launch reads as nothing happened once the dialog closes.
    setStatus("fleet-action-status", lost ? "Launch outcome unknown: the terminal closed without reporting. Check the fleet, and if the new machine is not listed, press Launch to resubmit; resubmitting keeps the same key and will not start it twice." : `Launch failed (exit ${code}). See the terminal output, fix the problem, then press Launch to try again.`, "bad");
    return;
  }
  clearSubmitKey(launchSubmit, "launch"); // completed: the next submit is a new logical launch
  storeSet(LAUNCH_DRAFT_KEY, "{}"); // launched: the remembered last launch, not this draft, seeds the next open
  const [fresh, other] = items.filter((i) => !before.has(i.id));
  // The queue or another tab can add machines meanwhile and nothing ties one to this launch: never attach to a guess.
  if (other) setStatus("fleet-action-status", "Launched. Other machines appeared too, so pick yours to attach.", "good");
  else if (fresh) {
    if (selected !== fresh.id) select(fresh.id, true); // already picked while it started: select() would toggle it off
    if (attach) void term("attach");
  }
}

let showProvisioning: ((opener?: HTMLElement | null) => void) | undefined;
async function openProvisioning(opener?: HTMLElement | null) {
  const { provisioningPanel } = await import("./provisioning.ts");
  showProvisioning ??= provisioningPanel(api, () => void refreshFleet(), browserTimers);
  showProvisioning(opener);
}

async function queueLaunch(spec: Record<string, unknown>, count: number) {
  const payload = JSON.stringify({ spec, count });
  try {
    await api("provisioning", { method: "POST", headers: { "idempotency-key": submitKey(launchSubmit, "launch", payload) }, body: payload });
    clearSubmitKey(launchSubmit, "launch");
    storeSet(LAUNCH_DRAFT_KEY, "{}");
    setStatus("fleet-action-status", `Submitted ${count} ${count === 1 ? "machine" : "machines"} to the provisioning queue`, "good");
    void guard(openProvisioning(), "fleet-action-status");
  } catch (e) {
    releaseSubmitKey(launchSubmit, "launch", e);
    // The launch dialog already closed, so the next step is reopening it; a network/protocol failure keeps the submit key, so the resubmit replays instead of provisioning twice.
    setStatus("fleet-action-status", `Could not launch: ${errMessage(e)}. Press Launch machine to reopen the form, correct it and submit again.`, "bad");
  }
}

function presetForm(): PresetForm {
  const { PRESET_TEXT_FIELDS, PRESET_OPTIONAL_TEXT_FIELDS } = launchPresets;
  const d = new FormData($<HTMLFormElement>("launch-form"));
  const s = (k: string) => String(d.get(k) ?? "");
  const optional = Object.fromEntries(PRESET_OPTIONAL_TEXT_FIELDS.flatMap((k) => (s(k) ? [[k, s(k)]] : []))) as Partial<Record<(typeof PRESET_OPTIONAL_TEXT_FIELDS)[number], string>>;
  return {
    ...(Object.fromEntries(PRESET_TEXT_FIELDS.map((k) => [k, s(k)])) as Record<(typeof PRESET_TEXT_FIELDS)[number], string>),
    ...optional,
    keep: d.get("keep") === "on",
    count: Number(d.get("count")),
    attach: $<HTMLInputElement>("launch-attach").checked,
    ...(s("ttlSeconds") ? { ttlSeconds: Number(s("ttlSeconds")) } : {}),
  };
}

function fillPresets(chosen: string) {
  const { list: all } = storedPresets();
  fillSelect($("launch-preset"), [["", "None"], ...all.map((p) => [p.name, p.name] as [string, string])], chosen);
  $<HTMLButtonElement>("preset-delete").disabled = !$<HTMLSelectElement>("launch-preset").value;
  $("preset-name-row").hidden = true;
}

function applyPreset(name: string) {
  const { parsePresets, presetName, PRESET_TEXT_FIELDS, PRESET_OPTIONAL_TEXT_FIELDS } = launchPresets;
  $<HTMLButtonElement>("preset-delete").disabled = !name;
  const p = parsePresets(storeGet(PRESETS_KEY)).find((x) => presetName(x.name) === presetName(name));
  if (!name || !p) { setStatus("launch-status", ""); return; }
  const form = $<HTMLFormElement>("launch-form");
  // Selects (backend/profile) take the offered spelling when the preset's value matches
  // NFC-folded: a hand-edited or imported preset spelling the profile NFD would otherwise
  // set the select to "" and silently launch whichever profile the empty value names.
  for (const k of PRESET_TEXT_FIELDS) {
    const elx = form.elements.namedItem(k) as HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;
    const offered = elx instanceof HTMLSelectElement ? [...elx.options].map((o) => o.value).find((v) => v.normalize("NFC") === p.form[k].normalize("NFC")) : undefined;
    elx.value = offered ?? p.form[k];
  }
  for (const k of PRESET_OPTIONAL_TEXT_FIELDS) {
    const elx = form.elements.namedItem(k) as HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement | null;
    if (elx) elx.value = p.form[k] ?? "";
  }
  (form.elements.namedItem("keep") as HTMLInputElement).checked = p.form.keep;
  $<HTMLInputElement>("launch-count").value = String(p.form.count ?? 1);
  $<HTMLInputElement>("launch-attach").checked = p.form.attach ?? true;
  const ttl = form.elements.namedItem("ttlSeconds") as HTMLInputElement | null;
  if (ttl) ttl.value = p.form.ttlSeconds === undefined ? "" : String(p.form.ttlSeconds);
  syncLaunchCount();
  syncLaunchFields();
  // a select keeps no value it has no option for: a removed backend or custom profile
  const gone = (["backend", "profile"] as const).filter((k) => $<HTMLSelectElement>(`launch-${k}`).value.normalize("NFC") !== p.form[k].normalize("NFC"));
  setStatus("launch-status", gone.length ? `Preset ${name}: ${gone.map((k) => `${k} ${p.form[k]}`).join(", ")} no longer offered` : "", gone.length ? "bad" : "");
}

// Point a field at its status line without dropping a static hint it already carries
// (WCAG 3.3.1/1.3.1): a plain set would overwrite e.g. #profile-name-hint.
function describeByStatus(field: HTMLElement, statusId: string): void {
  const ids = new Set((field.getAttribute("aria-describedby") ?? "").split(/\s+/).filter(Boolean));
  ids.add(statusId);
  field.setAttribute("aria-describedby", [...ids].join(" "));
}

function savePresetAs() {
  const { savePreset, trashPreset, parseTrash, presetName } = launchPresets;
  const nameEl = $<HTMLInputElement>("preset-name");
  const name = nameEl.value.trim();
  if (refuseCorruptPresets() || refuseCorruptTrash()) { nameEl.setAttribute("aria-invalid", "true"); describeByStatus(nameEl, "launch-status"); nameEl.focus(); return; }
  try {
    const list = storedPresets().list;
    const next = savePreset(list, name, presetForm());
    // Preserve the version an overwrite would destroy, like a profile save (src/profiles.ts):
    // a same-name save replaces the stored form with no other copy, so a fat-fingered or buggy
    // overwrite is unrecoverable past this point. A failed trash write refuses the save with the
    // prior preset still listed (docs/recovery.md); an identical re-save trashes nothing. The name
    // is valid by now (savePreset threw otherwise), and the prior lookup folds NFC like savePreset.
    const prior = list.find((p) => presetName(p.name) === presetName(name));
    const replacement = next.find((p) => presetName(p.name) === presetName(name));
    if (prior && replacement && JSON.stringify(prior.form) !== JSON.stringify(replacement.form)
      && !storeSet(PRESET_TRASH_KEY, JSON.stringify(trashPreset(parseTrash(storeGet(PRESET_TRASH_KEY)), prior)))) {
      throw new Error("browser storage is unavailable, so no restore copy of the prior preset could be kept. The prior preset is still listed; allow this site to store data");
    }
    if (!storeSet(PRESETS_KEY, JSON.stringify(next))) throw new Error("browser storage is unavailable");
  } catch (e) {
    setStatus("launch-status", `Could not save the preset: ${errMessage(e)}. Press Save preset to try again.`, "bad");
    nameEl.setAttribute("aria-invalid", "true");
    describeByStatus(nameEl, "launch-status");
    nameEl.focus();
    return;
  }
  nameEl.removeAttribute("aria-invalid");
  const ids = (nameEl.getAttribute("aria-describedby") ?? "").split(/\s+/).filter((id) => id && id !== "launch-status");
  if (ids.length) nameEl.setAttribute("aria-describedby", ids.join(" "));
  else nameEl.removeAttribute("aria-describedby");
  fillPresets(name);
  setStatus("launch-status", `Saved preset ${name}`, "good");
}

async function deleteChosenPreset() {
  const { deletePreset, trashPreset, parseTrash, presetName } = launchPresets;
  const name = $<HTMLSelectElement>("launch-preset").value;
  if (!name || !(await ask(`Delete preset ${name}?`, "The form keeps its values; only the saved preset goes. It stays in the browser trash for restore.", "Delete", true))) { if (name) setStatus("launch-status", `Delete cancelled. Preset ${name} is still listed. Press Delete preset to delete it.`); return; }
  const delBtn = $<HTMLButtonElement>("preset-delete");
  delBtn.disabled = true;
  delBtn.setAttribute("aria-busy", "true");
  try {
    if (refuseCorruptPresets() || refuseCorruptTrash()) return;
    const list = storedPresets().list;
    const victim = list.find((p) => presetName(p.name) === presetName(name));
    // Soft-delete first, like a profile trash move: if the trash write
    // fails the delete refuses and the preset stays listed, never gone
    // past its only in-browser restore point (docs/recovery.md).
    if (victim && !storeSet(PRESET_TRASH_KEY, JSON.stringify(trashPreset(parseTrash(storeGet(PRESET_TRASH_KEY)), victim)))) {
      setStatus("launch-status", "Could not delete the preset: browser storage is unavailable, so no restore copy could be kept. The preset is still listed; allow this site to store data, then press Delete preset again.", "bad");
      return;
    }
    if (!storeSet(PRESETS_KEY, JSON.stringify(deletePreset(list, name)))) {
      setStatus("launch-status", "Could not delete the preset: browser storage is unavailable. The preset is still listed (and kept in the trash); allow this site to store data, then press Delete preset again.", "bad");
      return;
    }
    fillPresets("");
    setStatus("launch-status", `Deleted preset ${name}`);
  } finally {
    delBtn.disabled = !$<HTMLSelectElement>("launch-preset").value;
    delBtn.removeAttribute("aria-busy");
  }
}

function exportPresets() {
  const { serializePresets } = launchPresets;
  if (refuseCorruptPresets()) return;
  // Exporting an empty list downloads `[]`, which import reads as a no-op merge:
  // the "Exported presets" line looked like a completed backup with nothing in it.
  // Name the empty state instead, like every other empty surface in the dialog.
  const list = storedPresets().list;
  if (!list.length) { setStatus("launch-status", "No presets to export. Save a preset first, then Export presets."); return; }
  const blob = new Blob([serializePresets(list)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  // The revoke timer is armed in `finally`: a `link.click()` throw otherwise
  // leaks this URL for the page's life and the export never names itself.
  try {
    const link = document.createElement("a");
    link.href = url;
    link.download = "sortie-manager-presets.json";
    link.click();
  } finally {
    browserTimers.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  setStatus("launch-status", "Exported presets as sortie-manager-presets.json.");
}

// Presets live only in this browser's localStorage; an exported file is the
// off-browser backup (docs/recovery.md). Import merges by name through the
// same parse gate as stored data, so a corrupt file refuses loudly instead
// of silently restoring nothing.
async function importPresets(file: File) {
  const { decodePresetBytes, mergePresets, parseTrash, trashPreset, presetName } = launchPresets;
  if (refuseCorruptPresets() || refuseCorruptTrash()) return;
  let merged: ReturnType<typeof mergePresets>;
  try {
    // Fatal UTF-8 (`decodePresetBytes`), not `file.text()`: the latter decodes
    // lossily, so a latin-1 backup merged as U+FFFD names instead of refusing.
    merged = mergePresets(storedPresets().list, decodePresetBytes(new Uint8Array(await file.arrayBuffer())));
  } catch (e) {
    // `mergePresets` never throws (it returns null on a bad backup); the only
    // throw left is reading the chosen file. Naming it
    // as an invalid backup sent the user to re-export a good file while the
    // real fault — an unreadable file handle — stayed hidden.
    setStatus("launch-status", `Could not import presets: that file could not be read (${errMessage(e)}). Pick the backup file again, then Import it.`, "bad");
    return;
  }
  if (!merged) {
    // A mistaken-delete restore rides the same import: an exported file is
    // the backup unit, but the in-browser trash (docs/recovery.md) is the
    // first restore point — when the chosen file is invalid, offer the
    // newest trashed copy of a preset this browser no longer lists, if any.
    const trash = parseTrash(storeGet(PRESET_TRASH_KEY));
    const live = new Set(storedPresets().list.map((p) => p.name));
    const restored = [...trash].reverse().find((p) => !live.has(p.name));
    if (restored) {
      setStatus("launch-status", `Could not import that file: it is not a valid presets backup. Export the current presets file again, then Import it. (Deleted preset ${restored.name} is still kept in the browser trash; re-save a preset with that name to restore it.)`, "bad");
      return;
    }
    setStatus("launch-status", "Could not import presets: that file is not a valid presets backup. Export the current presets file again, then Import it.", "bad");
    return;
  }
  // Preserve the live form an import overwrites (import wins by name): trash it
  // first, and refuse the import whole if that write fails (docs/recovery.md).
  // Identical forms trash nothing.
  const existingBefore = storedPresets().list;
  const before = new Set(existingBefore.map((p) => presetName(p.name)));
  const overwritten = existingBefore.filter((p) => {
    const incoming = merged.find((q) => presetName(q.name) === presetName(p.name));
    return incoming && JSON.stringify(incoming.form) !== JSON.stringify(p.form);
  });
  if (overwritten.length) {
    let trash = parseTrash(storeGet(PRESET_TRASH_KEY));
    for (const p of overwritten) trash = trashPreset(trash, p);
    if (!storeSet(PRESET_TRASH_KEY, JSON.stringify(trash))) {
      setStatus("launch-status", "Could not import presets: browser storage is unavailable, so no restore copy of the presets being replaced could be kept. Nothing was changed; allow this site to store data, then Import again.", "bad");
      return;
    }
  }
  if (!storeSet(PRESETS_KEY, JSON.stringify(merged))) {
    setStatus("launch-status", "Could not import presets: browser storage is unavailable, so nothing was saved. Allow this site to store data, then Import again.", "bad");
    return;
  }
  fillPresets("");
  // The merged count alone read as "this file added N" for a backup that only
  // restated what is already saved; naming how many names were new (merge by
  // name, lib presets.ts `mergePresets`) says what the import actually did.
  const added = merged.filter((p) => !before.has(presetName(p.name))).length;
  setStatus("launch-status", `Imported presets: ${merged.length} saved (${added} added).`, "good");
}

function syncLaunchCount() {
  // attaching follows one machine's terminal tab; copies have none. The label says
  // why the checkbox is dimmed (WCAG 3.3.1), so a disabled control is never unexplained.
  const many = Number($<HTMLInputElement>("launch-count").value) > 1;
  const attach = $<HTMLInputElement>("launch-attach");
  const timed = Boolean(meta?.launchLimits?.maxTtlSeconds || document.querySelector<HTMLInputElement>("#launch-ttl")?.value);
  attach.disabled = many || timed;
  // The hint explains the dimmed state (WCAG 3.3.1); describe it only while shown, or every SR hears it at count=1.
  if (attach.disabled) attach.setAttribute("aria-describedby", "launch-attach-hint");
  else attach.removeAttribute("aria-describedby");
  const hint = $("launch-attach-hint");
  hint.hidden = !attach.disabled;
  hint.textContent = timed ? "Timed workloads start detached." : "Attach needs one machine: with several, no terminals open.";
  const nameInput = document.getElementById("launch-name") as HTMLInputElement | null;
  if (nameInput) nameInput.disabled = many;
}

/** The script/name as last loaded or saved; null means the blank starter. Dirty edits name themselves here. */
let profileLoaded: { name: string; script: string } | null = null;
function syncProfileUnsaved() {
  const row = document.getElementById("profile-unsaved-row");
  if (!row) return;
  const form = $<HTMLFormElement>("profiles-form");
  const name = (form.elements.namedItem("name") as HTMLInputElement).value;
  const script = (form.elements.namedItem("script") as HTMLTextAreaElement).value;
  const dirty = profileLoaded ? name !== profileLoaded.name || script !== profileLoaded.script : name.trim() !== "" || script !== "#!/usr/bin/env bash\nset -euo pipefail\n";
  row.hidden = !dirty;
  return dirty;
}

async function openProfiles(keepEdit = false, opener?: HTMLElement | null) {
  const gen = ++customsGen;
  const r = await api<{ builtin: string[]; custom: Custom[] }>("profiles");
  if (gen !== customsGen) return; // a newer fetch owns `customs` now
  customs = r.custom;
  $("builtin-profiles").textContent = r.builtin.join(", ");
  const form = $<HTMLFormElement>("profiles-form");
  const nameEl = form.elements.namedItem("name") as HTMLInputElement;
  const scriptEl = form.elements.namedItem("script") as HTMLTextAreaElement;
  if (!keepEdit) {
    nameEl.value = "";
    scriptEl.value = "#!/usr/bin/env bash\nset -euo pipefail\n";
    profileLoaded = null;
    setStatus("profile-status", "");
    $<HTMLButtonElement>("profile-delete").disabled = true;
  } else if (nameEl.value) {
    const found = customs.find((c) => c.name.normalize("NFC") === nameEl.value.normalize("NFC"));
    if (found) profileLoaded = { name: found.name, script: found.script };
  }
  syncProfileUnsaved();
  $("custom-profiles").replaceChildren(
    ...(customs.length
      ? customs.map((c) => {
          const b = el("button", { type: "button" }, c.name);
          if (keepEdit && nameEl.value.normalize("NFC") === c.name.normalize("NFC")) b.setAttribute("aria-current", "true");
          b.addEventListener("click", async () => {
            // Loading another profile replaces the editor; unsaved edits are lost silently otherwise.
            // A native confirm prompt cannot run inside the modal Profiles dialog (focus is trapped
            // behind it and the return path is inconsistent), so use the styled ask() dialog,
            // which stacks above it and returns focus to this button (WCAG 2.1.1, 2.4.3).
            if (syncProfileUnsaved() && !(await ask("Discard unsaved profile edits and load this profile?", "The unsaved edits to the profile in the editor are lost.", "Discard edits", true))) { setStatus("profile-status", `Load cancelled. The unsaved profile edits are kept. Press ${c.name} again to load it and discard them.`); return; }
            profileLoaded = { name: c.name, script: c.script };
            nameEl.value = c.name;
            scriptEl.value = c.script;
            syncProfileUnsaved();
            $<HTMLButtonElement>("profile-delete").disabled = false;
            setStatus("profile-status", `${c.path}, loaded for editing`);
            for (const l of $("custom-profiles").querySelectorAll<HTMLButtonElement>("button")) l.removeAttribute("aria-current");
            b.setAttribute("aria-current", "true");
          });
          return el("li", {}, b);
        })
      : [el("li", { className: "hint" }, "No scripts yet. Type a name and script, then Save.")]),
  );
  const dialog = $<HTMLDialogElement>("profiles");
  if (!dialog.open) {
    showDialogRestoringFocus(dialog, opener);
  }
  (form.elements.namedItem("name") as HTMLInputElement).focus();
}

async function saveProfile(remove: boolean) {
  const saveBtn = $<HTMLButtonElement>("profile-save");
  const delBtn = $<HTMLButtonElement>("profile-delete");
  if (saveBtn.disabled) return;
  saveBtn.disabled = delBtn.disabled = true;
  const form = $<HTMLFormElement>("profiles-form");
  const nameEl = form.elements.namedItem("name") as HTMLInputElement;
  const name = nameEl.value.trim();
  const script = (form.elements.namedItem("script") as HTMLTextAreaElement).value;
  const busyBtn = remove ? delBtn : saveBtn;
  const busyLabel = busyBtn.textContent;
  busyBtn.setAttribute("aria-busy", "true");
  busyBtn.textContent = remove ? "Deleting…" : "Saving…";
  const unbusy = () => {
    busyBtn.removeAttribute("aria-busy");
    busyBtn.textContent = busyLabel;
    saveBtn.disabled = false;
    delBtn.disabled = !name;
  };
  // Save/Delete are button clicks, so the name pattern never runs natively (unlike the
  // launch submit path): name the first validity failure in the live status, mark the
  // field invalid, and focus it instead of round-tripping a server reject (WCAG 3.3.1/3.3.3).
  // Delete with no name keeps its pick-a-profile wording below, so only these gates run here.
  if ((!remove && !name) || ((remove ? name : name || script) && !nameEl.checkValidity())) {
    const why = !name || nameEl.validity.valueMissing ? "is required"
      : nameEl.validity.patternMismatch ? "must be lowercase letters, digits and hyphens, up to 40 characters, starting with a letter or digit"
      : "is not valid yet";
    setStatus("profile-status", `Profile name ${why}. Fix it, then ${remove ? "delete" : "save"} again.`, "bad");
    nameEl.setAttribute("aria-invalid", "true");
    describeByStatus(nameEl, "profile-status");
    nameEl.focus();
    unbusy();
    return;
  }
  try {
    if (remove) {
      if (!name) {
        setStatus("profile-status", "pick a saved profile on the left first", "bad");
        nameEl.setAttribute("aria-invalid", "true");
        describeByStatus(nameEl, "profile-status");
        nameEl.focus();
        unbusy();
        return;
      }
      if (!(await ask(`Delete the profile ${name}?`, "The script file is removed from your profiles directory.", "Delete", true))) { unbusy(); setStatus("profile-status", `Delete cancelled. The profile ${name} is kept. Press Delete profile to delete it.`); return; }
      const delPayload = "{}";
      await api(`profiles/${encodeURIComponent(name)}`, { method: "DELETE", headers: { "idempotency-key": submitKey(profileSubmits, `profile-delete:${name}`, delPayload) }, body: delPayload });
      clearSubmitKey(profileSubmits, `profile-delete:${name}`);
      setStatus("profile-status", `Deleted ${name}`, "good");
      profileLoaded = null;
    } else {
      const putPayload = JSON.stringify({ script });
      const p = await api<Custom>(`profiles/${encodeURIComponent(name)}`, { method: "PUT", headers: { "idempotency-key": submitKey(profileSubmits, `profile-put:${name}`, putPayload) }, body: putPayload });
      clearSubmitKey(profileSubmits, `profile-put:${name}`);
      setStatus("profile-status", `Saved ${p.path}`, "good");
      profileLoaded = { name: p.name, script: p.script };
      nameEl.removeAttribute("aria-invalid");
      nameEl.setAttribute("aria-describedby", "profile-name-hint");
    }
  } catch (e) {
    // A lost response keeps its key, so the retry replays instead of re-trashing
    // (save) or re-deleting (delete) past the restore point.
    releaseSubmitKey(profileSubmits, remove ? `profile-delete:${name}` : `profile-put:${name}`, e);
    setStatus("profile-status", `Could not ${remove ? "delete" : "save"} the profile: ${errMessage(e)}. Press ${remove ? "Delete profile" : "Save profile"} to try again.`, "bad");
    // Validation-style failures name the field: mark it invalid and move focus there (WCAG 3.3.1, 3.3.3).
    // Delete: focus was on the clicked Delete button, which the catch re-enables
    // below; leaving it there keeps the retry one press away, so only save moves.
    if (!remove) {
      nameEl.setAttribute("aria-invalid", "true");
      describeByStatus(nameEl, "profile-status");
      nameEl.focus();
    }
    unbusy();
    return;
  }
  unbusy();
  // Stay in the editor with the saved script; closing first would strand the user at the fleet.
  if (remove) {
    nameEl.value = "";
    (form.elements.namedItem("script") as HTMLTextAreaElement).value = "#!/usr/bin/env bash\nset -euo pipefail\n";
    delBtn.disabled = true;
  }
  syncProfileUnsaved();
  await openProfiles(true);
}

async function boot() {
  const pulse = "M2 12h5l3-9 4 18 3-9h5";
  const layers = "M12 3 2 8l10 5 10-5z M2 12l10 5 10-5M2 16l10 5 10-5";
  const shield = "M12 3 4 6v5q0 6 8 10 8-4 8-10V6z M8.5 11.5l2.5 2.5 5-5";
  const bin = "M3 6h18M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7m4-7v7";
  for (const [id, path] of Object.entries({
    overview: "M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z",
    "open-resources": pulse,
    "jump-telemetry": pulse,
    "open-provisioning": "M3 6h12M3 12h8M3 18h6M21 15a5 5 0 1 1-10 0 5 5 0 1 1 10 0M16 12v3l2 1",
    "open-profiles": layers,
    "profiles-title": layers,
    "open-doctor": shield,
    "doctor-title": shield,
    "open-nomad": "M4 19V5l16 14V5",
    "launch-title": "M12 4v16M4 12h16",
    "map-title": "M9 3h6v5H9z M3 16h6v5H3z M15 16h6v5h-6z M12 8v4M6 16v-4h12v4",
    "fleet-title": "M3 4h18v12H3z M8 20h8M12 16v4",
    "refresh-fleet": "M21 10a9 9 0 1 0-2 8M21 4v6h-6",
    prune: bin,
  })) $(id).prepend(icon(path));
  defined(document.querySelector("#totals .kpi-name")).prepend(icon("M3 18a10 10 0 1 1 18 0M12 15l5-6M3 18h18"));
  $("jump-telemetry").onclick = () => {
    const title = $("telemetry-title");
    title.focus({ preventScroll: true });
    const machine = $("machine");
    const header = defined(machine.querySelector("header"));
    if (getComputedStyle(header).position === "sticky") {
      machine.scrollTop += title.getBoundingClientRect().top - header.getBoundingClientRect().bottom - 12;
    } else title.scrollIntoView({ block: "start" });
  };
  $("overview").onclick = () => {
    if (selected) void deselect();
    $("machine").scrollTop = 0;
    $("machine-title").focus();
  };
  const logDetails = $<HTMLDetailsElement>("log-search");
  const timelineDetails = $<HTMLDetailsElement>("job-timeline");
  function loadOperations() {
    if (!logDetails.open && !timelineDetails.open) return;
    logDetails.removeEventListener("toggle", loadOperations);
    timelineDetails.removeEventListener("toggle", loadOperations);
    void import("./operations.ts").then(({ mountOperations }) => mountOperations(api, () => selected, localTime)).catch((e: unknown) => {
      setStatus("action-status", `Could not open manager logs or job timeline: ${errMessage(e)}. Close and reopen the panel to try again.`, "bad");
      logDetails.addEventListener("toggle", loadOperations);
      timelineDetails.addEventListener("toggle", loadOperations);
    });
  }
  logDetails.addEventListener("toggle", loadOperations);
  timelineDetails.addEventListener("toggle", loadOperations);
  // Activity stamps read the same server-anchored instant as `since` ages: the browser wall clock alone would stamp a fleet event by its skew (see ServerClock).
  activity = new Activity(select, () => serverClock.now(browserClocks.wall(), browserClocks.mono()), browserTimers);
  // Meta and the fleet fetch in parallel: the head preloads both, but boot used to await meta before
  // the first sessions poll below, waterfalling the fleet behind a response it does not need.
  // Fleet rendering tolerates meta unset (version suffix omitted until it lands); dialogs that
  // read meta await this promise first. A failed meta is fatal only here: no later poll refetches
  // it, so boot still stops with the retry rather than installing timers that would crash on read.
  const metaReady = (async (): Promise<boolean> => {
    try {
      meta = await api<Meta>("meta");
      showFleetCount();
      if (meta.metricHistory) {
        const button = el("button", { type: "button" }, icon("M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M12 7v5l3 2"), "History");
        // Mount once, like Nomad/Resources/Provisioning: a remount per first
        // click would append a fresh dialog (and its ResizeObserver, which
        // disconnects only on close) to the body on every reopen cycle the
        // button reset survived, accumulating one orphan dialog per mount.
        let openHistory: ((opener?: HTMLElement | null) => void) | undefined;
        button.onclick = async () => {
          button.disabled = true;
          try {
            openHistory ??= (await import("./history.ts")).mountHistory(api);
            openHistory(button);
          } catch (error) {
            activity.toast(`Could not open History: ${errMessage(error)}. Press History to try again.`, "failed");
          } finally { button.disabled = false; }
        };
        document.querySelector(".bar-actions")?.append(button);
      }
      if (meta.nomadJobs?.length) setupNomad(meta.nomadJobs);
      return true;
    } catch (e) {
      bootFailed = true;
      fleetFailed = true;
      renderFleet();
      // A failed boot never installs the poll timers, so this is a dead end unless the page says how onward: reload (the startup link's cookie, if still valid, signs straight back in).
      const retry = el("button", { type: "button", className: "mini" }, "Retry");
      retry.addEventListener("click", () => location.reload());
      $("fleet-count").replaceChildren(`startup failed: ${errMessage(e)} `, retry);
      return false;
    }
  })();
  bootMeta = metaReady;
  syncModeRadios();
  for (const r of document.querySelectorAll<HTMLInputElement>('input[name="render"]')) {
    r.addEventListener("change", () => {
      storeSet(MODE_KEY, r.value);
      void mountGraphics().catch((e: unknown) => console.warn("sortie-manager: graphics mount failed", e));
    });
  }
  // Fleet first: the GPU chunk (three.js, ~208 KB brotli) must not hold the fleet list
  // hostage. Paint potato immediately, then upgrade in place when (if) the GPU chunk lands;
  // renderFleet also draws the topology against whatever renderer is mounted.
  const graphics = mountGraphics();
  void graphics;
  warmDockOnIntent();
  // dataset.act is the DOM boundary (a string); the cast names the closed set act() switches on, so a bad data-act fails tsc at a new arm instead of silently falling through.
  for (const b of document.querySelectorAll<HTMLButtonElement>("[data-act]")) b.addEventListener("click", () => void guard(act(b.dataset.act as MachineAction, b), "action-status"));
  const filter = $<HTMLInputElement>("fleet-filter");
  $("clear-filters").addEventListener("click", clearFilters);
  filter.addEventListener("input", () => {
    fleetQuery = filter.value;
    renderFleet();
  });
  for (const chip of $("state-chips").querySelectorAll<HTMLButtonElement>("button")) {
    chip.addEventListener("click", () => {
      const lamp = chip.dataset.lamp as Lamp;
      stateFilter = stateFilter === lamp ? null : lamp;
      renderFleet();
    });
  }
  view.onchange = () => changeView(view.value);
  const group = $<HTMLSelectElement>("fleet-group");
  const sort = $<HTMLSelectElement>("fleet-sort");
  group.value = groupBy;
  sort.value = sortBy;
  group.addEventListener("change", () => {
    groupBy = group.value as GroupBy;
    storeSet(GROUP_KEY, groupBy);
    collapsed.clear();
    renderFleet();
  });
  sort.addEventListener("change", () => {
    sortBy = sort.value as SortBy;
    storeSet(SORT_KEY, sortBy);
    renderFleet();
  });
  $<HTMLInputElement>("check-all").addEventListener("change", (e) => {
    const on = (e.target as HTMLInputElement).checked;
    for (const i of visibleItems()) {
      if (on) checked.add(i.id);
      else checked.delete(i.id);
    }
    renderFleet();
  });
  $("bulk-pull").addEventListener("click", () => void bulk("pull"));
  $("bulk-release").addEventListener("click", () => void bulk("release"));
  $("bulk-check").addEventListener("click", () => void bulk("check"));
  $("bulk-update").addEventListener("click", () => void bulk("update"));
  $("bulk-cancel").addEventListener("click", () => {
    bulkCancel?.abort();
    syncBulk();
  });
  $("bulk-retry").addEventListener("click", () => {
    if (bulkRetry) void bulk(bulkRetry.verb, bulkRetry.targets);
  });
  // Keyboard on the map: arrows step through machines (layout order), Enter selects the focused one.
  // Focus rests on the host; stepMachine walks the layout, and the tip names the machine. The detail
  // pane is also reached with the "/" filter arrows or the fleet list; every machine stays there.
  let topoFocus: string | null = null;
  const topoHost = $("topology");
  topoHost.dataset.focusKey = "map";
  const topoName = (id: string | null) => {
    const i = id ? items.find((x) => x.id === id) : undefined;
    const tip = $("topo-tip");
    tip.hidden = !i;
    if (!i) { $("topo-live").textContent = ""; return; }
    const name = topologyName(i);
    tip.textContent = name;
    // The tip is visual hover text; the live region carries the same focused machine to a screen reader (WCAG 4.1.3).
    // Position in the map rides with it ("3 of 12, …"): arrows change the machine with no
    // other cue, so a screen-reader user could not tell a wrap from the end of the map.
    const placed = lastGraph ? [...layoutOf(lastGraph, topoHost.clientWidth, topoHost.clientHeight).machines.keys()] : [];
    const at = placed.indexOf(i.id) + 1;
    $("topo-live").textContent = placed.length && at ? `${at} of ${placed.length}, ${name}` : name;
    const box = topoHost.getBoundingClientRect();
    tip.style.left = `${Math.max(0, Math.min(box.width / 2 - tip.offsetWidth / 2, box.width - tip.offsetWidth))}px`;
    tip.style.top = "0.5rem";
  };
  const topoStep = (steps: number) => {
    const r = topoHost.getBoundingClientRect();
    if (!lastGraph) return;
    const id = stepMachine(layoutOf(lastGraph, r.width, r.height), topoFocus, steps);
    if (!id) return;
    topoFocus = id;
    topo?.onFocus?.(id);
    topoName(id);
  };
  topoHost.addEventListener("keydown", (e) => {
    if (e.key === "ArrowRight" || e.key === "ArrowDown") { e.preventDefault(); topoStep(1); }
    else if (e.key === "ArrowLeft" || e.key === "ArrowUp") { e.preventDefault(); topoStep(-1); }
    else if ((e.key === "Enter" || e.key === " ") && topoFocus) { e.preventDefault(); select(topoFocus, true); }
    else if ((e.key === "Home" || e.key === "End") && lastGraph) {
      e.preventDefault();
      const ids = [...layoutOf(lastGraph, topoHost.getBoundingClientRect().width, topoHost.getBoundingClientRect().height).machines.keys()];
      const id = e.key === "Home" ? ids[0] : ids[ids.length - 1];
      if (id) { topoFocus = id; topo?.onFocus?.(id); topoName(id); }
    } else if (e.key === "Escape" && topoFocus) {
      e.preventDefault();
      topoFocus = null;
      topo?.onFocus?.(null);
      $("topo-tip").hidden = true;
      $("topo-live").textContent = "";
    }
  });
  topoHost.addEventListener("focusout", () => { topoFocus = null; topo?.onFocus?.(null); $("topo-tip").hidden = true; $("topo-live").textContent = ""; });
  topoHost.addEventListener("focus", () => { if (topoFocus) topo?.onFocus?.(topoFocus); });
  $("topology").addEventListener("mousemove", hoverTopology);
  $("topology").addEventListener("mouseleave", () => {
    // A frame still pending from the last move would show the tip again after the pointer left.
    if (hoverFrame !== null) cancelAnimationFrame(hoverFrame);
    hoverFrame = null;
    $("topo-tip").hidden = true;
  });
  // "/" jumps to the filter, Escape clears it, and the arrow keys walk the list from there.
  document.addEventListener("keydown", (e) => {
    // Single-character shortcut (WCAG 2.1.4): never hijack a modified keystroke (Ctrl+/ etc.).
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    const t = e.target as HTMLElement;
    if (e.key === "/" && !t.closest("input, textarea, select, dialog, .dock, [contenteditable]")) {
      e.preventDefault();
      filter.select();
    } else if (e.key === "Escape" && t === filter) {
      const hadQuery = Boolean(fleetQuery);
      filter.value = fleetQuery = "";
      renderFleet();
      // The hint promises Escape clears (index.html fleet-filter-hint): name the clear
      // when it removed a query, so a cleared filter reads as an action, not a vanished
      // list with no reason in its live line (fleet-live already speaks for renderFleet).
      if (hadQuery) $("fleet-live").textContent = "Filter cleared, showing all machines.";
    } else if ((e.key === "ArrowDown" || e.key === "ArrowUp") && (t === filter || t.classList.contains("pick"))) {
      const picks = [...$("fleet").querySelectorAll<HTMLButtonElement>(".pick")];
      const at = picks.indexOf(t as HTMLButtonElement);
      const next = at < 0 ? picks[0] : picks[at + (e.key === "ArrowDown" ? 1 : -1)];
      if (!next) return;
      e.preventDefault();
      next.focus();
    }
  });
  $("open-provisioning").addEventListener("click", (e) => void guard(openProvisioning(e.currentTarget as HTMLElement), "fleet-action-status"));
  let showResources: ((opener?: HTMLElement | null) => void) | undefined;
  const resourcesBtn = $<HTMLButtonElement>("open-resources");
  resourcesBtn.addEventListener("click", () => void guard(import("./resources.ts").then(({ resourceOverview }) => {
    showResources ??= resourceOverview(
      () => visibleItems().map((i) => ({ id: i.id, name: shortName(i), machine: i.machine })),
      () => meta?.intervalS ?? 2,
      browserTimers,
    );
    showResources(resourcesBtn);
  }), "fleet-action-status"));
  $("open-launch").addEventListener("click", (e) => void guard(openLaunch(e.currentTarget as HTMLElement), "action-status"));
  $("launch-count").addEventListener("input", syncLaunchCount);
  $<HTMLSelectElement>("launch-preset").addEventListener("change", (e) => applyPreset((e.target as HTMLSelectElement).value));
  // A hidden-only field left filled when the backend/profile changes is dropped by launchSpec:
  // name it (and clear it when resolved) instead of surfacing the loss only as a server-side error at launch.
  const syncLaunchStale = () => {
    syncLaunchFields();
    const stale = (["host", "provider", "rendezvous", "envFile", "image", "message", "args"] as const).filter((k) => {
      const elx = document.querySelector<HTMLElement>(`#launch-form [name="${k}"]`);
      return elx?.closest("label")?.hidden && (elx as HTMLInputElement).value.trim();
    });
    const shown = { host: "SSH host", provider: "Provider", rendezvous: "Rendezvous", envFile: "Env file", image: "Container image", message: "Instructions", args: "Profile arguments" } as const;
    if (stale.length) setStatus("launch-status", `Not sent on launch (hidden for this choice): ${stale.map((k) => shown[k]).join(", ")}. Switch back to send them, or clear them now.`, "bad");
    else if ($("launch-status").textContent?.startsWith("Not sent on launch")) setStatus("launch-status", "");
  };
  for (const f of ["launch-backend", "launch-profile"] as const) $(f).addEventListener("change", syncLaunchStale);
  for (const k of ["host", "provider", "rendezvous", "envFile", "image", "message", "args"] as const) {
    const elx = document.querySelector<HTMLElement>(`#launch-form [name="${k}"]`);
    elx?.addEventListener("input", syncLaunchStale);
  }
  // Toggle like the dashboard overflow/wall siblings: pressing Save as preset with the
  // name row already open folded it instead of silently discarding the typed name and
  // kidnapping focus back to the (now stale) preset select value. Cancel names the
  // fold and returns focus to that opener (disclosure.ts restore pattern), instead of
  // stranding focus on a control the hide just removed from the tab order.
  $("preset-save").addEventListener("click", () => {
    const row = $("preset-name-row");
    if (!row.hidden) {
      row.hidden = true;
      setStatus("launch-status", "Preset save cancelled. Nothing saved. Press Save as preset to save again.");
      return;
    }
    row.hidden = false;
    const input = $<HTMLInputElement>("preset-name");
    input.value = $<HTMLSelectElement>("launch-preset").value;
    input.focus();
  });
  $("preset-name-save").addEventListener("click", savePresetAs);
  document.getElementById("preset-name-cancel")?.addEventListener("click", () => { $("preset-name-row").hidden = true; setStatus("launch-status", "Preset save cancelled. Nothing saved. Press Save as preset to save again."); $<HTMLButtonElement>("preset-save").focus(); });
  for (const el of document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>("#profiles-form input, #profiles-form textarea")) {
    el.addEventListener("input", syncProfileUnsaved);
    el.addEventListener("change", syncProfileUnsaved);
  }
  $("preset-name").addEventListener("keydown", (e) => {
    if (e.key !== "Enter") return;
    e.preventDefault(); // Enter saves the preset, never launches: see bindDialogKey.
    savePresetAs();
  });
  $("preset-delete").addEventListener("click", () => void guard(deleteChosenPreset(), "launch-status"));
  $("preset-export").addEventListener("click", () => { void guard(Promise.resolve().then(exportPresets), "launch-status"); });
  // The file input is visually hidden (the button above is the control): keyboard and
  // touch users need a focusable, 24px+ target that opens the picker (WCAG 2.1.1,
  // 2.5.8). Clicking the button forwards to the input; the input keeps its
  // aria-labelledby so AT names it the same way. The input itself stays out of the
  // tab order (tabIndex -1 below) so a keyboard user meets one Import stop, not two.
  const presetImport = $<HTMLInputElement>("preset-import");
  presetImport.tabIndex = -1;
  $("preset-import-button").addEventListener("click", () => presetImport.click());
  $<HTMLInputElement>("preset-import").addEventListener("change", (e) => {
    const input = e.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = "";
    if (file) void guard(importPresets(file), "launch-status");
  });
  $<HTMLFormElement>("launch-form").addEventListener("submit", (e) => {
    const f = e.target as HTMLFormElement;
    if ((e.submitter as HTMLButtonElement | null)?.value !== "launch") return;
    // Native validation (required, count range) cannot see a field syncLaunchFields
    // hid: an off-screen required-message strands a keyboard/SR user (WCAG 3.3.1).
    // Name the first invalid visible field in the status line and move focus there.
    const invalid = [...f.elements].filter((el): el is HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement => el instanceof HTMLInputElement || el instanceof HTMLSelectElement || el instanceof HTMLTextAreaElement).filter((el) => !el.disabled && !el.closest("[hidden]") && !el.checkValidity());
    if (invalid.length) {
      e.preventDefault();
      const first = defined(invalid[0]);
      const label = (first.closest("label")?.textContent?.replace(/\s+/g, " ").trim().split(/\s{2,}/)[0] ?? "").trim() || first.name || first.id || "a field";
      const why = first.validity.valueMissing ? "is required"
        : first instanceof HTMLInputElement && first.type === "number" && first.validity.badInput ? "needs a whole number"
        : first.validity.rangeOverflow ? `must be at most ${first instanceof HTMLInputElement ? first.max || "the maximum" : "the maximum"}`
        : first.validity.rangeUnderflow ? `must be at least ${first instanceof HTMLInputElement ? first.min || "the minimum" : "the minimum"}`
        : "is not valid yet";
      setStatus("launch-status", `${label} ${why}. Fix it, then launch again.`, "bad");
      first.setAttribute("aria-invalid", "true");
      // describeByStatus preserves the static hint (launch-dir-hint/count-hint) beside the error (WCAG 1.3.1);
      // the naive join duplicated launch-status on a repeat submit, which AT read twice.
      describeByStatus(first, "launch-status");
      first.focus();
      return;
    }
    // Clear the previous submit's error marking with launch-status removed, static hint kept (WCAG 3.3.1):
    // a fixed field otherwise still announced invalid with a stale error description.
    for (const el of f.querySelectorAll("[aria-invalid]")) {
      el.removeAttribute("aria-invalid");
      const ids = (el.getAttribute("aria-describedby") ?? "").split(/\s+/).filter((id) => id && id !== "launch-status");
      if (ids.length) el.setAttribute("aria-describedby", ids.join(" "));
      else el.removeAttribute("aria-describedby");
    }
    void guard(launch(f), "launch-status");
  });
  $("open-profiles").addEventListener("click", (e) => void guard(openProfiles(false, e.currentTarget as HTMLElement), "action-status"));
  $("profile-save").addEventListener("click", () => void guard(saveProfile(false), "profile-status"));
  $("profile-delete").addEventListener("click", () => void guard(saveProfile(true), "profile-status"));
  const syncDoctorFields = () => {
    const backend = $<HTMLSelectElement>("doctor-backend").value;
    for (const l of document.querySelectorAll<HTMLElement>("[data-doctor-backend]")) l.hidden = l.dataset.doctorBackend !== backend;
  };
  $("doctor-backend").addEventListener("change", syncDoctorFields);
  $("open-doctor").addEventListener("click", async (e) => {
    const opener = e.currentTarget as HTMLElement;
    if (!(await needMeta()) || !meta) { setStatus("action-status", bootFailed ? META_LOAD_FAILED : "Preflight options did not load. Press Preflight again.", "bad"); return; }
    fillSelect($("doctor-backend"), meta.backends.map((b) => [b, b]), pickOption(meta.backends, $<HTMLSelectElement>("launch-backend").value || undefined, "grok"));
    fillSelect($("doctor-profile"), meta.profiles.map((p) => [p, p]), pickOption(meta.profiles, $<HTMLSelectElement>("launch-profile").value || undefined, "gauntlet"));
    const picked = current();
    const dirEl = $<HTMLInputElement>("doctor-dir");
    if (picked?.dir && !dirEl.value) dirEl.value = picked.dir;
    const hostEl = document.getElementById("doctor-host") as HTMLInputElement | null;
    if (hostEl && picked?.host && !hostEl.value) hostEl.value = picked.host;
    syncDoctorFields();
    const dialog = $<HTMLDialogElement>("doctor");
    showDialogRestoringFocus(dialog, opener);
    $(
      "doctor-dir",
    ).focus();
  });
  $("doctor-run").addEventListener("click", () => void guard(import("./doctor.ts").then(({ runDoctor }) => runDoctor($, el, api, errMessage)), "doctor-checks"));
  $("launch-close").addEventListener("click", () => { storeLaunchDraft(); $<HTMLDialogElement>("launch").close(); });
  // Escape closes a native dialog without the click handler: keep the same draft either way out.
  $<HTMLDialogElement>("launch").addEventListener("close", storeLaunchDraft);
  $("profiles-close").addEventListener("click", async () => {
    if (syncProfileUnsaved() && !(await ask("Discard unsaved profile edits?", "Unsaved edits will be lost.", "Discard edits", true))) { setStatus("profile-status", "Close cancelled. The unsaved profile edits are kept. Press Close again to discard them."); return; }
    $<HTMLDialogElement>("profiles").close();
  });
  // Escape is the same door out: cancel the close while edits are unsaved.
  // The cancel event itself must be stopped synchronously, then the styled ask() (stacked
  // above Profiles) decides; a native confirm prompt here is unreachable behind the modal.
  $<HTMLDialogElement>("profiles").addEventListener("cancel", (e) => {
    if (!syncProfileUnsaved()) return;
    e.preventDefault();
    void ask("Discard unsaved profile edits?", "Unsaved edits will be lost.", "Discard edits", true).then((discard) => {
      if (discard) $<HTMLDialogElement>("profiles").close();
      else setStatus("profile-status", "Close cancelled. The unsaved profile edits are kept. Press Close again to discard them.");
    });
  });
  $("doctor-close-top").addEventListener("click", () => $<HTMLDialogElement>("doctor").close());
  bindDialogKey($<HTMLDialogElement>("launch"), "launch-go");
  bindDialogKey($<HTMLDialogElement>("profiles"), "profile-save");
  bindDialogKey($<HTMLDialogElement>("doctor"), "doctor-run");
  bindDialogKey($<HTMLDialogElement>("confirm"), "confirm-ok");
  $("back-to-summary").onclick = async () => {
    const pending = deselect();
    const before = document.activeElement;
    await pending;
    if (selected || before !== document.activeElement) return;
    $("machine-title").focus();
    if (openerKey) document.querySelector<HTMLElement>(`[data-focus-key="${CSS.escape(openerKey)}"]`)?.focus();
  };
  $("prune").addEventListener("click", async (e) => {
    const pruneBtn = e.currentTarget as HTMLButtonElement;
    if (pruneBtn.disabled) return; // double-click while the confirm/first prune runs: one prune per submit
    pruneBtn.disabled = true;
    pruneBtn.setAttribute("aria-busy", "true");
    pruneBtn.textContent = "Pruning…";
    try {
      if (!(await ask("Prune the fleet?", "sortie forgets archived or cancelled Grok sessions and deletes their deploy keys. Running machines are not touched.", "Prune old sessions"))) { setStatus("fleet-action-status", "Prune cancelled. Nothing pruned. Press Prune old sessions to forget archived or cancelled sessions."); return; }
      try {
        const r = await api<{ removed: string[] }>("prune", { method: "POST", headers: { "idempotency-key": submitKey(pruneSubmits, "prune", "{}") } });
        clearSubmitKey(pruneSubmits, "prune");
        setStatus("fleet-action-status", r.removed.length ? `Pruned ${r.removed.length} session${r.removed.length === 1 ? "" : "s"}` : "No archived or cancelled sessions", "good");
      } catch (e) {
        releaseSubmitKey(pruneSubmits, "prune", e);
        setStatus("fleet-action-status", `Could not prune old sessions: ${errMessage(e)}. Press Prune old sessions to try again.`, "bad");
      }
    } catch (e) {
      console.error("sortie-manager: prune action failed", e);
      setStatus("fleet-action-status", `Could not prune old sessions: ${errMessage(e)}. Press Prune old sessions to try again.`, "bad");
    } finally {
      pruneBtn.disabled = false;
      pruneBtn.removeAttribute("aria-busy");
      pruneBtn.replaceChildren(icon(bin), "Prune old sessions");
      void refreshFleet();
    }
  });
  // First fleet paint runs alongside meta (above); timers install only once meta lands, so a
  // meta-less page never polls into a crashing render.
  const fleetReady = refreshFleet();
  if (!(await metaReady)) return;
  await fleetReady;
  const refresh = $<HTMLButtonElement>("refresh-fleet");
  refresh.disabled = false;
  refresh.onclick = () => {
    refresh.disabled = true;
    void guard(refreshFleet(true), "fleet-action-status").finally(() => { refresh.disabled = false; });
  };
  // A reload keeps the machine, unless one was picked while meta loaded: select() would toggle that pick off.
  if (!selected) select(location.hash.slice(1));
  // Hidden tabs do not poll or re-render: ticks check visibility, and returning
  // refreshes at once so a long-hidden page never shows a stale fleet.
  everyMs(browserTimers, () => {
    if (!document.hidden) void refreshFleet();
  }, FLEET_POLL_MS);
  void refreshGauntlet();
  everyMs(browserTimers, () => {
    if (!document.hidden) void refreshGauntlet();
  }, GAUNTLET_POLL_MS);
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) return;
    // Redraw the newest sample that arrived unseen; its history is already folded in.
    if (pendingSample) {
      const sample = pendingSample;
      pendingSample = null;
      renderMetrics(sample, true);
    } else if (selected) {
      drawScope();
      drawTopology();
    }
    void refreshFleet();
    void refreshGauntlet();
    const curProfile = selected ? current()?.profile : undefined;
    if (selected && curProfile) void probe(selected, curProfile);
  });
}

/** Event-handler promises: a rejection they do not handle themselves is shown, not dropped as an unhandled rejection. */
async function guard(p: Promise<unknown>, statusId?: string) {
  try {
    await p;
  } catch (e) {
    console.error("sortie-manager: action failed", e);
    if (statusId === "doctor-checks") {
      // Clear first so an identical repeated failure still announces (WCAG 4.1.3).
      const announceDoctor = $("doctor-status");
      announceDoctor.textContent = "";
      announceDoctor.textContent = `Could not load preflight: ${errMessage(e)}. Press Run checks to try again.`;
      $("doctor-checks").replaceChildren(el("li", { className: "status-line bad", "aria-hidden": "true" }, `Could not load preflight: ${errMessage(e)}.`));
    }
    else if (statusId) setStatus(statusId, `Could not complete the action: ${errMessage(e)}. Check the connection, then try again.`, "bad");
  }
}

void boot().catch((e: unknown) => {
  console.error("sortie-manager: startup failed", e);
  $("fleet-count").textContent = `startup failed: ${errMessage(e)}`;
});

function bindDialogKey(dialog: HTMLDialogElement, primaryId: string) {
  dialog.addEventListener("keydown", (e) => {
    if (e.key !== "Enter" || e.defaultPrevented) return;
    const t = e.target as HTMLElement;
    // Button activation already handles Enter; textarea/select keep their native meaning.
    if (t.closest("textarea, select, button")) return;
    e.preventDefault();
    const primary = $(primaryId) as HTMLButtonElement;
    if (!primary.disabled) primary.click();
  });
}
