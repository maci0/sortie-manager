import { defined } from "../defined.ts";
import { isGone } from "../machinestate.ts";
import "@fontsource/b612/400.css";
import "@fontsource/b612/700.css";
import "@fontsource/b612-mono/400.css";
import { byId, dropPeriod, el, errMessage, keepFocus, natural, refocus, svg } from "./dom.ts";
import { compareInstants, LAMP_NAME, LAMP_ORDER, nameAndId, shortName } from "./dashboard.ts";
import { disclosure as dashCard } from "./disclosure.ts";
import type { Dock } from "./term.ts";
import { Activity } from "./alerts.ts";
import type { GrokUsage, Info, MachinePage, Status } from "./machine.ts";
import type { Metrics, TelemetryHistory, TelemetryView } from "./telemetry.ts";
import { lampOf, type Graph, type Lamp, type ScopeView } from "./viz/model.ts";
import type { TopologyView } from "./viz/flow.ts";
import type { AgentTelemetry } from "./agent-telemetry.ts";
import type { FleetStats } from "./gauntlet.ts";
import { formatCount } from "./bytes.ts";
import { duration } from "../duration.ts";
import { browserClocks, parseHttpDateMs, parseInstantMs, ServerClock, when, whenShort } from "./time.ts";
import { rowLine, sharedLine, sharedTraits, traits } from "./rows.ts";
import { backoffMs, everyMs, REAL_BROWSER_TIMERS, released, withDeadline, type BrowserTimers } from "./timers.ts";
import type { Card, Item, Run } from "./types.ts";
import type { ProfileList } from "./profiles.ts";

const FLEET_POLL_MS = 15_000;
const compactQuery: MediaQueryList | null = typeof window !== "undefined" && typeof window.matchMedia === "function" ? window.matchMedia("(max-width: 60rem), (max-height: 42rem)") : null;
const reducedMotionQuery: MediaQueryList | null = typeof window !== "undefined" && typeof window.matchMedia === "function" ? window.matchMedia("(prefers-reduced-motion: reduce)") : null;
const PROBE_POLL_MS = 30_000;
/** Faster polls reread the server's 45 s journal cache. */
const GAUNTLET_POLL_MS = 60_000;
const MODE_KEY = "sortie-manager.graphics";
const THEME_KEY = "sortie-manager.theme";
const GROUP_KEY = "sortie-manager.group";
const SORT_KEY = "sortie-manager.sort";
/** Releases or pulls running at once from a bulk action: each is a sortie process on this computer. */
const BULK_PARALLEL = 4;
const BULK_FAILURES_SHOWN = 3;
const noPickTitle = () => fleetLoaded && !items.length ? "No machines yet" : "Fleet summary";
const PICK_HINT = "Select a machine for details.";

type Meta = {
  workloadTTL?: boolean;
  sessionName?: boolean;
  labels?: boolean;
  rendezvous?: string[];
  noHold?: boolean;
  hold?: boolean;
  pause?: boolean;
  resume?: boolean;
  gitLogin?: boolean;
  usage?: boolean;
  rename?: boolean;
  recover?: boolean;
  doctorAll?: boolean;
  launchLimits?: { maxMachines?: number; maxTtlSeconds?: number };
  metricHistory?: boolean;
  nomadJobs?: string[];
  version: string;
  managerVersion?: string;
  profiles: string[];
  backends: string[];
  intervalS: number;
};

const $ = byId;

class ApiError extends Error {
  readonly kind: string;
  /** 0 when there was no answer to read. */
  readonly status: number;
  constructor(message: string, kind: string, status = 0) {
    super(message);
    this.kind = kind;
    this.status = status;
  }
}

const serverClock = new ServerClock();

/** The page's timer queue. What takes a `BrowserTimers` gets this one here, and in a test one with simulated time (`web/timers.ts`). */
const browserTimers: BrowserTimers = REAL_BROWSER_TIMERS;

/** Read timeout (2× 60 s server SSH probe cap); mutating actions use 21 min (exceeds server's 20 min `PULL_TIMEOUT_MS`). */
const API_TIMEOUT_MS = 120_000;
const ACTION_TIMEOUT_MS = 21 * 60_000;
async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const timeout = new AbortController();
  const timeoutMs = init?.method ? ACTION_TIMEOUT_MS : API_TIMEOUT_MS;
  const timer = browserTimers.setTimeout(() => timeout.abort(), timeoutMs);
  // Both signals count: a caller's own `signal` must not replace the timeout.
  const signal = init?.signal ? AbortSignal.any([init.signal, timeout.signal]) : timeout.signal;
  let res: Response;
  // The browser's abort message does not say that the time ran out.
  const ranOut = () => (timeout.signal.aborted && init?.signal?.aborted !== true ? new ApiError(`${path}: timed out after ${timeoutMs / 1000}s`, "network") : null);
  try {
    // A GET without a body sets no headers: the page head preloads /api/meta, and a fetch
    // with an extra header cannot reuse that preload, so it would download meta twice.
    const method = init?.method?.toUpperCase();
    const headers = init?.headers ?? (init?.body || method === "POST" || method === "PUT" || method === "DELETE" ? { "content-type": "application/json" } : undefined);
    res = await fetch(`/api/${path}`, { ...init, signal, ...(headers ? { headers } : {}) });
    // Ages (`since`) count from the server's clock: the stamps come from other machines, and
    // this device's clock can be off (see ServerClock in time.ts). Null means no valid
    // HTTP-date; an epoch of 0 is valid.
    serverClock.observe(parseHttpDateMs(res.headers.get("date")), browserClocks.mono());
  } catch (e) {
    browserTimers.clearTimeout(timer);
    throw ranOut() ?? new ApiError(`${path}: ${errMessage(e)}`, "network");
  }
  let body: T & { error?: { kind: string; message: string } };
  try {
    // The timer still runs here: a server can stall in the middle of a body.
    body = (await res.json()) as typeof body;
  } catch (e) {
    browserTimers.clearTimeout(timer);
    throw ranOut() ?? new ApiError(`${path}: HTTP ${res.status} with no JSON body (${(e as Error).message})`, "protocol");
  }
  browserTimers.clearTimeout(timer);
  // "null" and "42" are valid JSON too, but callers read fields off the body.
  if (typeof body !== "object" || body === null) throw new ApiError(`${path}: HTTP ${res.status} with a non-object JSON body`, "protocol");
  if (!res.ok || body.error) throw new ApiError(body.error?.message ?? `HTTP ${res.status}`, body.error?.kind ?? "http", res.status);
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

/** Sends this page load's Navigation Timing to `/api/perf` once, after the load event; the server logs it. No fleet data. A failed send warns in the console only. */
function reportLoadTiming(): void {
  const run = () => {
    try {
      const nav = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
      // Without a response, or before the load event ends, the times are 0 and would read as a fast load.
      if (!nav?.responseStart || !nav.loadEventEnd) return;
      const sample = {
        ttfb: Math.round(nav.responseStart),
        domContentLoaded: Math.round(nav.domContentLoadedEventEnd || nav.domContentLoadedEventStart),
        load: Math.round(nav.loadEventEnd || nav.loadEventStart),
        transfer: nav.transferSize,
        encoded: nav.encodedBodySize,
        decoded: nav.decodedBodySize,
        // As the browser spells it: "http/1.1", "http/2", "h2" and so on.
        type: nav.transferSize === 0 ? "cache" : nav.nextHopProtocol || "http",
        saveData: (navigator as Navigator & { connection?: { saveData?: boolean } }).connection?.saveData ?? false,
      };
      // A POST that never ends would hold its keepalive slot past unload.
      const deadline = withDeadline(browserTimers, 65_000);
      void fetch("/api/perf", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(sample), keepalive: true, signal: deadline.signal }).finally(() => deadline.disarm()).catch((e: unknown) => console.warn("sortie-manager: timing report failed", e));
    } catch (e) {
      // Reporting must never delay or break the page.
      console.warn("sortie-manager: timing unavailable", e);
    }
  };
  if (document.readyState === "complete") run();
  else addEventListener("load", run, { once: true });
}
reportLoadTiming();

const na = "n/a";
/** Lines changed: each side is its own measurement, so an unmeasured side reads n/a, never 0. */
const linesChanged = (s: { linesAdded: number | null; linesRemoved: number | null }): string =>
  s.linesAdded === null && s.linesRemoved === null ? na : `+${s.linesAdded?.toLocaleString() ?? na} / \u2212${s.linesRemoved?.toLocaleString() ?? na}`;

const nowMs = () => serverClock.now(browserClocks.wall(), browserClocks.mono());
/** Local rendering of a stamp's instant, or n/a when the stamp names no instant. */
const localTime = (iso: string, seconds = false): string => when(parseInstantMs(iso) ?? Number.NaN, nowMs(), seconds);

/** The yes/no question. What has the focus now gets it back, as the dialog may still have to load. */
const dialogModule = lazyModule(() => import("./dialog.ts"));
function ask(title: string, text: string, okLabel: string, danger = false): Promise<boolean> {
  const opener = document.activeElement as HTMLElement | null;
  if (dialogModule.value) return dialogModule.value.ask(title, text, okLabel, danger, opener);
  return dialogModule().then((m) => m.ask(title, text, okLabel, danger, opener));
}

function icon(d: string): SVGElement {
  const mark = svg("svg", { class: "icon", viewBox: "0 0 24 24", "aria-hidden": "true" });
  mark.append(svg("path", { d }));
  return mark;
}

function setStatus(id: string, text: string, tone: "" | "good" | "bad" = "") {
  const s = $(id);
  s.className = `status-line ${tone}`;
  // Clear first so an identical repeated message re-announces (WCAG 4.1.3).
  if (s.textContent === text) s.textContent = "";
  s.textContent = text;
  // An action's result shows where the user is: in a toast too, once its line has scrolled away or something covers it.
  if (text && id.endsWith("action-status") && !inSight(s)) activity.toast(text, tone === "bad" ? "caution" : "plain");
}
function inSight(e: HTMLElement): boolean {
  const { left, top, bottom } = e.getBoundingClientRect();
  return e.contains(document.elementFromPoint(left + 1, (top + bottom) / 2));
}

/** A failure no click asked for. It goes to a toast while the line holds an action's message, which may still be running. */
function report(text: string) {
  if ($("action-status").textContent) activity.toast(text, "caution");
  else setStatus("action-status", text, "bad");
}

/** Clears the report that begins with `start` once it is no longer true; another message stays. */
function settled(start: string) {
  if ($("action-status").textContent.startsWith(start)) setStatus("action-status", "");
}

/** Set by boot's meta fetch, `undefined` until then. The fleet does not wait for it: it needs meta only for the version. */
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
let telemetry: TelemetryHistory | null = null;
let telemetryView: TelemetryView | null = null;
let page: MachinePage | null = null;
let pageLoad: Promise<void> | null = null;
/** Why no samples come, while they do not. */
let streamDown = "";
/** Loads what draws an open machine, with its sheet. Settles either way: without it a machine still opens, with its actions. */
function loadPage(): Promise<void> {
  pageLoad ??= Promise.all([import("./telemetry.ts"), import("./machine.ts")]).then(([{ TelemetryHistory, mountTelemetry }, { mountMachine }]) => {
    telemetryView = mountTelemetry($("scope"), endButton);
    page = mountMachine($, {
      showCommit: (sha) => void term("show", { mode: sha }),
      since,
      localTime,
      shortTime: (iso) => whenShort(parseInstantMs(iso) ?? Number.NaN, nowMs()),
      readUsage: (id) => api<GrokUsage>(`sessions/${encodeURIComponent(id)}/usage`),
    });
    telemetry = new TelemetryHistory();
  }).catch((e: unknown) => {
    pageLoad = null; // the next pick loads again
    console.warn("sortie-manager: machine page import failed", e);
  });
  return pageLoad;
}
function renderHead() {
  const i = current();
  if (i) page?.head(i, lastStatus, runs[i.id], telemetry?.standing() ?? [], streamDown, telemetry?.summary().samples ?? 0);
}
/** Last gauntlet journal answer per running gauntlet machine. */
let runs: Record<string, Run | { error: string }> = {};
let agentTraces: Record<string, AgentTelemetry> = {};
/** Gauntlet totals of the whole fleet: undefined before the first answer, null when no machine gave any. Zeros would read as measured. */
let fleetTotals: (FleetStats & { live: number | null }) | null | undefined;
/** When `runs` was read, in epoch ms: the end of the throughput chart. */
let runsAt = 0;
let topo: TopologyView | null = null;
let scope: ScopeView | null = null;
let mode = storeGet(MODE_KEY) === "potato" ? "potato" : "auto";
/** The choice holds for this page even where storage is full or blocked. */
const setMode = (to: string) => { mode = to; storeSet(MODE_KEY, to); };
const gpuAllowed = () => mode === "auto" && (topo?.renderer ?? "") !== "Canvas 2D";

type Theme = "dark" | "win2k";
let theme: Theme = storeGet(THEME_KEY) === "win2k" ? "win2k" : "dark";
let themeGen = 0;
const win2kTheme = lazyModule(() => import("./win2k.ts"));

function syncThemeButton() {
  $("theme-toggle").setAttribute("aria-pressed", String(theme === "win2k"));
}

function applyWin2kSync(mod: typeof import("./win2k.ts")) {
  mod.loadWin2kTheme();
  document.documentElement.dataset.theme = "win2k";
  document.documentElement.classList.add("win2k-accessible");
  mod.renewScrollbars();
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", "#d4d0c8");
  window.dispatchEvent(new Event("sortie-theme-change"));
}

function applyTheme(next: Theme, persist = true): Promise<void> | void {
  const gen = ++themeGen;
  theme = next;
  if (persist) storeSet(THEME_KEY, next);
  syncThemeButton();
  if (next === "win2k") {
    if (win2kTheme.value) { applyWin2kSync(win2kTheme.value); return; }
    return win2kTheme().then((mod) => {
      if (gen === themeGen) applyWin2kSync(mod);
    }).catch((e: unknown) => {
      if (gen !== themeGen) return;
      theme = "dark";
      syncThemeButton();
      console.warn("sortie-manager: Windows 2000 theme failed to load", e);
      report(`Windows 2000 theme failed to load: ${errMessage(e)}`);
    });
  }
  win2kTheme.value?.unloadWin2kTheme();
  delete document.documentElement.dataset.theme;
  document.documentElement.classList.remove("win2k-accessible");
  win2kTheme.value?.renewScrollbars();
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", "#0b0e16");
  window.dispatchEvent(new Event("sortie-theme-change"));
}

/** Counts the mountGraphics calls: a mount that a later one overtook while it waited for a module must not publish. */
let graphicsGen = 0;

/** The hosts carry the accessible name and the live text, so assistive technology skips the bitmaps (WCAG 1.1.1). */
function hideCanvases(host: HTMLElement) {
  for (const c of host.querySelectorAll("canvas")) {
    c.setAttribute("aria-hidden", "true");
    c.setAttribute("focusable", "false");
    c.tabIndex = -1;
  }
}

/** Shows the mounted views (`topo` and `scope`), named after their renderer. */
function publishViews(topoHost: HTMLElement, scopeHost: HTMLElement) {
  hideCanvases(topoHost);
  hideCanvases(scopeHost);
  $("renderer").textContent = topo?.renderer ?? "";
  settled("Plain graphics failed");
  drawTopology();
  drawScope();
}

/** Imports a chunk once; a failed load clears the cached promise so the next call retries. `.value` gives synchronous access once loaded and `.warm()` preloads on hover/focus without reporting errors. */
type Lazy<T> = (() => Promise<T>) & { value?: T; warm: () => void };
function lazyModule<T>(load: () => Promise<T>, onLoad?: (mod: T) => void): Lazy<T> {
  let pending: Promise<T> | null = null;
  const get = (() => (pending ??= load().then((mod) => {
    get.value = mod;
    onLoad?.(mod);
    return mod;
  }).catch((e: unknown) => {
    pending = null;
    throw e;
  }))) as Lazy<T>;
  get.warm = () => { if (!get.value) void get().catch(() => {}); };
  return get;
}

function warmOnIntent(target: EventTarget | null, warm: () => void): void {
  if (!target) return;
  target.addEventListener("pointerenter", warm, { once: true, passive: true });
  target.addEventListener("focus", warm, { once: true });
}

/** Lazy Canvas 2D renderer (`web/viz/potato.ts`, preloaded at low priority): paints first and serves as GPU fallback. */
type PotatoModule = typeof import("./viz/potato.ts");
const potatoModule = lazyModule(() => import("./viz/potato.ts"));

/** Draws the map and the live charts with the Canvas 2D renderer once its chunk has landed. Never throws for a chunk that does not load: the status line names it. */
async function mountPotato(topoHost: HTMLElement, scopeHost: HTMLElement, gen: number): Promise<void> {
  let mod: PotatoModule;
  try {
    mod = await potatoModule();
  } catch (e) {
    if (gen !== graphicsGen) return;
    console.warn("sortie-manager: plain graphics failed to load, topology unavailable", e);
    report("Plain graphics failed to load, so the topology map is unavailable. Reload the page to try again.");
    return;
  }
  if (gen !== graphicsGen) return;
  topo ??= new mod.PotatoTopology(topoHost);
  scope ??= new mod.PotatoScope(scopeHost);
  publishViews(topoHost, scopeHost);
}

async function mountGraphics(picked = false) {
  const gen = ++graphicsGen;
  // Await async GPU teardown before remounting on shared hosts; dispose second view even if first throws.
  const disposeStep = async (run: (() => void | Promise<void>) | null | undefined) => {
    try {
      await run?.();
    } catch (e) {
      console.warn("sortie-manager: graphics view dispose failed during remount", e);
    }
  };
  await disposeStep(topo?.dispose.bind(topo));
  await disposeStep(scope?.dispose.bind(scope));
  topo = null;
  scope = null;
  document.body.classList.toggle("potato", mode === "potato");
  const topoHost = $("topology");
  const scopeHost = $("scope");
  // Canvas 2D first: the map shows while the GPU chunk loads, which then replaces it in place.
  if (mode === "auto") await mountPotato(topoHost, scopeHost, gen);
  if (mode === "auto") {
    try {
      // At 185 KB brotli this is the largest lazy chunk, so on boot it loads when the page is idle,
      // after 2 s at the latest. An explicit click on Full (`picked`) starts immediately.
      if (!picked) {
        await new Promise<void>((done) => {
          const ric = (window as Window & { requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number }).requestIdleCallback;
          if (ric) ric.call(window, done, { timeout: 2000 });
          else browserTimers.setTimeout(done, 0);
        });
      }
      if (gen !== graphicsGen) return;
      // To save data, or on a slow connection, the map stays in Canvas 2D, unless Full was just picked in the Graphics radios (`picked`).
      const connection = (navigator as Navigator & { connection?: { saveData?: boolean; effectiveType?: string } }).connection;
      if (!picked && (connection?.saveData || connection?.effectiveType === "2g" || connection?.effectiveType === "3g")) return;
      // Without WebGL2 and WebGPU the chunk could only fail: ask before downloading it.
      const gpuCapable = "gpu" in navigator || (() => {
        try {
          const probe = document.createElement("canvas").getContext("webgl2");
          // Free it at once: it counts against the browser's quota of WebGL contexts, and over
          // the quota the oldest context is lost, which can be a real renderer's.
          probe?.getExtension("WEBGL_lose_context")?.loseContext();
          return probe !== null;
        } catch (e) {
          // Said here: the catch below sees only a failed import or renderer.
          console.warn("sortie-manager: WebGL2 probe failed, staying on Canvas 2D", e);
          return false;
        }
      })();
      if (!gpuCapable) return;
      const gpu = await import("./viz/gpu.ts");
      if (gen !== graphicsGen) return; // a newer mount owns the hosts now
      const lost = () => {
        if (gen !== graphicsGen) return; // both views tell of one lost device
        mode = "potato"; // for this page: the choice stays stored
        report("GPU lost. Using plain graphics.");
        syncModeRadios();
        void mountGraphics().catch((e: unknown) => console.warn("sortie-manager: graphics mount failed", e));
      };
      const newTopo = await gpu.createGpuTopology(topoHost, lost);
      if (gen !== graphicsGen) {
        await newTopo.dispose();
        return;
      }
      // The Canvas 2D views go only once both GPU views exist, so a half-made pair never blanks the map.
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
      // Canvas 2D is still on screen; the mount below only draws it again.
    }
  }
  if (gen !== graphicsGen) return;
  await mountPotato(topoHost, scopeHost, gen);
}

function syncModeRadios() {
  for (const r of document.querySelectorAll<HTMLInputElement>('input[name="render"]')) r.checked = r.value === mode;
}

let lastGraph: Graph | null = null;
/** Places the machines on the map and holds their buttons. */
let lanesFn: typeof import("./lanes.ts")["lanes"] | null = null;
let lanesPromise: Promise<typeof import("./lanes.ts")["lanes"]> | null = null;
let topoRaf = 0;

/** Coalesces topology layout and canvas renders into the next animation frame before paint so clicks never force mid-handler layout or GPU stalls. */
function drawTopology() {
  const run = () => {
    topoRaf = 0;
    const g: Graph = {
      machines: visibleItems().map((i) => {
        const rate = tokRate(i.id);
        return {
          id: i.id,
          rate: rate ?? (Object.hasOwn(runs, i.id) ? null : undefined),
          label: shortName(i),
          detail: rate === null ? i.profile : `${tok(rate)} tok/s`,
          lamp: lampOf(i.machine),
          backend: hubOf(i), // one hub per SSH host
          age: sinceAt(memoOf(i).createdMs, agesAt),
          flight: inFlight(i.id),
        };
      }),
      selected,
      activity: selected ? (telemetry?.networkActivity() ?? null) : null,
    };
    lastGraph = g;
    const runLanes = (lanes: typeof import("./lanes.ts")["lanes"]) => {
      if (lastGraph === g) lanes(g, visibleItems(), select, drawTopology, items.length ? "" : fleetLoaded ? "Machines you launch appear here." : emptyFleetText(), () => topo);
      settled("The map could not be drawn");
    };
    if (lanesFn) {
      try { runLanes(lanesFn); } catch (e) {
        console.error("sortie-manager: the map could not be drawn", e);
        if (!$("action-status").textContent) setStatus("action-status", `The map could not be drawn: ${errMessage(e)}. The next refresh tries again.`, "bad");
      }
      return;
    }
    // Imported once: this runs on every poll, pick and sample. After a failed load the next draw tries again.
    lanesPromise ??= import("./lanes.ts").then(
      ({ lanes }) => (lanesFn = lanes),
      (e: unknown) => {
        lanesPromise = null;
        // Without their sheet the panel's controls look bare, but they work.
        for (const part of $("topology").parentElement?.children ?? []) (part as HTMLElement).style.visibility = "visible";
        throw e;
      },
    );
    void lanesPromise.then(runLanes).catch((e: unknown) => {
      console.error("sortie-manager: the map could not be drawn", e);
      if (!$("action-status").textContent) setStatus("action-status", `The map could not be drawn: ${errMessage(e)}. The next refresh tries again.`, "bad");
    });
  };
  if (typeof requestAnimationFrame === "function") {
    if (!topoRaf) topoRaf = requestAnimationFrame(run);
  } else {
    run();
  }
}

let scopeRaf = 0;
function drawScopeNow() {
  scopeRaf = 0;
  if (!telemetry) return;
  const charts = telemetry.charts();
  scope?.render(charts, charts.map((c: { key: string }) => defined(document.querySelector<HTMLElement>(`.scope-row[data-chart="${c.key}"]`))), meta?.intervalS ?? 2);
}
/** Schedules scope canvas rendering before the next paint so clicks never force synchronous layout or GPU shader compilation mid-handler. */
function drawScope() {
  if (!telemetry || !scope) return;
  if (typeof requestAnimationFrame === "function") {
    if (!scopeRaf) scopeRaf = requestAnimationFrame(drawScopeNow);
  } else {
    drawScopeNow();
  }
}

const GROUPINGS = ["none", "repo", "backend", "profile", "state"] as const;
const SORTS = ["state", "created", "oldest", "name", "rate"] as const;
type GroupBy = (typeof GROUPINGS)[number];
type SortBy = (typeof SORTS)[number];
const stored = <T extends string>(key: string, allowed: readonly T[]): T => (allowed.find((a) => a === storeGet(key)) ?? allowed[0]) as T;

const view = $<HTMLSelectElement>("fleet-view");
let activeView = "";

function changeView(profile: string) {
  if (bulking) { view.value = activeView; setStatus("bulk-status", "A bulk action is already running. Wait for it to finish.", "bad"); return; }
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
  if ($("dashboard").contains(document.activeElement)) $("machine-title").focus(); // names the view this press opened
  $("dashboard").replaceChildren();
  lastDashSnap = null;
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

/** sortie lists a `host` for a machine of a provider too, but it is the address of that one VM: no host to launch on, and no hub. */
const sshHostOf = (i: Item) => (i.backend === "ssh" ? (i.host ?? "") : "");
const hubOf = (i: Item) => [i.backend, sshHostOf(i)].filter(Boolean).join(" ");
const lampRank = (i: Item) => LAMP_ORDER.indexOf(lampOf(i.machine));
/** Matches `src/log-search.ts` `fold`: lone surrogates -> U+FFFD, NFC, 2-round case fold (`ß`/`ẞ` -> `ss`, final sigma -> `σ`), strip invisible format chars. */
const fold = (s: string): string => s.toWellFormed().normalize("NFC").replace(/(?:[\u00ad\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]|[\ufe00-\ufe0f])/gu, "").toUpperCase().toLowerCase().toUpperCase().toLowerCase().replaceAll("ς", "σ");

/** Folded search fields per item, as one render reads them several times. `items` is replaced as
 * a whole on each poll and never changed in place, so the item object is a sound key. */
const foldedFields = new WeakMap<Item, (string | null)[]>();
function foldFields(i: Item): (string | null)[] {
  let hit = foldedFields.get(i);
  if (!hit) {
    hit = [i.name, ...(i.labels ?? []), i.repo ?? "no repo", i.profile, i.backend, i.branch, i.machine, i.host, i.id, i.gauntlet_version].map((f) => (f === null || f === undefined ? null : fold(f)));
    foldedFields.set(i, hit);
  }
  return hit;
}

type ItemMemo = { createdMs: number | null; profileNfc: string; hub: string; traits: string[] };
const itemMemos = new WeakMap<Item, ItemMemo>();
function memoOf(i: Item): ItemMemo {
  let hit = itemMemos.get(i);
  if (!hit) {
    const hub = hubOf(i);
    hit = { createdMs: parseInstantMs(i.created), profileNfc: i.profile.normalize("NFC"), hub, traits: traits(i, hub) };
    itemMemos.set(i, hit);
  }
  return hit;
}

/** The machines in the profile scope that match the text filter: a case-insensitive substring of a
 * field. Profiles compare in NFC, as in `groupOf` and in the options of `refreshFleet`: a sortie
 * config written on macOS can report the same name in NFD. */
function queried(): Item[] {
  const q = fold(fleetQuery.trim());
  const scopeProfile = view.value ? view.value.normalize("NFC") : "";
  const scope = scopeProfile ? items.filter((i) => memoOf(i).profileNfc === scopeProfile) : items;
  return q ? scope.filter((i) => foldFields(i).some((f) => f?.includes(q))) : scope;
}

const SORTERS: Record<SortBy, (a: Item, b: Item) => number> = {
  // By instant: as text, `12:21:15.500Z` sorts before `12:21:15Z`.
  created: (a, b) => compareInstants(memoOf(a).createdMs, memoOf(b).createdMs, true),
  oldest: (a, b) => compareInstants(memoOf(a).createdMs, memoOf(b).createdMs),
  name: (a, b) => natural(shortName(a), shortName(b)),
  state: (a, b) => lampRank(a) - lampRank(b) || SORTERS.created(a, b),
  rate: (a, b) => (tokRate(b.id) ?? -1) - (tokRate(a.id) ?? -1) || SORTERS.created(a, b),
};

/** Memoized filtered+sorted fleet (`items`/`runs` replaced immutably per poll; `runs` only affects rate sort). */
let visibleMemo: { items: Item[]; runs: typeof runs; q: string; state: Lamp | null; sort: SortBy; view: string; out: Item[] } | null = null;
function computeVisible(all?: Item[]): Item[] {
  const keyRuns = sortBy === "rate" ? runs : null;
  if (visibleMemo && visibleMemo.items === items && visibleMemo.q === fleetQuery && visibleMemo.state === stateFilter && visibleMemo.sort === sortBy && visibleMemo.view === view.value && (sortBy !== "rate" || visibleMemo.runs === keyRuns)) return visibleMemo.out;
  const out = (all ?? queried())
    .filter((i) => !stateFilter || lampOf(i.machine) === stateFilter)
    .sort((a, b) => SORTERS[sortBy](a, b) || natural(a.id, b.id));
  visibleMemo = { items, runs: keyRuns as typeof runs, q: fleetQuery, state: stateFilter, sort: sortBy, view: view.value, out };
  return out;
}
const visibleItems = (): Item[] => computeVisible();

function groupOf(i: Item): string {
  // NFC-folded: one group per repo/host regardless of the spelling each machine reported.
  // The returned value is the group heading and the `collapsed` key, never a path to open.
  switch (groupBy) {
    case "repo":
      return (i.repo ?? "no repo").normalize("NFC");
    case "backend":
      return memoOf(i).hub.normalize("NFC");
    case "profile":
      return memoOf(i).profileNfc;
    case "state":
      return LAMP_NAME[lampOf(i.machine)];
    default:
      return "";
  }
}

/** The machines whose rows are on screen: a folded group hides its own. */
const unfolded = () => visibleItems().filter((i) => !collapsed.has(groupOf(i)));

/** Bumped per poll: a slow earlier `sessions`/`gauntlet` answer must not overwrite a newer one once it lands. */
let fleetGen = 0;
/** Poll whose answer is on screen. An older one still paints until a newer one lands: a launch looks for its machine in its own answer. */
let fleetShown = 0;
let gauntletGen = 0;
/** Set when boot's meta fetch fails: the startup-failed line owns #fleet-count, so fleet polls stop writing it. */
let bootFailed = false;
/** When the rows on the page were read. */
let fleetRead = Number.NaN;

/** The line is read out: each poll writes it only when it changed. Each segment is an element, which a narrow header leaves out whole. */
function fleetNote(segments: string[], bad = false) {
  const text = segments.join("");
  if (!bootFailed && $("fleet-count").textContent !== text) $("fleet-count").replaceChildren(...segments.map((s) => el("span", {}, s)));
  $("fleet-count").classList.toggle("bad", bad);
}

/** Why the fleet, or a part of it, is not in the list: above the rows, where a long text scrolls and is reached by key and touch. */
function fleetWarn(text: string, bad = false) {
  if (bootFailed) return; // the line holds why startup failed
  if ($("fleet-warnings").textContent !== text) $("fleet-warnings").textContent = text;
  $("fleet-warnings").classList.toggle("bad", bad);
}

/** Capped exponential backoff (1×, 2×, 4×) and in-flight coalescing for scheduled polls. */
const BACKOFF_CAP_FACTOR = 4;
type PollState = { active: number; failures: number; nextAt: number };
const fleetPoll: PollState = { active: 0, failures: 0, nextAt: 0 };
const gauntletPoll: PollState = { active: 0, failures: 0, nextAt: 0 };
const probePoll: PollState = { active: 0, failures: 0, nextAt: 0 };
const pollDue = (s: PollState) => s.active === 0 && browserClocks.mono() >= s.nextAt;
const pollOk = (s: PollState) => { s.failures = 0; s.nextAt = 0; };
const pollFail = (s: PollState, baseMs: number) => {
  s.failures++;
  s.nextAt = browserClocks.mono() + backoffMs(baseMs, s.failures, baseMs * BACKOFF_CAP_FACTOR);
};

/** Last rendered profile option list and fleet list snapshot, to avoid redundant DOM rebuilds. */
let lastProfileKey = "";
let lastFleetSnap = "";

/** Fleet health and version, and the alarm; meta and the first fleet read land in either order, so each calls it. */
function showFleetCount() {
  if (!fleetLoaded) return;
  let running = 0;
  let failed = 0;
  for (const i of items) {
    const lamp = lampOf(i.machine);
    if (lamp === "running") running++;
    else if (lamp === "failed") failed++;
  }
  const all = items.length;
  const note = !all ? "No machines" : all > 1 && running === all ? `All ${all} running` : `${running} of ${all} running`;
  // Both sortie and manager versions stand beside the fleet count.
  fleetNote([note, ...(meta ? [`\u00a0· sortie ${meta.version}`] : []), ...(meta?.managerVersion ? [`\u00a0· manager ${meta.managerVersion}`] : [])]);
  const alarm = $("alarm");
  if (!failed && alarm === document.activeElement) $("machine-title").focus({ preventScroll: true });
  alarm.hidden = !failed;
  const alarmText = `${failed} failed`;
  if (alarm.textContent !== alarmText) alarm.replaceChildren(el("span", { className: "lamp failed", "aria-hidden": "true" }), alarmText);
}

function syncProfileOptions() {
  // NFC-folded (see `queried`): one option per profile, not per spelling.
  const active = view.value.normalize("NFC");
  const profiles = new Set(items.map((i) => memoOf(i).profileNfc));
  if (active) profiles.add(active);
  const profileList = [...profiles].sort(natural);
  const profileKey = profileList.join("\0");
  if (profileKey !== lastProfileKey) {
    lastProfileKey = profileKey;
    view.replaceChildren(new Option("All profiles", ""), ...profileList.map((name) => new Option(name, name)));
  }
  view.value = active;
}

async function refreshFleet(withStats = false) {
  const gen = ++fleetGen;
  fleetPoll.active++;
  let was: Item | undefined;
  try {
    const body = await api<{ items: Item[]; warnings?: string[] }>("sessions");
    // An answer without `items` is an error, not an empty fleet: as empty it would clear the
    // ticks, submit keys and folded groups below.
    if (!Array.isArray(body.items)) throw new ApiError("sessions: response has no items array", "protocol");
    const fresh = body.items;
    await released(browserTimers);
    if (gen < fleetShown) return;
    fleetShown = gen;
    pollOk(fleetPoll);
    was = current(); // read as the answer lands: the pick may have moved since the request
    items = fresh;
    dropStoppedRuns();
    // Such as a session file `sortie ls` cannot read: that machine has no row to say so.
    fleetWarn((body.warnings ?? []).join("; "));
    if (!document.hidden) syncProfileOptions();
    fleetLoaded = true;
    fleetFailed = false;
    fleetRead = nowMs();
    if (!document.hidden) $("sync-time").textContent = `Updated ${when(fleetRead, fleetRead, true)}`;
  } catch (e) {
    if (gen < fleetShown) return; // not `!== fleetGen`: while every read hangs, a newer one is always under way
    pollFail(fleetPoll, FLEET_POLL_MS);
    // After a failed boot no poll runs, so the list must not say that it is still reading.
    fleetFailed = bootFailed || !fleetLoaded;
    $("sync-time").textContent = "Refresh failed";
    if (fleetFailed && !document.hidden) renderFleet();
    else if (fleetFailed) pendingFleetRender = true;
    const signedOut = e instanceof ApiError && e.kind === "auth";
    fleetNote([signedOut ? "Signed out" : fleetLoaded ? `Not updated since ${when(fleetRead, nowMs())}` : "Fleet unavailable"], true);
    fleetWarn(`${errMessage(e)}${signedOut || !fleetLoaded ? "" : ". Retrying automatically."}`, true); // an empty list says so itself
    return;
  } finally {
    fleetPoll.active--;
  }
  showFleetCount();
  const present = new Set(items.map((i) => i.id));
  // A failed release keeps its submit key for the retry, until the machine has left the fleet.
  // Pull scopes are bare ids, kill scopes `kill:<id>` (see the `submitKey` calls).
  for (const kept of [checked, releaseSubmits, updateSubmits]) for (const id of kept.keys()) if (!present.has(id)) kept.delete(id);
  for (const scope of pullSubmits.keys()) if (!present.has(scope.startsWith("kill:") ? scope.slice(5) : scope)) pullSubmits.delete(scope);
  // Forget the names no group has now, or the set grows with each regrouping and renamed repo.
  if (collapsed.size) {
    const groupsNow = new Set(items.map(groupOf));
    for (const name of collapsed) if (!groupsNow.has(name)) collapsed.delete(name);
  }
  activity.update(items.map((i) => ({ id: i.id, name: shortName(i), machine: i.machine })));
  if (selected && !current()) {
    const held = $("machine").contains(document.activeElement);
    deselect();
    if (held) $("machine-title").focus({ preventScroll: true }); // what had the focus went with the machine
    // The machine was released elsewhere or pruned: say so where its detail was.
    const name = was ? shortName(was) : "That machine";
    activity.toast(`${name} is no longer in the fleet`);
    $("machine-hint").textContent = `${name} left the fleet.`;
  }
  if (document.hidden) {
    pendingFleetRender = true;
  } else {
    pendingFleetRender = false;
    renderFleet();
  }
  if (selected) {
    const moved = was?.id === selected && was.machine !== current()?.machine;
    // The run's state was read for the old machine state: a stopped machine must not keep "Run running".
    if (moved) lastStatus = undefined;
    if (!document.hidden) {
      renderFacts(lastStatus);
      if (moved) renderRunCard(); // a machine that stopped has no figures of a run
    }
    // Only sortie's `status` knows whether the run ended, so an asked-for refresh reads it too.
    if (withStats || moved) readStatus(selected);
    if (moved && isGone(was?.machine ?? "") && !isGone(current()?.machine ?? "")) { // started again
      watchStats(selected);
      void probe(selected, current()?.profile ?? "");
    }
  }
  if (withStats) await refreshGauntlet();
}

let lastTicked: string | null = null;

/** The traits of every visible machine, and those rows that name and age do not tell apart, such as copies launched together. */
let common: string[] = [];
let twins = new Set<string>();
/** When the list was last drawn. All ages on the page count to it: the map, the start page and the heading are drawn at other moments and must not run a minute ahead. */
let agesAt = 0;
function sinceAt(ms: number | null, now: number): string {
  // A `duration` day is 86400 s, though a day with a clock change has 23 or 25 h. ServerClock takes
  // out this browser's skew; the clamp to 0 is for a machine whose clock runs ahead of the server's.
  return ms === null ? na : duration(Math.max(0, (now - ms) / 1000));
}
const since = (iso: string): string => sinceAt(parseInstantMs(iso), agesAt);
function shareTraits(shown: Item[], sinceMap: Map<Item, string>) {
  common = sharedTraits(shown.map((i) => memoOf(i).traits));
  const seen = new Set<string>();
  twins = new Set<string>();
  for (const i of shown) {
    const key = `${shortName(i)} ${sinceMap.get(i) ?? na}`;
    if (seen.has(key)) twins.add(key);
    else seen.add(key);
  }
  const line = sharedLine(common);
  const elCommon = $("fleet-common");
  if (elCommon.textContent !== line) elCommon.textContent = elCommon.title = line;
}

function fleetRow(i: Item, sinceText: string, group: string): HTMLLIElement {
  const lamp = lampOf(i.machine);
  const rate = tokRate(i.id);
  const memo = memoOf(i);
  const name = shortName(i);
  const look = `${name} ${sinceText}`;
  const box = el("input", { type: "checkbox", checked: checked.has(i.id) });
  box.setAttribute("aria-label", `Select ${name} ${i.id}`);
  box.dataset.focusKey = `check:${i.id}`;
  // Shift-click ticks or unticks every row from the last clicked one to this one.
  box.addEventListener("click", (e) => {
    const on = box.checked;
    if (e.shiftKey && lastTicked) {
      const picks = $("fleet").querySelectorAll<HTMLElement>(".pick");
      let from = -1;
      let to = -1;
      for (let k = 0; k < picks.length; k++) {
        const pid = picks[k]?.dataset.id;
        if (pid === lastTicked) from = k;
        if (pid === i.id) to = k;
      }
      if (from >= 0 && to >= 0) {
        const lo = Math.min(from, to);
        const hi = Math.max(from, to);
        for (let k = lo; k <= hi; k++) {
          const pick = picks[k];
          const pid = pick?.dataset.id;
          if (!pid) continue;
          if (on) checked.add(pid);
          else checked.delete(pid);
          const rowBox = pick.previousElementSibling as HTMLInputElement | null;
          if (rowBox) rowBox.checked = on;
        }
      } else if (on) checked.add(i.id);
      else checked.delete(i.id);
    } else if (on) checked.add(i.id);
    else checked.delete(i.id);
    lastTicked = i.id;
    lastFleetSnap = "";
    syncBulk();
  });
  const b = el("button", { type: "button", className: "pick" });
  b.setAttribute("aria-label", `${i.name || i.repo || i.id}, ${i.id}, ${i.machine}, ${rate !== null && lamp === "running" ? `${tok(rate)} tok/s, ` : ""}${i.profile}, ${memo.hub}, started ${sinceText === na ? na : `${sinceText} ago`}${i.branch ? `, branch ${i.branch}` : ""}${i.labels?.length ? `, labels ${i.labels.join(", ")}` : ""}`);
  // No `title`: it would repeat the `aria-label` on hover (WCAG 4.1.2).
  b.dataset.id = i.id;
  b.dataset.focusKey = `pick:${i.id}`;
  if (i.id === selected) b.setAttribute("aria-current", "true");
  const state = el("span", { className: "visually-hidden" }, ` (${i.machine})`);
  // The spans can be cut, so each has its full text as `title`, like the row label in resources.ts.
  const repoSpan = el("span", { className: "repo" }, name);
  repoSpan.title = name;
  const rateSpan = el("span", { className: `rate ${lamp}` }, ...(rate !== null && lamp === "running" ? [el("b", {}, tok(rate)), " tok/s"] : [lamp === "running" && i.profile === "gauntlet" ? Object.hasOwn(runs, i.id) ? na : "…" : i.machine]));
  if (lamp !== "running") rateSpan.title = i.machine;
  const profileSpan = el("span", { className: "profile" }, rowLine(memo.traits, common, name, group, twins.has(look) ? i.id : ""));
  profileSpan.title = [i.repo, memo.hub, i.branch, i.profile, i.id].filter(Boolean).join(" · ");
  b.append(state,
    el("span", { className: `lamp ${lamp}`, "aria-hidden": "true" }),
    repoSpan,
    rateSpan,
    profileSpan,
    el("span", { className: "age" }, sinceText),
  );
  b.addEventListener("click", (e) => { if (e.detail < 2) select(i.id, e.detail === 0); }); // a double click opens, not opens and closes
  return el("li", { className: "row" }, box, b);
}

function emptyFleetText() {
  if (fleetLoaded) return "sortie ls returned no machines.";
  if (bootFailed) return "Could not read the fleet because startup failed. Press Retry in the header or reload the page.";
  return fleetFailed ? "Could not read the fleet. Retrying automatically…" : "Reading the fleet…";
}

function renderFleet(opts?: { topology?: boolean; dashboard?: boolean }) {
  const all = queried();
  // One pass for all chips: this runs on each keystroke and poll.
  const lampCounts = new Map<string, number>();
  for (const i of all) lampCounts.set(lampOf(i.machine), (lampCounts.get(lampOf(i.machine)) ?? 0) + 1);
  for (const chip of $("state-chips").querySelectorAll<HTMLButtonElement>("button")) {
    const n = lampCounts.get(chip.dataset.lamp ?? "") ?? 0;
    const countEl = defined(chip.querySelector(".n"));
    if (countEl.textContent !== (fleetLoaded ? String(n) : "n/a")) countEl.textContent = fleetLoaded ? String(n) : "n/a";
    chip.classList.toggle("none", !n);
    chip.setAttribute("aria-pressed", String(chip.dataset.lamp === stateFilter));
  }
  const shown = computeVisible(all);
  const now = nowMs();
  agesAt = now;
  const sinceMap = new Map<Item, string>();
  for (const i of shown) sinceMap.set(i, sinceAt(memoOf(i).createdMs, now));
  shareTraits(shown, sinceMap);
  $("alarm").setAttribute("aria-pressed", String(stateFilter === "failed"));
  const visCount = fleetLoaded ? String(shown.length) : "";
  if ($("visible-count").textContent !== visCount) $("visible-count").textContent = visCount;
  const emptyText = items.length ? "No machines match the current filters." : emptyFleetText();
  const groupNames = new Map<Item, string>();
  const snapParts: string[] = [groupBy, sortBy, selected ?? "", common.join("\x1f"), emptyText];
  for (const i of shown) {
    const g = groupBy === "none" ? "" : groupOf(i);
    if (groupBy !== "none") groupNames.set(i, g);
    const sinceText = sinceMap.get(i) ?? na;
    const rate = tokRate(i.id);
    snapParts.push(`${i.id}\x1f${i.machine}\x1f${rate ?? Object.hasOwn(runs, i.id)}\x1f${sinceText}\x1f${shortName(i)}\x1f${g}\x1f${checked.has(i.id) ? 1 : 0}\x1f${collapsed.has(g) ? 1 : 0}\x1f${i.branch ?? ""}\x1f${i.labels?.join(",") ?? ""}`);
  }
  const fleetSnap = snapParts.join("\x1e");
  const hint = $("machine-hint");
  if (!items.length && hint.textContent === PICK_HINT) hint.textContent = "";
  else if (items.length && !selected && !hint.textContent) hint.textContent = PICK_HINT;
  // With nothing to sort, group or tick, the summary's first steps are what to do.
  for (const tools of document.querySelectorAll<HTMLElement>(".fleet-tools, .fleet-head")) tools.hidden = fleetLoaded && !items.length;
  $("fleet-scope").hidden = !(fleetQuery || view.value || stateFilter);
  const filterCount = `${shown.length} of ${items.length}${stateFilter ? ` · ${LAMP_NAME[stateFilter]}` : ""}`;
  if ($("filter-count").textContent !== filterCount) $("filter-count").textContent = filterCount;
  if (fleetSnap !== lastFleetSnap) {
    lastFleetSnap = fleetSnap;
    const rows: HTMLElement[] = [];
    if (groupBy === "none") rows.push(...shown.map((i) => fleetRow(i, sinceMap.get(i) ?? na, "")));
    else {
      const byGroup = new Map<string, Item[]>();
      for (const i of shown) {
        const name = groupNames.get(i) ?? "";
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
        const head = el("button", { type: "button", className: "group-head" }, el("span", { className: "visually-hidden" }, collapsed.has(name) ? "Collapsed: " : "Expanded: "), groupName, el("span", { className: "count" }, String(ms.length)), ...(failed && groupBy !== "state" ? [el("span", { className: "bad" }, el("span", { className: "lamp failed", "aria-hidden": "true" }), `${failed} failed`)] : []));
        head.dataset.focusKey = `group:${name}`;
        head.setAttribute("aria-expanded", String(!collapsed.has(name)));
        head.addEventListener("click", () => {
          if (!collapsed.delete(name)) collapsed.add(name);
          renderFleet({ topology: false, dashboard: false });
        });
        rows.push(el("li", { className: "group" }, head));
        if (!collapsed.has(name)) rows.push(...ms.map((i) => fleetRow(i, sinceMap.get(i) ?? na, name)));
      }
    }
    // Restore keyboard focus after each list rebuild: every control in it carries a focus key.
    const listFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const emptyNote = el("li", { className: "fleet-empty" }, emptyText);
    $("fleet").replaceChildren(...(rows.length ? rows : [emptyNote]));
    refocus(listFocus, $("fleet"), $("machine-title"));
  }
  syncBulk();
  // Only when the count changed, as each poll comes through here, and only while the filter has the focus.
  if (document.activeElement === $("fleet-filter")) {
    const countText = shown.length === items.length ? `${items.length} machine${items.length === 1 ? "" : "s"} shown` : `Showing ${shown.length} of ${items.length} machines`;
    const live = $("fleet-live");
    if (live.textContent !== countText) live.textContent = countText;
  }
  if (opts?.topology !== false) drawTopology();
  if (opts?.dashboard !== false) renderDashboard();
}

let filterRaf = 0;
function cancelFilterRaf() {
  if (filterRaf) { cancelAnimationFrame(filterRaf); filterRaf = 0; }
}
function setFilter(text: string) {
  cancelFilterRaf();
  const filter = $<HTMLInputElement>("fleet-filter");
  filter.value = fleetQuery = text;
  renderFleet();
}
// Lazy desktops wall (connects only on "Show desktops"; `hideWall` is a no-op before load).
type WallModule = typeof import("./wall.ts");
type WallDeps = Parameters<WallModule["wallCard"]>[0];
let wallMod: WallModule | null = null;
const wallModule = lazyModule(() => import("./wall.ts"), (mod) => { wallMod = mod; });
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

/** Imported once, as each fleet poll draws the dashboard; a failed load clears the cache, so the next poll tries again. */
const insightsModule = lazyModule(() => import("./insights.ts"));
let lastDashSnap: { items: Item[]; runs: typeof runs; fleet: typeof fleetTotals; runsAt: number; view: string; q: string; state: Lamp | null; sort: string; scoped: boolean } | null = null;

function renderDashboard() {
  const box = $("dashboard");
  const scoped = Boolean((view.value && view.value !== "gauntlet") || fleetQuery.trim() || stateFilter);
  $("totals-note").hidden = scoped || selected !== null;
  if (!selected) $("machine-title").textContent = view.value ? `${view.value} overview` : noPickTitle();
  box.hidden = selected !== null || !fleetLoaded;
  if (box.hidden || !view.value) stopWorkload();
  if (box.hidden) return hideWall();
  const fleetArg = scoped && fleetTotals ? null : fleetTotals;
  const sortKey = view.value ? sortBy : "";
  if (lastDashSnap && box.childElementCount > 0 && lastDashSnap.items === items && lastDashSnap.runs === runs && lastDashSnap.fleet === fleetArg && lastDashSnap.runsAt === runsAt && lastDashSnap.view === view.value && lastDashSnap.q === fleetQuery && lastDashSnap.state === stateFilter && lastDashSnap.sort === sortKey && lastDashSnap.scoped === scoped) {
    return;
  }
  const nextSnap = { items, runs, fleet: fleetArg, runsAt, view: view.value, q: fleetQuery, state: stateFilter, sort: sortKey, scoped };
  if (insightsModule.value) {
    lastDashSnap = nextSnap;
    return guard(paintDashboard(insightsModule.value, fleetArg), "action-status", true);
  }
  return guard(insightsModule().then((m) => {
    lastDashSnap = nextSnap;
    return paintDashboard(m, fleetArg);
  }), "action-status", true);
}

function emptyDashboard(): HTMLElement {
  const clear = el("button", { type: "button", className: "mini" }, "Clear filters");
  clear.dataset.focusKey = "clear-filters";
  clear.addEventListener("click", clearFilters);
  return el("p", { className: "hint" }, "No machines match the current filters. ", clear);
}

function clearFilters() {
  if (bulking) {
    setStatus("bulk-status", "A bulk action is already running. Wait for it to finish.", "bad");
    return;
  }
  stateFilter = null;
  activeView = view.value = "";
  setFilter("");
  $($("fleet-filter").closest("[hidden]") ? "machine-title" : "fleet-filter").focus();
}

async function paintDashboard({ firstSteps, overview }: typeof import("./insights.ts"), fleet: typeof fleetTotals) {
  const box = $("dashboard");
  if (box.hidden) return;
  // Bound here, so that stopping is synchronous. If the module does not load, `stopWorkload`
  // stays a no-op and the workload sampler goes on after the dashboard hides: warn.
  void import("./profile-views.ts").then(({ stopSampling }) => { stopWorkload = stopSampling; }).catch((e: unknown) => {
    console.warn("sortie-manager: profile-views import failed, workload sampler stop unavailable", e);
  });
  const dashFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const shown = visibleItems();
  if (!shown.length) stopWorkload();
  // The dashboard does not wait for the wall, whose chunk can be slow or fail. The wall comes
  // after it, unless the dashboard has been hidden by then.
  const cards = shown.length ? overview(shown, {
    view: view.value, now: agesAt, duration, since,
    setFilter, select, shortName, hubOf, runs, fleet, readAt: runsAt, tokRate, tok, linesChanged, sorters: SORTERS, changeView, api, interval: meta?.intervalS ?? 2,
    nowMs: () => serverClock.now(browserClocks.wall(), browserClocks.mono()),
    monoMs: browserClocks.mono,
    timers: browserTimers,
  }) : [items.length ? emptyDashboard() : firstSteps()];
  // Keep an already-mounted wall card attached so refreshes do not detach live previews or lose focus.
  const existingWall = items.length ? box.querySelector<HTMLElement>(":scope > .wall-card") : null;
  if (existingWall) {
    while (box.firstChild && box.firstChild !== existingWall) box.removeChild(box.firstChild);
    for (const c of cards) box.insertBefore(c, existingWall);
  } else {
    box.replaceChildren(...cards);
  }

  void wallCardDeps().then((wall) => {
    if (box.hidden) {
      hideWall();
      return;
    }
    if (items.length) {
      if (wall.parentElement !== box) box.append(wall);
    } else {
      wall.remove();
      hideWall();
    }
    // Only now: the wall holds focusable controls too, and without it the page is shorter, so focusing sooner scrolled it.
    if (document.activeElement === document.body) refocus(dashFocus, box, $("machine-title"));
  });
}

type BulkVerb = "pull" | "release" | "check" | "update";
/** True while a bulk action runs: a second one must not act on the same fleet. */
let bulking = false;
/** What the single-machine pull or release in progress says, "" without one: a second click must not start another. */
let acting = "";
function setActing(text: string) {
  acting = text;
  if (text) setStatus("action-status", text);
  for (const b of document.querySelectorAll<HTMLButtonElement>('[data-act="pull"], [data-act="release"], [data-act="pause"], [data-act="resume"], [data-act="git-login"], [data-act="recover"], [data-act="rename"]')) setBusy(b, text !== "");
}
/** Status of another action: the one in progress stays named, since it is why Pull and Release are disabled. */
const tell = (text: string, tone: "" | "good" | "bad" = "") => setStatus("action-status", acting ? `${dropPeriod(text)}. ${acting}` : text, tone);
function setBusy(b: HTMLButtonElement, on: boolean) {
  b.disabled = on;
  b.setAttribute("aria-busy", String(on));
}
let bulkCancel: AbortController | undefined;
let bulkRetry: { verb: BulkVerb; targets: Item[] } | undefined;

function bulkTargets(verb: BulkVerb, retry?: Item[]) {
  const previous = retry && new Map(retry.map((i) => [i.id, i.created]));
  return items.filter((i) => (previous ? previous.get(i.id) === i.created : checked.has(i.id)) &&
    (verb === "release" || (i.profile === "gauntlet" && (verb === "pull" || !isGone(i.machine)))));
}

function syncBulk() {
  view.disabled = bulking;
  const shown = unfolded();
  const all = $<HTMLInputElement>("check-all");
  let visibleChecked = 0;
  if (checked.size) for (const i of shown) if (checked.has(i.id)) visibleChecked++;
  all.checked = shown.length > 0 && visibleChecked === shown.length;
  all.indeterminate = visibleChecked > 0 && !all.checked;
  $("bulk").classList.toggle("has-selection", checked.size > 0);
  // A cancelled confirm names a button that an empty selection hides.
  if (!checked.size && /^\w+ cancelled/.test($("bulk-status").textContent)) setStatus("bulk-status", "");
  const hiddenChecked = checked.size - visibleChecked;
  const selection = `${visibleChecked} of ${shown.length} visible selected${hiddenChecked ? `, plus ${hiddenChecked} hidden` : ""}`;
  $("bulk-count").replaceChildren(`${visibleChecked} of ${shown.length} visible selected`, ...(hiddenChecked ? [el("strong", {}, `, plus ${hiddenChecked} hidden`)] : []));
  // The count belongs in the name: from the box alone a screen reader hears only "mixed" (WCAG 4.1.2).
  all.setAttribute("aria-label", checked.size ? `Select all visible machines, ${selection}` : "Select all visible machines");
  let tickedCount = 0;
  let gauntletCount = 0;
  let runningGauntletCount = 0;
  if (checked.size) {
    for (const i of items) {
      if (!checked.has(i.id)) continue;
      tickedCount++;
      if (i.profile === "gauntlet") {
        gauntletCount++;
        if (!isGone(i.machine)) runningGauntletCount++;
      }
    }
  }
  const pull = $<HTMLButtonElement>("bulk-pull");
  const check = $<HTMLButtonElement>("bulk-check");
  const update = $<HTMLButtonElement>("bulk-update");
  const release = $<HTMLButtonElement>("bulk-release");
  // `aria-disabled` keeps the button in the tab order, so that its reason (bulk-hint) can be
  // reached (WCAG 2.1.1). bulk() and bulkOnce() check again before they act.
  for (const [btn, off] of [[pull, bulking || gauntletCount === 0], [check, bulking || runningGauntletCount === 0], [update, bulking || runningGauntletCount === 0], [release, bulking || tickedCount === 0]] as const) {
    btn.setAttribute("aria-disabled", String(off));
  }
  const cancel = $<HTMLButtonElement>("bulk-cancel");
  const retry = $<HTMLButtonElement>("bulk-retry");
  const active = document.activeElement;
  // With nothing ticked, the class above hides the four verbs too.
  const held = active === cancel || active === retry || (!checked.size && [pull, check, update, release].some((b) => b === active));
  cancel.disabled = !bulkCancel; // which hides it
  cancel.setAttribute("aria-disabled", String(bulkCancel?.signal.aborted ?? false));
  retry.hidden = !bulkRetry || bulkTargets(bulkRetry.verb, bulkRetry.targets).length === 0; // none left: released elsewhere
  retry.setAttribute("aria-disabled", String(bulking));
  if (held) (!cancel.disabled ? cancel : !retry.hidden ? retry : all).focus();
  // Why a button is off stands in the hint that `aria-describedby` names, never in `title` alone:
  // touch and screen readers do not get a title (WCAG 3.3.1). bulk() and bulkOnce() say it in
  // #bulk-status too, when such a button is pressed.
  const wait = bulking ? "Wait for the running bulk action to finish." : "";
  const needsRunning = runningGauntletCount ? "" : "Check and Update need a ticked gauntlet machine that is not stopped or failed.";
  const pullReason = wait || (gauntletCount ? "" : tickedCount ? "Pull needs a ticked gauntlet machine." : "Tick machines first, then Pull.");
  const releaseReason = wait || (tickedCount ? "" : "Tick machines first, then Release.");
  // A reason that several buttons share (one bulk action running) is said once.
  const dynamic = [...new Set([wait, needsRunning, pullReason, releaseReason])].filter(Boolean).join(" ");
  $("bulk-hint").textContent = `Pull, Check and Update work on gauntlet machines (Check and Update not on stopped or failed ones); Release works on any ticked machine.${dynamic ? ` ${dynamic}` : ""}`;
  $("bulk-why").textContent = bulking && !bulkCancel ? "" : dynamic; // nothing runs while the dialog asks
}

const BULK_BTN: Record<BulkVerb, string> = { pull: "bulk-pull", release: "bulk-release", check: "bulk-check", update: "bulk-update" };

/** Pulls, releases, checks or updates every ticked machine, a few at a time, and reports each failure by machine. */
async function bulk(verb: BulkVerb, retry?: Item[]) {
  if (bulking) {
    // Say why the press did nothing.
    setStatus("bulk-status", "A bulk action is already running. Wait for it to finish.", "bad");
    return;
  }
  bulking = true;
  syncBulk(); // the other verbs become `aria-disabled`; bulk() checks `bulking` for a press on them
  const btn = $(BULK_BTN[verb]);
  btn.setAttribute("aria-busy", "true");
  btn.setAttribute("aria-disabled", "true");
  try { await bulkOnce(verb, retry); } catch (e) {
    setStatus("bulk-status", `Could not complete the bulk action: ${errMessage(e)}. Tick the machines again and retry.`, "bad");
  } finally {
    bulkCancel = undefined;
    bulking = false;
    $("bulk-progress").hidden = true;
    btn.removeAttribute("aria-busy");
    syncBulk();
  }
}

async function bulkOnce(verb: BulkVerb, retry?: Item[]) {
  const targets = bulkTargets(verb, retry);
  if (!targets.length) {
    setStatus("bulk-status", verb === "release" ? "Tick a machine to release" : verb === "pull" ? "Tick a gauntlet machine to pull work from" : "Tick a gauntlet machine that is not stopped or failed", "bad");
    return;
  }
  if (verb === "release" && !(await ask(`Release ${targets.length} machine${targets.length === 1 ? "" : "s"}?`, `This stops each run, releases the machine and deletes its deploy key. Work you have not pulled is lost. Machines: ${targets.map(nameAndId).join(", ")}.`, "Release", true))) { setStatus("bulk-status", `Release cancelled. ${targets.length} machine${targets.length === 1 ? " is" : "s are"} kept. Press Release to release ${targets.length === 1 ? "it" : "them"}.`); return; }
  if (verb === "update" && !(await ask(`Update gauntlet and microagent on ${targets.length} machine${targets.length === 1 ? "" : "s"}?`, "Each machine installs the latest verified release of both. A running gauntlet loop reloads the new binary at its next review boundary.", "Update"))) { setStatus("bulk-status", `Update cancelled. Nothing sent to ${targets.length} machine${targets.length === 1 ? "" : "s"}. Press Update to install the latest gauntlet and microagent.`); return; }
  // A chunk that does not load gets its own words: the catch in bulk() asks to tick the machines again.
  let runBulk: typeof import("./bulk.ts")["runBulk"];
  try {
    ({ runBulk } = await import("./bulk.ts"));
  } catch (e) {
    console.warn("sortie-manager: bulk import failed", e);
    setStatus("bulk-status", "The bulk actions failed to load. Reload the page and try again.", "bad");
    return;
  }
  const [doing, did] = { pull: ["Pulling", "Pulled"], release: ["Releasing", "Released"], check: ["Checking", "Checked"], update: ["Updating", "Updated"] }[verb];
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
    // Else a screen reader that reads the bar hears a percentage, not "3 of 12" (WCAG 4.1.2).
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
        if (r.output.includes("New release:")) { behind++; behindNames.push(nameAndId(i)); } else if (verb === "check") currentNames.push(nameAndId(i));
      } else if (verb === "release") {
        const relPayload = "{}";
        await api(`sessions/${encodeURIComponent(i.id)}/release`, { method: "POST", headers: { "idempotency-key": submitKey(releaseSubmits, i.id, relPayload) }, body: relPayload });
        clearSubmitKey(releaseSubmits, i.id);
      } else {
        const pullPayload = "{}";
        await api(`sessions/${encodeURIComponent(i.id)}/pull`, { method: "POST", headers: { "idempotency-key": submitKey(pullSubmits, i.id, pullPayload) }, body: pullPayload });
        clearSubmitKey(pullSubmits, i.id);
      }
      done++;
      if (verb === "update") doneNames.push(nameAndId(i));
      if (verb === "release") checked.delete(i.id);
    } catch (e) {
      // After a lost answer the key stays, so Retry asks for the same action again, not for a second one.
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
  if (verb === "release" && selected && result.failed.some((i) => i.id === selected)) readStatus(selected); // its run was stopped first
  syncBulk();
  const more = failed.length - BULK_FAILURES_SHOWN;
  const found = verb === "check" ? `${behind ? `; ${behind} with an update available: ${behindNames.join(", ")}` : ""}${currentNames.length ? `; ${currentNames.length} up to date: ${currentNames.join(", ")}` : ""}` : verb === "update" && doneNames.length ? `: ${doneNames.join(", ")}` : "";
  setStatus("bulk-status", `${did} ${done} of ${targets.length}${found}${result.skipped ? `. Cancelled with ${result.skipped} not started` : ""}${failed.length ? `. ${failed.length} failed: ${failed.slice(0, BULK_FAILURES_SHOWN).join("; ")}${more > 0 ? `; and ${more} more` : ""}` : ""}`, failed.length ? "bad" : "good");
  await refreshFleet();
}

function tokRate(id: string): number | null {
  const r = runs[id];
  return r && !("error" in r) ? (r.live ?? r.tokPerS) : null;
}

function inFlight(id: string): number {
  const r = runs[id];
  return r && !("error" in r) ? r.inFlight : 0;
}

/** A machine that stopped has no rate, whatever its last journal said. Replaces `runs` so `visibleMemo` invalidates. */
function dropStoppedRuns() {
  let next: typeof runs | null = null;
  for (const i of items) {
    if (i.machine !== "running" && Object.hasOwn(runs, i.id)) {
      next ??= { ...runs };
      delete next[i.id];
    }
  }
  if (next) runs = next;
}

/** Token counts and rates in the page's compact form. */
const tok = formatCount;

/** Read once a minute: an unchanged note is not announced again. */
function totalsNote(text: string, tone: "" | "bad" = "") {
  if ($("totals-note").textContent !== text) setStatus("totals-note", text, tone);
}

async function refreshGauntlet() {
  const ids = items.filter((i) => i.profile === "gauntlet" && i.machine === "running").map((i) => i.id);
  const gen = ++gauntletGen;
  if (!ids.length) {
    pollOk(gauntletPoll);
    totalsNote("");
    const had = fleetTotals;
    fleetTotals = null; // no gauntlet runs: nothing to total
    runs = {}; // a machine whose gauntlet stopped must not keep showing its last stats
    agentTraces = {};
    if (had) renderFleet();
    renderRunCard();
    return;
  }
  gauntletPoll.active++;
  let r: { traces: Record<string, AgentTelemetry>; machines: Record<string, Run | { error: string }>; fleet: FleetStats & { live: number | null } };
  try {
    r = await api(`gauntlet?ids=${ids.join(",")}`);
  } catch (e) {
    if (gen !== gauntletGen) return;
    pollFail(gauntletPoll, GAUNTLET_POLL_MS);
    const msg = errMessage(e);
    totalsNote(`Could not read gauntlet stats: ${errMessage(e)}. They are read again every minute; if this persists, check the manager logs.`, "bad");
    let next: typeof runs | null = null;
    for (const id of ids) {
      if (!Object.hasOwn(runs, id)) {
        next ??= { ...runs };
        next[id] = { error: msg }; // no answer is on its way
      }
    }
    if (next) runs = next;
    if (selected) renderRunCard();
    if (fleetTotals === undefined) {
      fleetTotals = null;
      renderFleet();
    }
    return;
  } finally {
    gauntletPoll.active--;
  }
  await released(browserTimers);
  if (gen !== gauntletGen) return;
  pollOk(gauntletPoll);
  runs = r.machines;
  runsAt = nowMs();
  const failedMachines = ids.filter((x) => "error" in (runs[x] ?? { error: "" }));
  dropStoppedRuns();
  agentTraces = r.traces;
  const f = r.fleet;
  fleetTotals = f.machines ? f : null; // no machine answered: the note says so
  totalsNote(failedMachines.length ? `${failedMachines.length} of ${ids.length} machines gave no journal stats; totals cover ${f.machines}` : "", "bad");
  renderFleet();
  if (selected) renderRunCard();
}

function renderRunCard(withHead = true) {
  const i = current();
  page?.run(i?.profile === "gauntlet" && i.machine === "running", i && runs[i.id], i && agentTraces[i.id]);
  if (withHead) renderHead();
}

function current(): Item | undefined {
  return items.find((i) => i.id === selected);
}

function stoppedReason(i: Item): string {
  return `${shortName(i)} is ${i.machine}; this needs a running machine.`;
}

/** Machine actions: accessible name (WCAG 4.1.2) and `live` (requires running SSH target). Descriptions live in `#machine-action-hint`. */
const MACHINE_ACTIONS = {
  attach: { verb: "Attach a terminal to the run on", live: true },
  logs: { verb: "Open logs for", live: true },
  shell: { verb: "Open a shell on", live: true },
  "session-shell": { verb: "Open a session shell on", live: true },
  artifacts: { verb: "Open artifacts for", live: true },
  desktop: { verb: "Open the desktop of", live: true },
  pull: { verb: "Pull work from", live: false },
  pause: { verb: "Pause the Grok agent on", live: false },
  resume: { verb: "Resume the cloud agent on", live: false },
  recover: { verb: "Recover session", live: false },
  "git-login": { verb: "Renew GitHub login of", live: true },
  rename: { verb: "Rename", live: false },
  check: { verb: "Check updates of gauntlet and microagent on", live: true },
  update: { verb: "Update gauntlet and microagent on", live: true },
  clone: { verb: "Clone the launch settings of", live: false },
  release: { verb: "Release", live: false },
  dmesg: { verb: "Follow the kernel log of", live: true },
} as const;
type MachineAction = keyof typeof MACHINE_ACTIONS;
const LIVE_ACTIONS: ReadonlySet<string> = new Set(Object.entries(MACHINE_ACTIONS).filter(([, a]) => a.live).map(([k]) => k));
const ACTION_VERB: Record<MachineAction, string> = Object.fromEntries(Object.entries(MACHINE_ACTIONS).map(([k, a]) => [k, a.verb])) as Record<MachineAction, string>;
const actButtons = new Map<MachineAction, HTMLButtonElement>();
const actButton = (name: MachineAction): HTMLButtonElement | null => actButtons.get(name) ?? document.querySelector<HTMLButtonElement>(`[data-act="${name}"]`);

/** Whether the page offers `what` for this machine. One that only needs it running stays on the page and gives the reason (`refusal`). */
function offers(i: Item, what: MachineAction): boolean {
  const gauntlet = i.profile === "gauntlet";
  const cloud = i.backend === "grok" || i.backend === "agy";
  switch (what) {
    case "pull": return gauntlet;
    case "check":
    case "update": return gauntlet && !isGone(i.machine);
    case "pause": return Boolean(meta?.pause && i.backend === "grok" && !isGone(i.machine));
    case "resume": return Boolean(meta?.resume && cloud && !isGone(i.machine));
    case "git-login": return Boolean(meta?.gitLogin && i.backend === "grok" && !isGone(i.machine));
    case "recover": return Boolean(meta?.recover && cloud && i.machine !== "running");
    case "rename": return Boolean(meta?.rename);
    default: return true;
  }
}
const refusal = (i: Item, what: string): string => (isGone(i.machine) && (what === "telemetry" || LIVE_ACTIONS.has(what)) ? stoppedReason(i) : "");

function syncGauntletActions(i: Item) {
  // Every poll, not only the pick: the heading's lamp must not stay green over a machine that failed since.
  $("machine-title").replaceChildren(el("span", { className: `lamp ${lampOf(i.machine)}`, "aria-hidden": "true" }), el("span", { className: "visually-hidden" }, `${i.machine}: `), shortName(i));
  const hintText = [i.repo, i.repo && i.branch, hubOf(i), i.id].filter(Boolean).join("\u00a0· ");
  if ($("machine-hint").textContent !== hintText) $("machine-hint").textContent = hintText;
  // The visible label stays short; the name says which machine it acts on (WCAG 4.1.2). For a
  // stopped machine the name and #troubles say why the action refuses, never `title` alone, which
  // touch and keyboard do not reach (WCAG 3.3.1). A press still answers.
  for (const actName of Object.keys(MACHINE_ACTIONS) as MachineAction[]) {
    const b = actButton(actName);
    if (!b) continue;
    const verb = ACTION_VERB[actName];
    const subject = actName === "release" ? `${shortName(i)} (${i.id})` : shortName(i);
    const refused = refusal(i, actName);
    b.hidden = !offers(i, actName);
    b.setAttribute("aria-label", `${verb} ${subject}${refused && `. ${refused}`}`);
    b.setAttribute("aria-describedby", refused ? "troubles machine-action-hint" : "machine-action-hint");
    b.ariaDisabled = refused ? "true" : null;
  }
  $("jump-telemetry").ariaDisabled = refusal(i, "telemetry") ? "true" : null;
}

function renderFacts(status?: Status, withHead = true, withActions = true) {
  const i = current();
  if (!i) return;
  if (withActions) syncGauntletActions(i);
  $("paseo-controls").hidden = i.profile !== "paseo";
  const connect = document.querySelector<HTMLButtonElement>("#paseo-connect");
  if (connect && i.profile === "paseo" && isGone(i.machine)) connect.disabled = true;
  page?.facts(i, status);
  page?.usage(i.id, Boolean(meta?.usage && i.backend === "grok"));
  if (withHead) renderHead();
}

/** Bumped per status read: a slow earlier one must not overwrite a newer answer. */
let statusGen = 0;

function readStatus(id: string) {
  const gen = ++statusGen;
  void api<Status>(`sessions/${encodeURIComponent(id)}`).then(
    (s) => {
      if (id !== selected || gen !== statusGen) return;
      lastStatus = s;
      if (document.hidden) pendingFleetRender = true;
      else renderFacts(s);
      settled("Could not read this machine's status");
    },
    (e: Error) => {
      if (id !== selected || gen !== statusGen) return;
      lastStatus ??= {} as Status;
      if (document.hidden) pendingFleetRender = true;
      else renderFacts(lastStatus);
      report(`Could not read this machine's status: ${errMessage(e)}. Press Refresh fleet, under the map, to ask again.`);
    },
  );
}

let openerKey: string | undefined;

let wanted: (() => void) | null = null;
/** What draws the machine comes first, so nothing on its page moves once it shows. */
function select(id: string, focusDetail = false) {
  if (page) { open(id, focusDetail); return; }
  // Meanwhile the last pick counts, once: a second press on one row would close what the first opened.
  wanted = () => open(id, focusDetail);
  void loadPage().then(() => { const go = wanted; wanted = null; go?.(); });
}

function open(id: string, focusDetail: boolean) {
  if (id === selected) { deselect(); return; }
  const i = items.find((x) => x.id === id);
  if (!i) return;
  openerKey = document.activeElement?.getAttribute("data-focus-key") ?? undefined;
  // Reset scroll and align the fleet row BEFORE mutating `#machine-body` so layout stays clean.
  $("machine").scrollTop = 0;
  const fleetList = $("fleet");
  const nextPick = fleetList.querySelector<HTMLButtonElement>(`.pick[data-id="${CSS.escape(id)}"]`);
  if (nextPick) showRow(nextPick);
  fleetList.querySelector("[aria-current]")?.removeAttribute("aria-current");
  nextPick?.setAttribute("aria-current", "true");
  selected = id;
  const timeline = $<HTMLDetailsElement>("job-timeline");
  timeline.open = false;
  document.getElementById("job-timeline-results")?.replaceChildren();
  const timelineStatus = document.getElementById("job-timeline-status");
  if (timelineStatus) timelineStatus.textContent = "";
  syncGauntletActions(i); // names the heading before it takes focus
  $("machine-body").hidden = !page;
  $("machine-actions").hidden = false;
  // Stacked, the detail sits below the fleet and the map, and a tap would seem to do nothing. Side
  // by side the page does not scroll. With prefers-reduced-motion it jumps (WCAG 2.3.3).
  if (compactQuery?.matches) $("machine").scrollIntoView({ behavior: reducedMotionQuery?.matches ? "instant" : "smooth", block: "start" });
  $<HTMLButtonElement>("back-to-summary").hidden = false;
  void renderDashboard();
  history.replaceState(null, "", `#${id}`);
  $("profile-title").replaceChildren("Run", el("span", { className: "hint" }, `${i.profile} profile`));
  $("profile-cards").replaceChildren(); // the last machine's cards must not stand under this one's name while its probe runs
  lastStatus = undefined;
  renderFacts(undefined, false, false);
  timeline.open = isGone(i.machine); // what is left to read about a machine that is gone
  if (!acting) setStatus("action-status", ""); // Pull and Release stay disabled until the running one ends, and its line says why
  if (!page) report("This machine's page did not load. Its actions work; close the machine and open it again to load the page.");
  readStatus(id);
  renderRunCard(false);
  watchStats(id);
  if (!page || !telemetry) {
    renderHead();
    drawTopology();
  }
  paseo?.connection();
  pollOk(probePoll);
  void probe(id, i.profile);
  stopProbePoll?.();
  stopProbePoll = everyMs(browserTimers, () => { if (selected === id && !document.hidden && pollDue(probePoll)) void probe(id, i.profile); }, PROBE_POLL_MS);
  // A pick by keyboard, or from the dashboard or a launch, moves the focus to the detail; a click
  // on a fleet row leaves it on the row (WCAG 2.4.3). Placed after all DOM writes so focus() never forces a mid-open layout.
  if (focusDetail) $("machine-title").focus();
}

/** Scrolls the list, not the page, to the row of the open machine. */
function showRow(pick?: HTMLElement | null) {
  const list = $("fleet");
  const row = (pick ?? list.querySelector('[aria-current="true"]'))?.closest("li")?.getBoundingClientRect();
  if (!row) return; // filtered out, or in a folded group
  const edge = list.getBoundingClientRect().top + list.clientTop;
  const top = edge + (list.querySelector<HTMLElement>(".group")?.offsetHeight ?? 0); // the group headings stay at the top
  const bottom = edge + list.clientHeight;
  if (row.top < top) list.scrollTop -= top - row.top;
  else if (row.bottom > bottom) list.scrollTop += row.bottom - bottom;
}

function deselect() {
  wanted = null;
  pendingSample = null;
  pendingInfo = null;
  pendingDisconnect = false;
  statsWS?.close();
  statsWS = null;
  stopProbePoll?.();
  selected = null;
  $("machine").scrollTop = 0;
  $("fleet").querySelector("[aria-current]")?.removeAttribute("aria-current");
  $("machine-title").textContent = noPickTitle();
  $("machine-hint").textContent = PICK_HINT;
  $("machine-body").hidden = true;
  $("machine-actions").hidden = true;
  page?.usage(null, false);
  $<HTMLButtonElement>("back-to-summary").hidden = true;
  history.replaceState(null, "", location.pathname);
  if (!acting) setStatus("action-status", "");
  drawTopology();
  return renderDashboard();
}

function watchStats(id: string) {
  pendingSample = null;
  pendingInfo = null;
  pendingDisconnect = false;
  streamDown = "";
  statsWS?.close();
  statsWS = null;
  if (!page || !telemetry) return;
  telemetry.select(id);
  telemetryView?.clear();
  page.host(null);
  renderHead();
  drawScope();
  drawTopology();
  const picked = items.find((i) => i.id === id);
  setStatus("telemetry-state", picked && isGone(picked.machine) ? `No telemetry while this machine is ${picked.machine}` : "Opening telemetry…");
  if (picked && isGone(picked.machine)) return;
  let live = false; // a sample has come since the stream was last down
  function disconnected(message: string) {
    live = false;
    pendingSample = null;
    streamDown = message;
    if ((telemetry?.disconnect() ?? false) && picked) activity.toast(`${shortName(picked)}: telemetry disconnected`, "caution");
    if (document.hidden) {
      pendingDisconnect = true;
      return;
    }
    pendingDisconnect = false;
    $("telemetry-state").textContent = message;
    telemetryView?.clear(telemetry?.summary());
    page?.uptime(na);
    renderHead();
    drawScope();
    drawTopology();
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
    // "null" and "42" are valid JSON too.
    if (typeof msg !== "object" || msg === null) return;
    if (msg.t === "info" && msg.info) {
      if (document.hidden) pendingInfo = msg.info;
      else {
        pendingInfo = null;
        page?.host(msg.info);
      }
    }
    if (msg.t === "m" && msg.m) {
      live = true;
      renderMetrics(msg.m);
    }
    if (msg.t === "down") {
      const secs = Math.round((msg.retryMs ?? 0) / 1000);
      disconnected(`${live ? "Stream lost" : "No telemetry"}, retrying${secs > 0 ? ` in ${secs}s` : ""}: ${msg.message ?? ""}`);
    }
  });
  // A stream that never opened (refused) is not one that closed: tell them apart.
  let opened = false;
  ws.addEventListener("open", () => { opened = true; });
  ws.addEventListener("close", () => {
    if (ws !== statsWS) return;
    disconnected(opened ? "Telemetry stream closed. Press Back to summary, then open the machine again" : "Telemetry stream could not open. Press Back to summary, then open the machine again");
  });
}

/** Newest sample received while the tab was hidden; its visible redraw waits for the tab to return. */
let pendingSample: Metrics | null = null;
/** Deferred while the tab is hidden so background updates skip DOM churn until return. */
let pendingInfo: Info | null = null;
let pendingDisconnect = false;
let pendingFleetRender = false;

const killing = new Set<string>();

async function endProcess(pid: number, started: number, comm: string) {
  const i = current();
  if (!i || !(await ask(`End ${comm} (pid ${pid}) on ${shortName(i)}?`, "Sends SIGTERM. The process may ignore it; nothing is restarted.", "End process", true))) {
    // Name the button by its accessible name: a screen reader user finds "End cc1, pid 41", not "×" (WCAG 2.4.6, 4.1.2).
    if (i && selected === i.id) tell(`End cancelled. ${comm} (pid ${pid}) keeps running on ${shortName(i)}. Press End ${comm}, pid ${pid} to end it.`);
    return;
  }
  const killId = `${i.id}:${pid}:${started}`;
  if (killing.has(killId)) return;
  killing.add(killId);
  const syncBtn = (busy: boolean) => {
    const btn = document.querySelector<HTMLButtonElement>(`[data-focus-key="end-${pid}"]`);
    if (btn) setBusy(btn, busy);
  };
  syncBtn(true);
  try {
    // The start time goes along: if the pid now names another process, the server refuses. The key
    // stays the same for a retry, so an answer that was lost is replayed, not a second signal sent.
    const killPayload = JSON.stringify({ pid, started });
    await api(`sessions/${encodeURIComponent(i.id)}/kill`, { method: "POST", headers: { "idempotency-key": submitKey(pullSubmits, `kill:${i.id}`, killPayload) }, body: killPayload });
    clearSubmitKey(pullSubmits, `kill:${i.id}`);
    tell(`Sent SIGTERM to ${comm} (pid ${pid}) on ${shortName(i)}`, "good");
  } catch (e) {
    releaseSubmitKey(pullSubmits, `kill:${i.id}`, e);
    tell(`Could not end ${comm} (pid ${pid}) on ${shortName(i)}: ${errMessage(e)}. Press End ${comm}, pid ${pid} to try again.`, "bad");
  } finally {
    killing.delete(killId);
    syncBtn(false);
  }
}

function endButton(pid: number, started: number, comm: string): HTMLElement {
  // No `title`: it would repeat the `aria-label` on hover (WCAG 4.1.2).
  const b = el("button", { type: "button", className: "close" }, icon("M6 6l12 12M18 6 6 18"));
  b.setAttribute("aria-label", `End ${comm}, pid ${pid}`);
  b.dataset.focusKey = `end-${pid}`;
  if (selected && killing.has(`${selected}:${pid}:${started}`)) setBusy(b, true);
  b.addEventListener("click", () => void endProcess(pid, started, comm));
  return b;
}

function renderMetrics(m: Metrics, counted = false) {
  if (!page || !telemetry || !telemetryView) return;
  if (!counted) {
    const alerts = telemetry.record(m, { fs: m.fs, psiMemory: m.psi.memory ?? null, oomKills: m.oomKills });
    const i = current();
    if (i) for (const message of alerts) activity.toast(`${shortName(i)}: ${message}`, "failed");
  }
  // The process rows are replaced below: under a pressed End button that would lose the press.
  if (document.hidden || document.querySelector("#processes :active")) {
    pendingSample = m;
    return;
  }
  pendingSample = null;
  pendingDisconnect = false;
  streamDown = "";
  const status = $("telemetry-state");
  const live = meta ? `live, every ${meta.intervalS}s` : "live";
  if (status.textContent !== live) status.textContent = live;
  telemetryView.show(m, telemetry.summary());
  page.uptime(duration(m.uptimeS));
  renderHead();
  drawScope();
  drawTopology();
}

/** Counts the probes: the 30 s timer can start one while a slow one runs, and only the newest may draw. */
let probeGen = 0;
let paseo: ReturnType<typeof import("./paseo.ts").mountPaseo> | undefined;

async function probe(id: string, profile: string) {
  const gen = ++probeGen;
  const picked = items.find((i) => i.id === id);
  if (!page || !picked) return;
  if (profile !== "paseo" && isGone(picked.machine)) {
    if (id === selected) page.note(`This machine is ${picked.machine}, so its ${profile} profile cannot be read.`);
    return;
  }
  if (id === selected) page.asking(profile);
  probePoll.active++;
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
      cards = [{ kind: "kv", title: "Paseo daemon", rows: [["Version", state.version ?? "n/a"], ["Agents", state.agents ? `${state.agents.running} running · ${state.agents.total} total` : "n/a"]] }];
    } else {
      ({ cards } = await api<{ cards: Card[] }>(`sessions/${encodeURIComponent(id)}/probe?profile=${encodeURIComponent(profile)}`));
    }
    await released(browserTimers);
    if (id !== selected || gen !== probeGen) return;
    pollOk(probePoll);
    if (cards.length) page.cards(cards);
    else page.note("This profile has nothing to show beyond telemetry. Open a shell to look around, or check its logs for output.");
  } catch (e) {
    if (id === selected && gen === probeGen) {
      pollFail(probePoll, PROBE_POLL_MS);
      page.note(`Could not read the ${profile} profile: ${errMessage(e)}. It retries every 30 seconds; close the machine and open it again to retry now.`, true);
    }
  } finally {
    probePoll.active--;
  }
}

// Terminals and desktops load on first use: xterm and noVNC are heavy, and most visits only watch the fleet.
let dockPromise: Promise<Dock> | null = null;
let dockInst: Dock | null = null;
/* Preloads terminal chunk on hover/focus of terminal actions (once per page; retries on failure). */
let dockWarmed = false;
function warmDock(): void {
  if (dockWarmed) return;
  dockWarmed = true;
  // The sheet loads beside the chunk, not after it. The Dock takes it over and names its failure.
  const css = document.querySelector<HTMLLinkElement>('link[href$="xterm.css"]');
  if (!css) {
    const link = el("link", { rel: "stylesheet" });
    link.href = "/xterm.css";
    link.addEventListener("error", () => { link.dataset.xtermCssFailed = "true"; });
    document.head.append(link);
  }
  void dock().catch((e: unknown) => {
    console.warn("sortie-manager: terminal chunk warm failed, will retry on next intent", e);
    dockWarmed = false; document.querySelector('link[href$="xterm.css"]')?.remove();
  });
}
/* Every button that opens a terminal or a desktop, and the dock's own. */
function warmDockOnIntent(): void {
  const targets = document.querySelectorAll<HTMLButtonElement>('[data-act="attach"], [data-act="logs"], [data-act="shell"], [data-act="session-shell"], [data-act="dmesg"], [data-act="desktop"], #dock-toggle');
  for (const b of targets) {
    b.addEventListener("pointerenter", warmDock, { once: true, passive: true });
    b.addEventListener("focus", warmDock, { once: true });
  }
}
function dock(): Promise<Dock> {
  if (dockInst) return Promise.resolve(dockInst);
  // After a failed load the next open tries again; the callers say that it did not load.
  dockPromise ??= import("./term.ts")
    .then(({ Dock }) => (dockInst = new Dock(defined(document.querySelector(".dock")), $("tabs"), $("panes"), $<HTMLButtonElement>("dock-toggle"), gpuAllowed)))
    .catch((e: unknown) => {
      dockPromise = null;
      throw e;
    });
  return dockPromise;
}
function openDesktop(title: string, id: string) {
  if (dockInst) {
    try { dockInst.desktop(title, id); } catch (e) {
      console.warn("sortie-manager: desktop open failed", e);
      setStatus("action-status", "The desktop view failed to open. Reload the page to try again.", "bad");
    }
    return;
  }
  void dock().then(
    (d) => d.desktop(title, id),
    (e: unknown) => {
      console.warn("sortie-manager: desktop dock import failed", e);
      setStatus("action-status", "The desktop view did not load. Reload the page to try again.", "bad");
    },
  ).catch((e: unknown) => {
    // The rejection handler above does not see an error of `d.desktop(...)`.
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

function term(kind: string, extra: Record<string, string> = {}, i = current()) {
  if (!i) return Promise.resolve(null);
  const name = shortName(i);
  // No prototype, so that `constructor` or `toString` is not found as a title.
  const titles: Record<string, string> = Object.assign(Object.create(null) as Record<string, string>, { attach: "attach", logs: "logs", shell: "shell", "session-shell": "session shell", dmesg: "kernel log", show: `commit ${extra.mode?.slice(0, 7)}`, components: extra.mode === "check" ? "update check" : "update" });
  const title = `${titles[kind] ?? kind} ${name}`;
  const params = { kind, id: i.id, ...extra };
  if (dockInst) {
    try { return dockInst.open(title, "/ws/term", params); } catch {
      setStatus("action-status", "Could not open the terminal, so nothing ran. Reload the page, then press the terminal button again.", "bad");
      return Promise.resolve(null);
    }
  }
  return dock().then((d) => d.open(title, "/ws/term", params)).catch(() => {
    setStatus("action-status", "Could not open the terminal, so nothing ran. Reload the page, then press the terminal button again.", "bad");
    return null;
  });
}

const artifactsModule = lazyModule(() => import("./artifacts.ts"));

async function act(what: MachineAction, opener?: HTMLElement | null) {
  const i = current();
  if (!i) return;
  // A press answers at once here: ssh to a stopped machine fails only minutes later. Check and
  // Update can still be pressed when the machine stops after it was picked.
  if (LIVE_ACTIONS.has(what) && isGone(i.machine)) {
    tell(stoppedReason(i), "bad");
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
      if (artifactsModule.value) {
        artifactsModule.value.openArtifacts(i.id, opener, browserTimers, `${shortName(i)} · ${i.id}`);
        return;
      }
      try {
        const { openArtifacts } = await artifactsModule();
        if (current()?.id === i.id) openArtifacts(i.id, opener, browserTimers, `${shortName(i)} · ${i.id}`);
      } catch (e) {
        if (current()?.id === i.id) setStatus("action-status", `Could not open artifacts: ${errMessage(e)}. Press Artifacts to try again.`, "bad");
      }
      return;
    case "desktop":
      openDesktop(`desktop ${shortName(i)}`, i.id);
      return;
    case "clone":
      return (launchInst ?? await launchForm()).clone(i, opener);
    case "check":
      void term("components", { mode: "check" });
      return;
    case "update":
      if (!(await ask(`Update gauntlet and microagent on ${shortName(i)}?`, "A running gauntlet loop reloads the new binary at its next review boundary.", "Update"))) { if (selected === i.id) tell(`Update cancelled. Nothing sent to ${shortName(i)}. Press Update to install the latest gauntlet and microagent.`); return; }
      // The key stays the same for a retry: after a lost socket (`null`) the server may still be running or replaying it; any exit code releases the claim.
      void term("components", { mode: "update", idem: submitKey(updateSubmits, i.id, JSON.stringify({ mode: "update" })) }, i).then((code) => { if (code !== null) clearSubmitKey(updateSubmits, i.id); refreshFleet(); });
      return;
    case "pause": {
      if (!(await ask(`Pause Grok agent on ${shortName(i)}?`, "Ends the active Grok agent turn without stopping the VM and marks the session no-hold.", "Pause"))) {
        if (selected === i.id) tell(`Pause cancelled. ${shortName(i)} is unchanged.`);
        return;
      }
      setActing(`Pausing ${shortName(i)}…`);
      try {
        const key = submitKey(pullSubmits, `pause:${i.id}`, "{}");
        await api(`sessions/${encodeURIComponent(i.id)}/pause`, { method: "POST", headers: { "idempotency-key": key }, body: "{}" });
        clearSubmitKey(pullSubmits, `pause:${i.id}`);
        setStatus("action-status", `Paused Grok agent on ${shortName(i)}`, "good");
        void refreshFleet();
      } catch (e) {
        releaseSubmitKey(pullSubmits, `pause:${i.id}`, e);
        setStatus("action-status", `Could not pause ${shortName(i)}: ${errMessage(e)}. Press Pause to try again.`, "bad");
      } finally {
        setActing("");
      }
      return;
    }
    case "resume": {
      setActing(`Resuming ${shortName(i)}…`);
      try {
        const key = submitKey(pullSubmits, `resume:${i.id}`, "{}");
        await api(`sessions/${encodeURIComponent(i.id)}/resume`, { method: "POST", headers: { "idempotency-key": key }, body: "{}" });
        clearSubmitKey(pullSubmits, `resume:${i.id}`);
        setStatus("action-status", `Resumed cloud agent on ${shortName(i)}`, "good");
        void refreshFleet();
      } catch (e) {
        releaseSubmitKey(pullSubmits, `resume:${i.id}`, e);
        setStatus("action-status", `Could not resume ${shortName(i)}: ${errMessage(e)}. Press Resume to try again.`, "bad");
      } finally {
        setActing("");
      }
      return;
    }
    case "git-login": {
      if (!(await ask(`Renew GitHub login of ${shortName(i)}?`, "If GitHub refuses the login, this starts a short agent turn and ends it as soon as the new login works. A new login lasts about an hour. A login that still works is kept, and no turn starts.", "Renew"))) {
        if (selected === i.id) tell(`Renewal cancelled. ${shortName(i)} is unchanged.`);
        return;
      }
      setActing(`Checking the GitHub login of ${shortName(i)}…`);
      try {
        const key = submitKey(pullSubmits, `git-login:${i.id}`, "{}");
        const r = await api<{ login: string }>(`sessions/${encodeURIComponent(i.id)}/git-login`, { method: "POST", headers: { "idempotency-key": key }, body: "{}" });
        clearSubmitKey(pullSubmits, `git-login:${i.id}`);
        setStatus("action-status", r.login === "renewed" ? `Renewed the GitHub login of ${shortName(i)}. It lasts about an hour` : `The GitHub login of ${shortName(i)} still works`, "good");
      } catch (e) {
        releaseSubmitKey(pullSubmits, `git-login:${i.id}`, e);
        setStatus("action-status", `Could not renew the GitHub login of ${shortName(i)}: ${errMessage(e)}. Press Renew GitHub login to try again.`, "bad");
      } finally {
        setActing("");
      }
      return;
    }
    case "recover": {
      setActing(`Recovering ${shortName(i)}…`);
      try {
        const key = submitKey(pullSubmits, `recover:${i.id}`, "{}");
        const r = await api<{ saved?: string | null; connected?: string | null }>(`sessions/${encodeURIComponent(i.id)}/recover`, { method: "POST", headers: { "idempotency-key": key }, body: "{}" });
        clearSubmitKey(pullSubmits, `recover:${i.id}`);
        const detail = r.connected ? `connected ${r.connected}` : r.saved ? `saved ${r.saved}` : "checked";
        setStatus("action-status", `Recovered ${shortName(i)} (${detail})`, "good");
        void refreshFleet();
      } catch (e) {
        releaseSubmitKey(pullSubmits, `recover:${i.id}`, e);
        setStatus("action-status", `Could not recover ${shortName(i)}: ${errMessage(e)}. Press Recover to try again.`, "bad");
      } finally {
        setActing("");
      }
      return;
    }
    case "rename": {
      const { promptText } = dialogModule.value ?? await dialogModule();
      const next = await promptText({
        title: `Rename ${shortName(i)}`,
        label: "Session name",
        initial: i.name ?? "",
        placeholder: "worker-1",
        hint: "Starts with a letter; up to 63 letters, digits, dots, underscores or hyphens. Must not start with bc-.",
        okLabel: "Rename",
        validate: (v) => (/^[a-zA-Z][a-zA-Z0-9_.-]{0,62}$/.test(v) && !v.startsWith("bc-") ? null : "Name must start with a letter, use up to 63 letters, digits, dots, underscores or hyphens, and not start with bc-."),
        opener,
      });
      if (!next || next === i.name) {
        if (selected === i.id && next === null) tell(`Rename cancelled. ${shortName(i)} keeps its name.`);
        return;
      }
      setActing(`Renaming ${shortName(i)}…`);
      try {
        const payload = JSON.stringify({ name: next });
        const key = submitKey(pullSubmits, `rename:${i.id}`, payload);
        await api(`sessions/${encodeURIComponent(i.id)}/rename`, { method: "POST", headers: { "idempotency-key": key }, body: payload });
        clearSubmitKey(pullSubmits, `rename:${i.id}`);
        setStatus("action-status", `Renamed ${i.id} to ${next}`, "good");
        void refreshFleet();
      } catch (e) {
        releaseSubmitKey(pullSubmits, `rename:${i.id}`, e);
        setStatus("action-status", `Could not rename ${shortName(i)}: ${errMessage(e)}. Press Rename to try again.`, "bad");
      } finally {
        setActing("");
      }
      return;
    }
    case "pull": {
      setActing(`Pulling work from ${shortName(i)}…`);
      try {
        const pullPayload = "{}";
        const r = await api<{ refs: { ref: string; subject: string }[] }>(`sessions/${encodeURIComponent(i.id)}/pull`, { method: "POST", headers: { "idempotency-key": submitKey(pullSubmits, i.id, pullPayload) }, body: pullPayload });
        clearSubmitKey(pullSubmits, i.id);
        setStatus("action-status", `${r.refs.length ? `Pulled ${r.refs.length === 1 ? "1 ref" : `${r.refs.length} refs`} from ${shortName(i)}: ${r.refs.map((x) => x.ref).join(", ")}` : `${shortName(i)} has no work to pull`}`, "good");
      } catch (e) {
        releaseSubmitKey(pullSubmits, i.id, e);
        setStatus("action-status", `Could not pull work from ${shortName(i)}: ${errMessage(e)}. Press Pull work to try again.`, "bad");
      } finally {
        setActing("");
      }
      return;
    }
    case "release": {
      if (!(await ask(`Release ${shortName(i)}?`, `This stops the run on ${i.id}, releases the machine and deletes its deploy key. Work you have not pulled is lost.`, "Release", true))) { if (selected === i.id) setStatus("action-status", `Release cancelled. ${shortName(i)} is kept. Press Release to release it.`); return; }
      setActing(`Releasing ${shortName(i)}…`);
      const release = async (relPayload: string) => {
        try {
          await api(`sessions/${encodeURIComponent(i.id)}/release`, { method: "POST", headers: { "idempotency-key": submitKey(releaseSubmits, i.id, relPayload) }, body: relPayload });
          clearSubmitKey(releaseSubmits, i.id);
        } catch (e) {
          releaseSubmitKey(releaseSubmits, i.id, e);
          if (selected === i.id) readStatus(i.id); // sortie stops the run before it looks for work and refuses
          throw e;
        }
      };
      try {
        try {
          await release("{}");
        } catch (e) {
          // Force is for a release sortie refused, which it reports as `internal` (and the server as 502). After any other failure it has
          // not looked for work that is nowhere else, or its answer was lost and it may still be running.
          if (!(e instanceof ApiError && e.kind === "internal" && e.status === 502) || !(await ask(`Could not release ${shortName(i)}. Force it?`, `${errMessage(e)}. Forcing drops work you have not pulled, and forgets a machine that cannot be reached.`, "Force release", true))) throw e;
          await release(JSON.stringify({ force: true }));
        }
      } catch (e) {
        // Another tab or `sortie rm` was faster.
        if (e instanceof ApiError && e.kind === "not_found") { setStatus("action-status", `${shortName(i)} was released already.`); void refreshFleet(); return; }
        setStatus("action-status", answerLost(e) ? `No answer about releasing ${shortName(i)}: ${errMessage(e)}. If it is still listed, press Release to ask again.` : `Could not release ${shortName(i)}: ${errMessage(e)}. Press Release to try again.`, "bad");
        return;
      } finally {
        setActing("");
      }
      checked.delete(i.id);
      if (selected === i.id) {
        deselect();
        $("machine-title").focus({ preventScroll: true }); // the pressed button went with the machine
      }
      setStatus("action-status", `Released ${shortName(i)}`, "good");
      void refreshFleet();
    }
  }
}

/** Counts the reads of the profiles: a slow earlier answer must not replace a newer one. */
let customsGen = 0;
/** Reads the saved scripts. Null when a newer read owns them now. */
async function readCustoms(): Promise<ProfileList | null> {
  const gen = ++customsGen;
  const r = await api<ProfileList>("profiles");
  return gen === customsGen ? r : null;
}
/** Boot's meta fetch. Dialogs reach it through `needMeta()`, which waits for it. */
let bootMeta: Promise<boolean> | null = null;
// Nothing fetches meta again after startup, so this names the Retry in the header, not another try.
const META_LOAD_FAILED = "Could not load the manager settings. Press Retry in the header, or reload the page.";
async function needMeta(otherwise: string): Promise<Meta | null> {
  if ((await bootMeta) && meta) return meta;
  setStatus("action-status", bootFailed ? META_LOAD_FAILED : otherwise, "bad");
  return null;
}

/** Binds a button to a dialog module mounted once; failed loads clear the cache for retry. Warms on hover/focus and invokes synchronously once loaded. */
function lazyDialog(
  button: HTMLButtonElement,
  load: () => Promise<(opener: HTMLButtonElement) => void | Promise<void>>,
  onError: (e: unknown) => void,
): void {
  const once = lazyModule(load);
  warmOnIntent(button, once.warm);
  button.addEventListener("click", () => {
    if (once.value) {
      try {
        const r = once.value(button);
        if (r) void r.catch(onError);
      } catch (e) { onError(e); }
      return;
    }
    button.disabled = true;
    void once()
      .then((open) => open(button))
      .catch(onError)
      .finally(() => { button.disabled = false; });
  });
}

const dialogStatus = (statusId: string) => (e: unknown) => {
  console.error("sortie-manager: action failed", e);
  setStatus(statusId, `Could not complete the action: ${errMessage(e)}. Check the connection, then try again.`, "bad");
};

function setupNomad(jobs: string[]) {
  const button = $<HTMLButtonElement>("open-nomad");
  button.hidden = false;
  lazyDialog(button, async () => {
    const { mountNomad } = await import("./nomad.ts");
    return mountNomad(jobs, api, ask, (s, p) => submitKey(nomadSubmits, s, p), (s) => clearSubmitKey(nomadSubmits, s), browserTimers);
  }, (e) => activity.toast(`Could not open Nomad: ${errMessage(e)}. Press Nomad to try again.`, "failed"));
}

/** Per-submit idempotency keys (reused on retry after lost response; reset on payload change or machine departure). */
const releaseSubmits = new Map<string, { key: string; payload: string }>();
const updateSubmits = new Map<string, { key: string; payload: string }>();
const pullSubmits = new Map<string, { key: string; payload: string }>();
const pruneSubmits = new Map<string, { key: string; payload: string }>();
// Nomad scopes are `nomad:<job>`: no session id, so never in a map a fleet poll prunes. Submit and stop share one, like a profile's save and delete below.
const nomadSubmits = new Map<string, { key: string; payload: string }>();

const mintSubmitKey: () => string = () => crypto.randomUUID();
/** The key for `payload` in `scope`: the kept one, or a new one. A test passes its own `mint`. The key is no credential; the server mints the session token. */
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
/** Clears submit key on definitive errors; retains it on `network`/`protocol` (uncertain outcome) for safe retry. */
function releaseSubmitKey(map: Map<string, { key: string; payload: string }> | { key: string; payload: string }, scope: string, error: unknown): void {
  if (!answerLost(error)) clearSubmitKey(map, scope);
}
const answerLost = (error: unknown): boolean => error instanceof ApiError && ["network", "protocol"].includes(error.kind);

let launchInst: ReturnType<(typeof import("./launch.ts"))["mountLaunch"]> | undefined;
let launchPromise: Promise<ReturnType<(typeof import("./launch.ts"))["mountLaunch"]>> | undefined;
function launchForm() {
  if (launchInst) return Promise.resolve(launchInst);
  return launchPromise ??= import("./launch.ts").then(({ mountLaunch }) => (launchInst = mountLaunch({
    api, ask, guard, setStatus, setBusy, storeGet, storeSet, submitKey, clearSubmitKey, releaseSubmitKey, answerLost, needMeta, peekMeta: () => meta, readCustoms, sshHostOf, refreshFleet, dock, openProvisioning, browserTimers,
    submitted: (job, text) => {
      setStatus("fleet-action-status", submittedLine = text);
      void queueWatch().then((q) => { q.submitted(job); });
    },
    readQueue: () => void queueWatch().then((q) => q.read()),
    fleet: () => items,
    selected: () => selected,
    select: (id) => { select(id, true); },
    attach: (i) => void term("attach", {}, i),
  }))).catch((e: unknown) => { launchPromise = undefined; throw e; });
}
const openLaunch = (opener?: HTMLElement | null): Promise<boolean> => launchInst ? launchInst.open(opener) : launchForm().then((f) => f.open(opener));

/** What the page says of the batch just submitted, until its result takes the place. */
let submittedLine = "";
const watching = (): boolean => !document.hidden || $<HTMLInputElement>("activity-notify").checked;
let queuePromise: Promise<import("./queue.ts").QueueWatch> | undefined;
function queueWatch() {
  return queuePromise ??= import("./queue.ts").then(({ QueueWatch }) => new QueueWatch({
    button: $("open-provisioning"), read: () => api("provisioning"), active: watching, started: () => void refreshFleet(), storeGet, storeSet, timers: browserTimers,
    failed: (text, job) => {
      activity.toast(text, "failed", { key: `queue ${job}`, label: "Open queue", run: () => void guard(openProvisioning($("open-provisioning")), "fleet-action-status") });
      activity.notification(text);
    },
    warned: (text, job) => {
      activity.toast(text, "caution", { key: `queue-warn ${job}`, label: "Open queue", run: () => void guard(openProvisioning($("open-provisioning")), "fleet-action-status") });
    },
    ended: (text, bad, seen) => {
      const line = $("fleet-action-status");
      if (line.textContent !== submittedLine) return;
      if (!bad && !seen) { setStatus(line.id, text, "good"); return; }
      // The toast or the open queue has said it: no second toast.
      line.className = `status-line ${bad ? "bad" : "good"}`;
      line.textContent = text;
    },
  })).catch((e: unknown) => { queuePromise = undefined; throw e; });
}

let showProvisioning: ((opener?: HTMLElement | null) => void) | undefined;
const provisioningModule = lazyModule(() => import("./provisioning.ts"));
async function openProvisioning(opener?: HTMLElement | null) {
  if (showProvisioning) { showProvisioning(opener); return; }
  const [{ provisioningPanel }, watch] = await Promise.all([provisioningModule(), queueWatch()]);
  showProvisioning ??= provisioningPanel(api, (jobs) => { watch.take(jobs, true); }, browserTimers);
  showProvisioning(opener);
}

async function boot() {
  keepFocus();
  syncThemeButton();
  if (theme === "win2k") void applyTheme("win2k", false);
  const themeBtn = $("theme-toggle");
  warmOnIntent(themeBtn, win2kTheme.warm);
  themeBtn.onclick = () => { void applyTheme(theme === "win2k" ? "dark" : "win2k"); };
  const pulse = "M2 12h5l3-9 4 18 3-9h5";
  const layers = "M12 3 2 8l10 5 10-5z M2 12.5l10 5 10-5M2 17l10 5 10-5";
  const shield = "M12 3 4 6v5q0 6 8 10 8-4 8-10V6z M8.5 11.5l2.5 2.5 5-5";
  for (const [id, path] of Object.entries({
    overview: "M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z",
    "open-resources": pulse,
    "open-provisioning": "M3 5h18M3 11h7M3 17h5M22 16.5a5.5 5.5 0 1 1-11 0 5.5 5.5 0 1 1 11 0M16.5 13.5v3h2",
    "open-profiles": layers,
    "open-doctor": shield,
    "open-nomad": "M12 2 21 7v10l-9 5-9-5V7zM8.5 15.5v-7l7 7v-7",
    "map-title": "M9 3h6v5H9z M3 16h6v5H3z M15 16h6v5h-6z M12 8v4M6 16v-4h12v4",
    "refresh-fleet": "M21 10a9 9 0 1 0-2 8M21 4v6h-6",
  })) $(id).prepend(icon(path));
  $("jump-telemetry").onclick = () => {
    const i = current();
    if (i && isGone(i.machine)) { setStatus("action-status", stoppedReason(i), "bad"); return; }
    const title = $("telemetry-title");
    title.focus({ preventScroll: true });
    const machine = $("machine");
    const header = defined(machine.querySelector("header"));
    if (getComputedStyle(header).position === "sticky") {
      machine.scrollTop += title.getBoundingClientRect().top - header.getBoundingClientRect().bottom - 12;
    } else title.scrollIntoView({ block: "start" });
  };
  const showSummary = () => {
    if (selected) void deselect();
    $("machine").scrollTop = 0;
    $("machine-title").focus();
  };
  $("overview").onclick = showSummary;
  // The start page: the whole fleet, no machine open. Loading it again would close the terminals; a new tab still can.
  $("home").onclick = (e) => {
    if (e.ctrlKey || e.metaKey || e.shiftKey) return;
    e.preventDefault();
    if (fleetQuery || view.value || stateFilter) clearFilters();
    showSummary();
    scrollTo(0, 0); // on a small screen the summary is below the list
  };
  const logDetails = $<HTMLDetailsElement>("log-search");
  const timelineDetails = $<HTMLDetailsElement>("job-timeline");
  const operationsModule = lazyModule(() => import("./operations.ts"));
  warmOnIntent(logDetails, operationsModule.warm);
  warmOnIntent(timelineDetails, operationsModule.warm);
  function loadOperations() {
    if (!logDetails.open && !timelineDetails.open) return;
    logDetails.removeEventListener("toggle", loadOperations);
    timelineDetails.removeEventListener("toggle", loadOperations);
    if (operationsModule.value) {
      operationsModule.value.mountOperations(api, () => selected, (iso) => localTime(iso, true));
      return;
    }
    void operationsModule().then(({ mountOperations }) => mountOperations(api, () => selected, (iso) => localTime(iso, true))).catch((e: unknown) => {
      setStatus("action-status", `Could not open manager logs or job timeline: ${errMessage(e)}. Close and reopen the panel to try again.`, "bad");
      logDetails.addEventListener("toggle", loadOperations);
      timelineDetails.addEventListener("toggle", loadOperations);
    });
  }
  logDetails.addEventListener("toggle", loadOperations);
  timelineDetails.addEventListener("toggle", loadOperations);
  // Stamped with the server's clock, like `since`, so that this device's skew does not show.
  activity = new Activity((id) => { if (id === selected) $("machine-title").focus(); else select(id, true); }, () => serverClock.now(browserClocks.wall(), browserClocks.mono()), browserTimers);
  // Meta and the fleet load side by side. The fleet is drawn without the version until meta lands;
  // dialogs wait for it. If meta fails, startup ends here with Retry: nothing fetches it later.
  const metaReady = (async (): Promise<boolean> => {
    try {
      meta = await api<Meta>("meta");
      showFleetCount();
      if (selected) renderFacts(lastStatus);
      if (meta.metricHistory) {
        const button = el("button", { type: "button", id: "open-history" }, icon("M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M12 7v5l3 2"), "History");
        lazyDialog(button, async () => (await import("./history.ts")).mountHistory(api, (id) => { const i = items.find((x) => x.id === id); return i ? shortName(i) : id; }), (e) => activity.toast(`Could not open History: ${errMessage(e)}. Press History to try again.`, "failed"));
        document.querySelector(".bar-actions")?.append(button);
      }
      if (meta.nomadJobs?.length) setupNomad(meta.nomadJobs);
      return true;
    } catch (e) {
      fleetWarn(errMessage(e), true);
      bootFailed = true;
      fleetFailed = true;
      renderFleet();
      // No timer runs after a failed startup, so the only way on is a reload; a cookie that is still valid signs in again.
      const retry = el("button", { type: "button", className: "mini" }, "Retry");
      retry.addEventListener("click", () => location.reload());
      $("fleet-count").replaceChildren("Startup failed ", retry);
      $("fleet-count").classList.add("bad");
      return false;
    }
  })();
  bootMeta = metaReady;
  syncModeRadios();
  for (const r of document.querySelectorAll<HTMLInputElement>('input[name="render"]')) {
    r.addEventListener("change", () => {
      setMode(r.value);
      settled("GPU lost");
      void mountGraphics(true).catch((e: unknown) => console.warn("sortie-manager: graphics mount failed", e));
    });
  }
  // Not awaited: the fleet list must not wait for the renderer.
  const graphics = mountGraphics();
  void graphics;
  warmDockOnIntent();
  // `data-act` is any text to the compiler: the page markup may name only what act() knows.
  for (const b of document.querySelectorAll<HTMLButtonElement>("[data-act]")) {
    const what = b.dataset.act as MachineAction;
    actButtons.set(what, b);
    b.addEventListener("click", () => void guard(act(what, b), "action-status"));
    if (what === "artifacts") warmOnIntent(b, artifactsModule.warm);
    else if (what === "clone") warmOnIntent(b, () => { void launchForm().catch(() => {}); });
    else if (what === "release" || what === "update" || what === "pause" || what === "git-login" || what === "rename") warmOnIntent(b, dialogModule.warm);
  }
  for (const id of ["prune", "bulk-release", "bulk-update"]) warmOnIntent($(id), dialogModule.warm);
  const filter = $<HTMLInputElement>("fleet-filter");
  $("clear-filters").addEventListener("click", clearFilters);
  filter.addEventListener("input", () => {
    fleetQuery = filter.value;
    if (!filterRaf) filterRaf = requestAnimationFrame(() => { filterRaf = 0; renderFleet(); });
  });
  filter.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && filterRaf) {
      cancelFilterRaf();
      renderFleet();
    }
  });
  for (const chip of $("state-chips").querySelectorAll<HTMLButtonElement>("button")) {
    chip.addEventListener("click", () => {
      const lamp = chip.dataset.lamp as Lamp;
      stateFilter = stateFilter === lamp ? null : lamp;
      renderFleet();
    });
  }
  $("alarm").onclick = () => {
    if (stateFilter === "failed" && !activeView && !fleetQuery) stateFilter = null;
    else {
      // It counts the whole fleet, so nothing else may narrow what it lists.
      if (activeView) changeView("");
      if (activeView) return; // a bulk action is running and keeps the view
      stateFilter = "failed";
    }
    setFilter("");
  };
  view.onchange = () => changeView(view.value);
  const group = $<HTMLSelectElement>("fleet-group");
  const sort = $<HTMLSelectElement>("fleet-sort");
  group.value = groupBy;
  sort.value = sortBy;
  group.addEventListener("change", () => {
    groupBy = group.value as GroupBy;
    storeSet(GROUP_KEY, groupBy);
    collapsed.clear();
    renderFleet({ topology: false, dashboard: false });
  });
  sort.addEventListener("change", () => {
    sortBy = sort.value as SortBy;
    storeSet(SORT_KEY, sortBy);
    renderFleet({ dashboard: Boolean(view.value) });
  });
  $<HTMLInputElement>("check-all").addEventListener("change", (e) => {
    const on = (e.target as HTMLInputElement).checked;
    for (const i of unfolded()) {
      if (on) checked.add(i.id);
      else checked.delete(i.id);
    }
    for (const box of $("fleet").querySelectorAll<HTMLInputElement>('input[type="checkbox"]')) box.checked = on;
    lastFleetSnap = "";
    syncBulk();
  });
  for (const [verb, id] of Object.entries(BULK_BTN) as [BulkVerb, string][]) $(id).addEventListener("click", () => void bulk(verb));
  $("bulk-cancel").addEventListener("click", () => {
    bulkCancel?.abort();
    syncBulk();
  });
  $("bulk-retry").addEventListener("click", () => {
    if (bulkRetry) void bulk(bulkRetry.verb, bulkRetry.targets);
  });
  // A held Enter would press what the first press opened: the launch form, a question.
  document.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && e.repeat && (e.target as Element).closest("button, input")) e.preventDefault();
  }, true);
  // "/" jumps to the filter, Escape clears it, and the arrow keys walk the list from there.
  document.addEventListener("keydown", (e) => {
    // A single-character shortcut must leave Ctrl+/ and the like alone (WCAG 2.1.4).
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    const t = e.target as HTMLElement;
    if (e.key === "/" && !t.closest("input, textarea, select, dialog, .dock, [contenteditable]")) {
      e.preventDefault();
      filter.select();
    } else if (e.key === "Escape" && t === filter) {
      cancelFilterRaf();
      const hadQuery = Boolean(fleetQuery);
      filter.value = fleetQuery = "";
      renderFleet();
      // Say why the list has changed: renderFleet writes only the count.
      if (hadQuery) $("fleet-live").prepend("Filter cleared. "); // a view or state may still hide machines: keep the count behind it
    } else if ((e.key === "ArrowDown" || e.key === "ArrowUp") && (t === filter || t.classList.contains("pick"))) {
      const picks = [...$("fleet").querySelectorAll<HTMLButtonElement>(".pick")];
      const at = picks.indexOf(t as HTMLButtonElement);
      const next = at < 0 ? picks[0] : picks[at + (e.key === "ArrowDown" ? 1 : -1)];
      if (!next) return;
      e.preventDefault();
      next.focus();
    }
  });
  const provBtn = $("open-provisioning");
  warmOnIntent(provBtn, () => { provisioningModule.warm(); void queueWatch().catch(() => {}); });
  provBtn.addEventListener("click", (e) => {
    if (showProvisioning) { showProvisioning(e.currentTarget as HTMLElement); return; }
    void guard(openProvisioning(e.currentTarget as HTMLElement), "fleet-action-status");
  });
  lazyDialog($<HTMLButtonElement>("open-resources"), async () => (await import("./resources.ts")).resourceOverview(
    () => visibleItems().map((i) => ({ id: i.id, name: shortName(i), machine: i.machine })),
    () => items.length,
    () => meta?.intervalS ?? 2,
    browserTimers,
  ), dialogStatus("fleet-action-status"));
  const launchBtn = $("open-launch");
  warmOnIntent(launchBtn, () => { void launchForm().catch(() => {}); });
  launchBtn.addEventListener("click", (e) => void guard(openLaunch(e.currentTarget as HTMLElement), "action-status"));
  let profiles: Promise<(opener: HTMLElement) => Promise<void>> | undefined;
  let openProfilesSync: ((opener: HTMLElement) => Promise<void>) | undefined;
  const profilesBtn = $("open-profiles");
  warmOnIntent(profilesBtn, () => {
    profiles ??= import("./profiles.ts").then(({ mountProfiles }) => (openProfilesSync = mountProfiles({ api, ask, guard, setStatus, submitKey, clearSubmitKey, releaseSubmitKey, readCustoms })));
    void profiles.catch(() => { profiles = undefined; });
  });
  profilesBtn.addEventListener("click", (e) => {
    const opener = e.currentTarget as HTMLElement;
    if (openProfilesSync) { void guard(openProfilesSync(opener), "action-status"); return; }
    // One mount for any number of presses: a second would double every listener.
    profiles ??= import("./profiles.ts").then(({ mountProfiles }) => (openProfilesSync = mountProfiles({ api, ask, guard, setStatus, submitKey, clearSubmitKey, releaseSubmitKey, readCustoms })));
    void guard(profiles.then((open) => open(opener), (err: unknown) => { profiles = undefined; throw err; }), "action-status");
  });
  lazyDialog($<HTMLButtonElement>("open-doctor"), async () => (await import("./doctor.ts")).mountDoctor({ api, needMeta, peekMeta: () => meta, current, sshHostOf }), dialogStatus("action-status"));
  const openPalette = $<HTMLButtonElement>("open-palette");
  lazyDialog(openPalette, async () => (await import("./palette.ts")).mountPalette({
    fold, current, refusal,
    items: () => items,
    rate: (id) => { const rate = tokRate(id); return rate === null ? undefined : `${tok(rate)} tok/s`; },
    origin: (i) => [i.repo, hubOf(i), i.branch, i.profile].filter(Boolean).join(" · "),
    offers: (i, what) => offers(i, what as MachineAction),
    open: (id) => { if (id === selected) $("machine-title").focus(); else select(id, true); },
    act: (id, what) => void loadPage().then(() => {
      if (id !== selected) select(id, true);
      if (id === selected) (what === "telemetry" ? $("jump-telemetry") : actButton(what as MachineAction))?.click();
      else setStatus("fleet-action-status", `${id} is no longer listed. Nothing was done.`, "bad");
    }),
  }), dialogStatus("fleet-action-status"));
  // Not Ctrl+K on macOS, where it cuts a text field to the end of the line. In a terminal the keys are the shell's.
  const mac = /Mac|iP/.test(navigator.platform);
  if (mac) defined(openPalette.querySelector("kbd")).textContent = "⌘K";
  openPalette.setAttribute("aria-keyshortcuts", mac ? "Meta+K" : "Control+K");
  document.addEventListener("keydown", (e) => {
    if (e.key.toLowerCase() !== "k" || e.altKey || e.shiftKey || e.ctrlKey === mac || e.metaKey !== mac || (e.target as Element).closest(".dock")) return;
    e.preventDefault(); // Firefox would go to its search bar
    const palette = document.querySelector<HTMLDialogElement>("#palette[open]");
    if (palette) palette.close();
    else if (!e.repeat && !document.querySelector("dialog[open]")) openPalette.click();
  });
  $("back-to-summary").onclick = () => {
    const pending = deselect();
    const before = document.activeElement;
    const done = () => {
      if (selected || before !== document.activeElement) return;
      $("machine-title").focus();
      if (openerKey) document.querySelector<HTMLElement>(`[data-focus-key="${CSS.escape(openerKey)}"]`)?.focus();
    };
    if (pending) void pending.then(done);
    else done();
  };
  $("prune").addEventListener("click", async (e) => {
    const pruneBtn = e.currentTarget as HTMLButtonElement;
    if (pruneBtn.disabled) return; // double-click while the confirm/first prune runs: one prune per submit
    pruneBtn.disabled = true;
    pruneBtn.setAttribute("aria-busy", "true");
    pruneBtn.textContent = "Pruning…";
    let sent = false;
    try {
      if (!(await ask("Prune old sessions?", "sortie forgets archived or cancelled Grok sessions and deletes their deploy keys. Running machines are not touched.", "Prune old sessions"))) { setStatus("fleet-action-status", "Prune cancelled. Nothing pruned. Press Prune old sessions to forget archived or cancelled sessions."); return; }
      sent = true;
      const r = await api<{ removed: string[]; failed?: string }>("prune", { method: "POST", headers: { "idempotency-key": submitKey(pruneSubmits, "prune", "{}") } });
      clearSubmitKey(pruneSubmits, "prune");
      const pruned = r.removed.length ? `Pruned ${r.removed.length} session${r.removed.length === 1 ? "" : "s"}` : "No archived or cancelled sessions";
      if (r.failed) setStatus("fleet-action-status", `${pruned}. Others could not be checked or pruned: ${r.failed}`, "bad");
      else setStatus("fleet-action-status", pruned, "good");
    } catch (e) {
      if (sent) releaseSubmitKey(pruneSubmits, "prune", e);
      else console.error("sortie-manager: prune action failed", e);
      setStatus("fleet-action-status", `Could not prune old sessions: ${errMessage(e)}. Press Prune old sessions to try again.`, "bad");
    } finally {
      pruneBtn.disabled = false;
      pruneBtn.removeAttribute("aria-busy");
      pruneBtn.textContent = "Prune old sessions";
      void refreshFleet();
    }
  });
  // The first fleet read runs beside meta. The timers start only after meta has landed: a failed startup does not poll.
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
  // Read from the first list that arrives: the first try may have failed.
  const bookmarked = () => { if (fleetLoaded && !selected) select(location.hash.slice(1)); return fleetLoaded; };
  let opened = bookmarked();
  // Another machine's bookmark opened in this tab. Any other hash (a skip link) gives way to the pick, for the next reload.
  addEventListener("hashchange", () => {
    const id = location.hash.slice(1);
    if (id !== selected && items.some((i) => i.id === id)) select(id);
    else if (selected) history.replaceState(null, "", `#${selected}`);
  });
  // Hidden pages do not poll, and read at once when they return. With Notify on they do poll: a
  // notification is for a page out of sight.
  everyMs(browserTimers, () => {
    if (!pollDue(fleetPoll)) return;
    if (watching()) void refreshFleet().then(() => { opened ||= bookmarked(); });
  }, FLEET_POLL_MS);
  void guard(queueWatch().then((q) => q.read()), "fleet-action-status"); // launches that failed or go on since the page was last open
  void refreshGauntlet();
  everyMs(browserTimers, () => {
    if (!document.hidden && pollDue(gauntletPoll)) void refreshGauntlet();
  }, GAUNTLET_POLL_MS);
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) return;
    let drewTopo = false;
    let drewScope = false;
    if (pendingFleetRender) {
      pendingFleetRender = false;
      if (fleetLoaded && !fleetFailed) {
        syncProfileOptions();
        $("sync-time").textContent = `Updated ${when(fleetRead, fleetRead, true)}`;
      }
      renderFleet();
      drewTopo = true;
      if (selected) {
        renderFacts(lastStatus);
        renderRunCard();
      }
    }
    if (pendingInfo) {
      const info = pendingInfo;
      pendingInfo = null;
      page?.host(info);
    }
    if (pendingDisconnect) {
      pendingDisconnect = false;
      $("telemetry-state").textContent = streamDown;
      telemetryView?.clear(telemetry?.summary());
      page?.uptime(na);
      renderHead();
      drawScope();
      drewScope = true;
      if (!drewTopo) drawTopology();
      drewTopo = true;
    }
    // Redraw the newest sample that arrived unseen; its history is already folded in.
    if (pendingSample) {
      const sample = pendingSample;
      pendingSample = null;
      renderMetrics(sample, true);
    } else if (selected) {
      if (!drewScope) drawScope();
      if (!drewTopo) drawTopology();
    }
    void refreshFleet().then(refreshGauntlet); // in turn: the stats follow the machines of the new list
    // Another tab may have launched meanwhile. An open queue reads for itself.
    if (!document.querySelector("#provisioning[open]")) void guard(queueWatch().then((q) => q.read()), "fleet-action-status", true);
    const curProfile = selected ? current()?.profile : undefined;
    if (selected && curProfile) void probe(selected, curProfile);
  });
}

/** Shows the error of an event handler's promise. A `background` one runs at every redraw and leaves a line in use alone. */
async function guard(p: Promise<unknown>, statusId?: string, background = false) {
  try {
    await p;
  } catch (e) {
    console.error("sortie-manager: action failed", e);
    if (statusId && !(background && $(statusId).textContent)) setStatus(statusId, `Could not complete the action: ${errMessage(e)}. Check the connection, then try again.`, "bad");
  }
}

void boot().catch((e: unknown) => {
  console.error("sortie-manager: startup failed", e);
  $("fleet-count").textContent = `Startup failed: ${errMessage(e)}`;
});
