import "@fontsource/b612/400.css";
import "@fontsource/b612/700.css";
import "@fontsource/b612-mono/400.css";
import { Dock } from "./term.ts";
import { COLORS, HISTORY, autoscale, lampOf, type Chart, type Graph, type ScopeView, type Series, type TopologyView } from "./viz/model.ts";
import { PotatoScope, PotatoTopology } from "./viz/potato.ts";
import type { FleetStats, RunStats } from "../src/gauntlet.ts";

const FLEET_POLL_MS = 15_000;
const PROBE_POLL_MS = 30_000;
/** The server caches each journal for 45 s, so polling faster only re-reads the cache. */
const GAUNTLET_POLL_MS = 60_000;
const NET_FLOOR_BPS = 64 * 1024;
const DISK_FLOOR_BPS = 1024 * 1024;
const MODE_KEY = "sortie-manager.graphics";

type Item = {
  id: string;
  backend: string;
  machine: string;
  repo: string | null;
  branch: string | null;
  profile: string;
  created: string;
  sortie_version: string | null;
  gauntlet_version: string | null;
  microagent_version: string | null;
  /** Added in sortie after 0.16.0; absent from older builds. */
  dir?: string;
  host?: string | null;
};
type Status = { run: string | null; machine: string; machine_error: string | null };
type Meta = { version: string; profiles: string[]; backends: string[]; intervalS: number; profilesDir: string };
type Custom = { name: string; path: string; script: string };
type Card =
  | { kind: "kv"; title: string; rows: [string, string][] }
  | { kind: "lines"; title: string; lines: string[] }
  | { kind: "progress"; title: string; done: number; total: number; label: string };
type Metrics = {
  uptimeS: number;
  load: [number, number, number];
  procsRunning: number;
  procsTotal: number;
  cpuPct: number | null;
  iowaitPct: number | null;
  stealPct: number | null;
  corePct: (number | null)[];
  ctxtPerS: number | null;
  memTotalKiB: number | null;
  memUsedKiB: number | null;
  memCachedKiB: number | null;
  swapUsedKiB: number | null;
  netRxBps: number | null;
  netTxBps: number | null;
  ifaces: { name: string; rxBps: number | null; txBps: number | null }[];
  diskReadBps: number | null;
  diskWriteBps: number | null;
  tcpInUse: number | null;
  psi: Record<string, number | null>;
  fs: { mount: string; type: string; sizeKiB: number; usedKiB: number }[];
  top: { pid: number; cpu: number; mem: number; elapsedS: number; comm: string }[];
};
type Info = { kernel: string; hostname: string; cpus: number; cpuModel: string | null; os: string | null };

const $ = <T extends HTMLElement = HTMLElement>(id: string) => {
  const el = document.getElementById(id);
  if (!el) throw new Error(`missing #${id}`);
  return el as T;
};

class ApiError extends Error {
  constructor(
    message: string,
    readonly kind: string,
  ) {
    super(message);
  }
}

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`/api/${path}`, { headers: { "content-type": "application/json" }, ...init });
  const body = (await res.json()) as T & { error?: { kind: string; message: string } };
  if (!res.ok || body.error) throw new ApiError(body.error?.message ?? `HTTP ${res.status}`, body.error?.kind ?? "http");
  return body;
}

// ---- formatting: missing values read "n/a", never a made-up zero ----
const na = "n/a";
function bytes(v: number | null, suffix = ""): string {
  if (v === null || !Number.isFinite(v)) return na;
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(v < 10 && i > 0 ? 1 : 0)} ${units[i]}${suffix}`;
}
const kib = (v: number | null) => (v === null ? na : bytes(v * 1024));
const pct = (v: number | null) => (v === null ? na : `${v.toFixed(0)}%`);
function duration(s: number): string {
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  return d ? `${d}d ${h}h` : h ? `${h}h ${m}m` : `${m}m`;
}
function age(iso: string): string {
  const s = (Date.now() - Date.parse(iso)) / 1000;
  return Number.isFinite(s) ? `${duration(Math.max(0, s))} ago` : na;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, props: Partial<HTMLElementTagNameMap[K]> = {}, ...kids: (Node | string)[]) {
  const e = Object.assign(document.createElement(tag), props);
  e.append(...kids);
  return e;
}

function setStatus(id: string, text: string, tone: "" | "good" | "bad" = "") {
  const s = $(id);
  s.textContent = text;
  s.className = `status-line ${tone}`;
}

// ---- state ----
let meta: Meta;
let items: Item[] = [];
let selected: string | null = null;
/** Last `status` answer for the selected machine; kept across fleet refreshes. */
let lastStatus: Status | undefined;
let statsWS: WebSocket | null = null;
let probeTimer: ReturnType<typeof setInterval> | null = null;
let netPeak = NET_FLOOR_BPS;
/** Last gauntlet journal answer per running gauntlet machine. */
/** `live`: tokens per second from gauntlet's Prometheus counter, null until two scrapes a minute apart (or a gauntlet without the endpoint). */
type Run = RunStats & { live: number | null };
let runs: Record<string, Run | { error: string }> = {};
const hist = {
  cpu: [] as (number | null)[],
  iowait: [] as (number | null)[],
  mem: [] as (number | null)[],
  rx: [] as (number | null)[],
  tx: [] as (number | null)[],
  rd: [] as (number | null)[],
  wr: [] as (number | null)[],
};
const pad = (a: (number | null)[]) => [...Array<null>(Math.max(0, HISTORY - a.length)).fill(null), ...a.slice(-HISTORY)];
function push(a: (number | null)[], v: number | null) {
  a.push(v);
  if (a.length > HISTORY) a.shift();
}
function resetHistory() {
  for (const a of Object.values(hist)) a.length = 0;
  netPeak = NET_FLOOR_BPS;
}

// ---- graphics mode: auto tries WebGPU, then WebGL2 (both via three.js), then potato ----
let topo: TopologyView | null = null;
let scope: ScopeView | null = null;
const mode = () => (localStorage.getItem(MODE_KEY) === "potato" ? "potato" : "auto");
const gpuAllowed = () => mode() === "auto" && (topo?.renderer ?? "") !== "Canvas 2D";

async function mountGraphics() {
  topo?.dispose();
  scope?.dispose();
  topo = null;
  scope = null;
  document.body.classList.toggle("potato", mode() === "potato");
  const topoHost = $("topology");
  const scopeHost = $("scope");
  if (mode() === "auto") {
    try {
      const gpu = await import("./viz/gpu.ts");
      const lost = () => {
        localStorage.setItem(MODE_KEY, "potato");
        setStatus("action-status", "The GPU device was lost; switched to potato graphics.", "bad");
        syncModeRadios();
        void mountGraphics();
      };
      topo = await gpu.createGpuTopology(topoHost, lost);
      scope = await gpu.createGpuScope(scopeHost, lost);
    } catch (e) {
      console.warn("GPU renderer unavailable, using Canvas 2D", e);
      topo?.dispose();
      topo = null;
    }
  }
  topo ??= new PotatoTopology(topoHost);
  scope ??= new PotatoScope(scopeHost);
  topo.onPick((id) => select(id));
  $("renderer").textContent = topo.renderer;
  drawTopology();
  drawScope();
}

function syncModeRadios() {
  for (const r of document.querySelectorAll<HTMLInputElement>('input[name="render"]')) r.checked = r.value === mode();
}

function drawTopology() {
  const last = hist.rx.at(-1) ?? null;
  const lastTx = hist.tx.at(-1) ?? null;
  const g: Graph = {
    machines: visibleItems().map((i) => {
      const rate = tokRate(i.id);
      return {
        id: i.id,
        label: i.repo ? i.repo.split("/").pop() ?? i.repo : i.id,
        detail: rate === null ? i.profile : `${tok(rate)} tok/s`,
        lamp: lampOf(i.machine),
        backend: i.host ? `${i.backend} ${i.host}` : i.backend, // one hub per SSH host
      };
    }),
    selected,
    activity: last === null || lastTx === null ? null : Math.min(1, (last + lastTx) / netPeak),
  };
  topo?.render(g);
}

function drawScope() {
  const s = (label: string, color: string, values: (number | null)[]): Series => ({ label, color, values: pad(values) });
  const net = [s("in", COLORS.cyan, hist.rx), s("out", COLORS.magenta, hist.tx)];
  const disk = [s("read", COLORS.cyan, hist.rd), s("write", COLORS.amber, hist.wr)];
  const charts: Chart[] = [
    { key: "cpu", max: 100, series: [s("busy", COLORS.cyan, hist.cpu), s("iowait", COLORS.amber, hist.iowait)] },
    { key: "mem", max: 100, series: [s("used", COLORS.magenta, hist.mem)] },
    { key: "net", max: autoscale(net, NET_FLOOR_BPS), series: net },
    { key: "disk", max: autoscale(disk, DISK_FLOOR_BPS), series: disk },
  ];
  scope?.render(charts, charts.map((c) => document.querySelector<HTMLElement>(`.scope-row[data-chart="${c.key}"]`)!));
}

// ---- fleet ----
let fleetQuery = "";

// visibleItems applies the fleet filter: a case-insensitive substring over the fields a row shows.
function visibleItems(): Item[] {
  const q = fleetQuery.trim().toLowerCase();
  if (!q) return items;
  return items.filter((i) =>
    [i.repo, i.profile, i.backend, i.branch, i.machine, i.host, i.id].some((f) => f?.toLowerCase().includes(q)),
  );
}

async function refreshFleet() {
  try {
    items = ((await api<{ items: Item[] }>("sessions")).items ?? []).sort((a, b) => b.created.localeCompare(a.created));
  } catch (e) {
    $("fleet-count").textContent = e instanceof ApiError && e.kind === "auth" ? e.message : `fleet unavailable: ${(e as Error).message}`;
    return;
  }
  const running = items.filter((i) => i.machine === "running").length;
  $("fleet-count").textContent = `${running} running of ${items.length} machines, sortie ${meta.version}`;
  renderFleet();
  if (selected) renderFacts(lastStatus);
}

function renderFleet() {
  const shown = visibleItems();
  $("fleet").replaceChildren(
    ...(shown.length
      ? shown.map((i) => {
          const b = el("button", { type: "button" });
          b.dataset.id = i.id;
          b.setAttribute("aria-current", String(i.id === selected));
          const rate = tokRate(i.id);
          b.append(
            el("span", { className: `lamp ${lampOf(i.machine)}`, title: i.machine }),
            el("span", { className: "repo", title: i.repo ?? i.id }, i.repo ? (i.repo.split("/").pop() ?? i.repo) : i.id),
            el("span", { className: "profile" }, i.profile),
            el("span", { className: "meta" }, [rate === null ? "" : `${tok(rate)} tok/s`, i.branch, i.backend, i.machine, age(i.created)].filter(Boolean).join(", ")),
          );
          b.addEventListener("click", () => select(i.id));
          return el("li", {}, b);
        })
      : [el("li", { className: "fleet-empty" }, items.length ? "No machines match the filter." : "No machines. Launch one to start.")]),
  );
  drawTopology();
}

// ---- gauntlet across the fleet: from each machine's run journal, finished reviews only ----
function tokRate(id: string): number | null {
  const r = runs[id];
  return r && !("error" in r) ? (r.live ?? r.tokPerS) : null;
}

function tok(n: number): string {
  return n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(n >= 1e5 ? 0 : 1)}k` : n.toFixed(0);
}

/** "N done: X ok, …", listing only the outcomes that happened (a zero category is omitted, not shown as 0). */
function reviewBreakdown(s: { reviews: number; ok: number; failed: number; timeouts: number; skipped: number; other: number }): string {
  const parts = [["ok", s.ok], ["failed", s.failed], ["timed out", s.timeouts], ["skipped", s.skipped], ["other", s.other]] as const;
  const shown = parts.filter(([, n]) => n > 0).map(([label, n]) => `${n} ${label}`);
  return `${s.reviews} done${shown.length ? `: ${shown.join(", ")}` : ""}`;
}

async function refreshGauntlet() {
  const ids = items.filter((i) => i.profile === "gauntlet" && i.machine === "running").map((i) => i.id);
  const box = $("totals");
  box.hidden = ids.length === 0;
  if (!ids.length) return;
  let r: { machines: Record<string, Run | { error: string }>; fleet: FleetStats & { live: number | null } };
  try {
    r = await api(`gauntlet?ids=${ids.join(",")}`);
  } catch (e) {
    setStatus("totals-note", `gauntlet stats unavailable: ${(e as Error).message}`, "bad");
    return;
  }
  runs = r.machines;
  const f = r.fleet;
  $("totals-rate").textContent = tok(f.live ?? f.tokPerS);
  const failedMachines = ids.filter((x) => "error" in (runs[x] ?? { error: "" }));
  const note = failedMachines.length ? `${failedMachines.length} of ${ids.length} machines gave no journal stats; totals cover ${f.machines}` : `${f.machines} machine${f.machines === 1 ? "" : "s"}; ${f.live === null ? "rate counts reviews that finished in the last 10 minutes" : "live rate from gauntlet's token counters"}`;
  setStatus("totals-note", `${note}${f.truncated ? "; a long journal counts only its newest reviews" : ""}`, failedMachines.length ? "bad" : "");
  const rows: [string, string][] = [
    ["Tokens", `${tok(f.tokens)}, ${f.tokens ? Math.round((100 * f.thinking) / f.tokens) : 0}% thinking`],
    ["Reviews", reviewBreakdown(f)],
    ["In flight", String(f.inFlight)],
    ["Lines", f.linesAdded === null ? na : `+${f.linesAdded} / -${f.linesRemoved ?? 0}`],
  ];
  $("totals-list").replaceChildren(...rows.flatMap(([k, v]) => [el("dt", {}, k), el("dd", {}, v)]));
  const agents = Object.entries(f.byAgent).sort((a, b) => b[1].tokens - a[1].tokens);
  const top = agents[0]?.[1].tokens || 1;
  $("agent-tokens").replaceChildren(
    ...agents.map(([name, a]) => el("li", {}, el("span", { className: "agent" }, name), share(a.tokens / top), el("span", { className: "num" }, `${tok(a.tokens)}, ${a.reviews} reviews`))),
  );
  renderFleet();
  if (selected) renderRunCard();
}

function renderRunCard() {
  const r = selected ? runs[selected] : undefined;
  const box = $("run-card");
  box.hidden = !r;
  if (!r) return;
  if ("error" in r) {
    box.replaceChildren(el("h4", {}, "This run"), el("p", { className: "status-line bad" }, r.error));
    return;
  }
  const rows: [string, string][] = [
    ["Started", r.started ? `${new Date(r.started).toLocaleString()} (${age(r.started)})` : "no run yet"],
    ["Throughput", `${r.live === null ? `${tok(r.tokPerS)} tok/s over reviews finished in 10 minutes` : `${tok(r.live)} tok/s live`}, ${r.tokPerAgentS === null ? na : `${tok(r.tokPerAgentS)} tok/s per agent`}`],
    ["Tokens", `${tok(r.tokens)}, ${tok(r.thinking)} thinking`],
    ["Reviews", `${reviewBreakdown(r)}; ${r.inFlight} in flight${r.truncated ? "; newest reviews only (long journal)" : ""}`],
    ["Lines", r.linesAdded === null ? na : `+${r.linesAdded} / -${r.linesRemoved ?? 0}`],
    ["Agents", Object.entries(r.byAgent).map(([n, a]) => `${n} ${tok(a.tokens)}`).join(", ") || na],
  ];
  box.replaceChildren(el("h4", {}, "This run"), el("dl", { className: "facts" }, ...rows.flatMap(([k, v]) => [el("dt", {}, k), el("dd", {}, v)])));
}

function current(): Item | undefined {
  return items.find((i) => i.id === selected);
}

function renderFacts(status?: Status) {
  const i = current();
  if (!i) return;
  const rows: [string, string][] = [
    ["Session", i.id],
    ["Repo", i.repo ? `${i.repo}${i.branch ? ` (${i.branch})` : ""}` : na],
    ["Backend", i.host ? `${i.backend} (${i.host})` : i.backend],
    ["Checkout", i.dir ?? na],
    ["Machine", status?.machine_error ? `${i.machine}: ${status.machine_error}` : i.machine],
    ["Run", status?.run ?? "asking"],
    ["Started", `${new Date(i.created).toLocaleString()} (${age(i.created)})`],
    ["Versions", `sortie ${i.sortie_version ?? na}, gauntlet ${i.gauntlet_version ?? na}, microagent ${i.microagent_version ?? na}`],
  ];
  $("facts").replaceChildren(...rows.flatMap(([k, v]) => [el("dt", {}, k), el("dd", {}, v)]));
}

function select(id: string) {
  if (id === selected) return;
  selected = id;
  const i = current();
  if (!i) return;
  $("machine-title").textContent = i.repo ? `${i.repo.split("/").pop()} on ${i.backend}` : `${i.id} on ${i.backend}`;
  $("machine-hint").hidden = true;
  $("machine-body").hidden = false;
  for (const b of document.querySelectorAll<HTMLButtonElement>("[data-profile]")) b.hidden = b.dataset.profile !== i.profile;
  $("profile-title").textContent = `Profile: ${i.profile}`;
  for (const b of $("fleet").querySelectorAll<HTMLButtonElement>("button")) b.setAttribute("aria-current", String(b.dataset.id === id));
  drawTopology();
  lastStatus = undefined;
  renderFacts();
  setStatus("action-status", "");
  void api<Status>(`sessions/${id}`).then(
    (s) => {
      if (id !== selected) return;
      lastStatus = s;
      renderFacts(s);
    },
    (e: Error) => id === selected && setStatus("action-status", `status: ${e.message}`, "bad"),
  );
  renderRunCard();
  watchStats(id);
  void probe(id, i.profile);
  if (probeTimer) clearInterval(probeTimer);
  probeTimer = setInterval(() => selected === id && void probe(id, i.profile), PROBE_POLL_MS);
}

// ---- telemetry ----
function watchStats(id: string) {
  statsWS?.close();
  resetHistory();
  drawScope();
  for (const k of ["kernel", "pressure"]) $(k).replaceChildren();
  $("telemetry-state").textContent = "opening a telemetry stream (one SSH connection)";
  const ws = new WebSocket(`${location.origin.replace(/^http/, "ws")}/ws/stats?id=${encodeURIComponent(id)}`);
  statsWS = ws;
  ws.addEventListener("message", (e) => {
    if (ws !== statsWS) return;
    const msg = JSON.parse(e.data as string) as { t: string; info?: Info; m?: Metrics; message?: string };
    if (msg.t === "info" && msg.info) renderInfo(msg.info);
    if (msg.t === "m" && msg.m) renderMetrics(msg.m);
    if (msg.t === "down") $("telemetry-state").textContent = `stream lost, retrying: ${msg.message ?? ""}`;
  });
  ws.addEventListener("close", () => {
    if (ws === statsWS) $("telemetry-state").textContent = "telemetry stream closed";
  });
}

function renderInfo(i: Info) {
  const rows: [string, string][] = [
    ["Host", i.hostname],
    ["Kernel", i.kernel],
    ["OS", i.os ?? na],
    ["CPU", `${i.cpus} x ${i.cpuModel ?? "unknown model"}`],
  ];
  $("kernel").replaceChildren(...rows.flatMap(([k, v]) => [el("dt", {}, k), el("dd", {}, v)]));
}

/** A load bar: amber past 75 %, red past 90 %. */
function meter(fraction: number): HTMLElement {
  return share(fraction, fraction > 0.9 ? "failed" : fraction > 0.75 ? "caution" : "");
}

/** A plain proportion bar; `tone` is a `.bar-meter` modifier class. */
function share(fraction: number, tone = ""): HTMLElement {
  const m = el("span", { className: `bar-meter ${tone}` });
  const fill = el("span");
  fill.style.width = `${Math.min(100, Math.max(0, fraction * 100)).toFixed(1)}%`;
  m.append(fill);
  return m;
}

function renderMetrics(m: Metrics) {
  $("telemetry-state").textContent = `live, every ${meta.intervalS}s`;
  const memPct = m.memTotalKiB && m.memUsedKiB !== null ? (100 * m.memUsedKiB) / m.memTotalKiB : null;
  push(hist.cpu, m.cpuPct);
  push(hist.iowait, m.iowaitPct);
  push(hist.mem, memPct);
  push(hist.rx, m.netRxBps);
  push(hist.tx, m.netTxBps);
  push(hist.rd, m.diskReadBps);
  push(hist.wr, m.diskWriteBps);
  netPeak = Math.max(NET_FLOOR_BPS, ...[...hist.rx, ...hist.tx].filter((v): v is number => v !== null));
  $("v-cpu").textContent = `${pct(m.cpuPct)} busy, ${pct(m.iowaitPct)} iowait, ${pct(m.stealPct)} steal`;
  $("v-mem").textContent = `${kib(m.memUsedKiB)} of ${kib(m.memTotalKiB)}, cache ${kib(m.memCachedKiB)}, swap ${kib(m.swapUsedKiB)}`;
  $("v-net").textContent = `in ${bytes(m.netRxBps, "/s")}, out ${bytes(m.netTxBps, "/s")}, TCP ${m.tcpInUse ?? na}`;
  $("v-disk").textContent = `read ${bytes(m.diskReadBps, "/s")}, write ${bytes(m.diskWriteBps, "/s")}`;
  $("cores").replaceChildren(
    ...m.corePct.map((c, i) => {
      const box = el("div", { className: `core${c === null ? " missing" : ""}`, title: `core ${i}: ${pct(c)}` });
      if (c !== null) {
        const f = el("span");
        f.style.height = `${c.toFixed(0)}%`;
        box.append(f);
      }
      return box;
    }),
  );
  const pressure: [string, string][] = [
    ["Load", m.load.map((x) => x.toFixed(2)).join(", ")],
    ["Tasks", `${m.procsRunning} running of ${m.procsTotal}`],
    ["Context switches", m.ctxtPerS === null ? na : `${Math.round(m.ctxtPerS)}/s`],
    ["CPU pressure", m.psi.cpu === null || m.psi.cpu === undefined ? na : `${m.psi.cpu}% (10s)`],
    ["Memory pressure", m.psi.memory === null || m.psi.memory === undefined ? na : `${m.psi.memory}% (10s)`],
    ["I/O pressure", m.psi.io === null || m.psi.io === undefined ? na : `${m.psi.io}% (10s)`],
    ["Uptime", duration(m.uptimeS)],
  ];
  $("pressure").replaceChildren(...pressure.flatMap(([k, v]) => [el("dt", {}, k), el("dd", {}, v)]));
  $("filesystems").querySelector("tbody")!.replaceChildren(
    ...m.fs.map((f) =>
      el(
        "tr",
        {},
        el("td", {}, f.mount),
        el("td", {}, f.type),
        el("td", {}, meter(f.sizeKiB ? f.usedKiB / f.sizeKiB : 0), kib(f.usedKiB)),
        el("td", { className: "num" }, kib(f.sizeKiB)),
      ),
    ),
  );
  $("processes").querySelector("tbody")!.replaceChildren(
    ...m.top.map((p) =>
      el("tr", {}, el("td", { className: "num" }, String(p.pid)), el("td", {}, p.comm), el("td", { className: "num" }, `${p.cpu}%`), el("td", { className: "num" }, `${p.mem}%`), el("td", { className: "num" }, duration(p.elapsedS))),
    ),
  );
  $("ifaces").querySelector("tbody")!.replaceChildren(
    ...m.ifaces.map((f) => el("tr", {}, el("td", {}, f.name), el("td", { className: "num" }, bytes(f.rxBps, "/s")), el("td", { className: "num" }, bytes(f.txBps, "/s")))),
  );
  drawScope();
  drawTopology();
}

// ---- profile panel ----
async function probe(id: string, profile: string) {
  const box = $("profile-cards");
  try {
    const { cards } = await api<{ cards: Card[] }>(`sessions/${id}/probe?profile=${encodeURIComponent(profile)}`);
    if (id !== selected) return;
    box.replaceChildren(
      ...(cards.length
        ? cards.map((c) => {
            const card = el("section", { className: "card" }, el("h4", {}, c.title));
            if (c.kind === "kv") card.append(el("dl", { className: "facts" }, ...c.rows.flatMap(([k, v]) => [el("dt", {}, k), el("dd", {}, v)])));
            if (c.kind === "lines") card.append(el("pre", {}, c.lines.join("\n") || "nothing"));
            if (c.kind === "progress") {
              const bar = el("div", { className: "progress", role: "progressbar" });
              bar.setAttribute("aria-valuemin", "0");
              bar.setAttribute("aria-valuemax", String(c.total));
              bar.setAttribute("aria-valuenow", String(c.done));
              const fill = el("span");
              fill.style.width = `${((100 * c.done) / Math.max(c.total, 1)).toFixed(1)}%`;
              bar.append(fill);
              card.append(bar, el("p", { className: "hint" }, c.label));
            }
            return card;
          })
        : [el("p", { className: "hint" }, "This profile has nothing to show beyond telemetry. Open a shell to look around.")]),
    );
  } catch (e) {
    if (id === selected) box.replaceChildren(el("p", { className: "status-line bad" }, `profile probe: ${(e as Error).message}`));
  }
}

// ---- actions ----
let dock: Dock;

function term(kind: string, extra: Record<string, string> = {}) {
  const i = current();
  if (!i) return Promise.resolve(null);
  const name = i.repo?.split("/").pop() ?? i.id;
  const titles: Record<string, string> = { attach: "attach", logs: "logs", shell: "shell", components: extra.mode === "check" ? "update check" : "update" };
  return dock.open(`${titles[kind] ?? kind} ${name}`, "/ws/term", { kind, id: i.id, ...extra });
}

async function act(what: string) {
  const i = current();
  if (!i) return;
  switch (what) {
    case "attach":
    case "logs":
    case "shell":
      void term(what);
      return;
    case "check":
      void term("components", { mode: "check" });
      return;
    case "update":
      if (!confirm(`Update gauntlet and microagent on ${i.id}? A running gauntlet loop reloads the new binary at its next review boundary.`)) return;
      void term("components", { mode: "update" }).then(() => refreshFleet());
      return;
    case "pull":
      setStatus("action-status", "pulling the machine's commits into your checkout");
      try {
        const r = await api<{ refs: { ref: string; subject: string }[] }>(`sessions/${i.id}/pull`, { method: "POST" });
        setStatus("action-status", `Pulled ${r.refs.length} refs: ${r.refs.map((x) => x.ref).join(", ") || "none"}`, "good");
      } catch (e) {
        setStatus("action-status", `Pull failed: ${(e as Error).message}`, "bad");
      }
      return;
    case "release": {
      if (!confirm(`Release ${i.id}? This stops the run, releases the machine and deletes its deploy key. Pull first if you want its work.`)) return;
      setStatus("action-status", "releasing");
      try {
        await api(`sessions/${i.id}/release`, { method: "POST", body: "{}" });
      } catch (e) {
        const msg = (e as Error).message;
        if (!confirm(`Release failed: ${msg}\n\nForce it? sortie then forgets the session even if the machine could not confirm.`)) {
          setStatus("action-status", `Release failed: ${msg}`, "bad");
          return;
        }
        try {
          await api(`sessions/${i.id}/release`, { method: "POST", body: JSON.stringify({ force: true }) });
        } catch (e2) {
          setStatus("action-status", `Forced release failed: ${(e2 as Error).message}`, "bad");
          return;
        }
      }
      statsWS?.close();
      selected = null;
      $("machine-title").textContent = "No machine selected";
      $("machine-hint").hidden = false;
      $("machine-body").hidden = true;
      setStatus("action-status", "");
      void refreshFleet();
    }
  }
}

// ---- launch ----
let customs: Custom[] = [];

function fillSelect(sel: HTMLSelectElement, values: [string, string][], chosen?: string) {
  sel.replaceChildren(...values.map(([v, label]) => el("option", { value: v, selected: v === chosen }, label)));
}

function launchProfiles(): [string, string][] {
  return [...meta.profiles.map((p) => [p, p] as [string, string]), ...customs.map((c) => [`custom:${c.name}`, `${c.name} (yours)`] as [string, string])];
}

// sortie rejects --env-file/--image for gauntlet and shell (internal/cli/cli.go), and --message
// for the ssh and provider backends, so the dialog shows each only where it applies.
function scriptProfile(profile: string): boolean {
  return profile !== "gauntlet" && profile !== "shell";
}
function cloudBackend(backend: string): boolean {
  return backend !== "ssh" && backend !== "provider";
}

function syncLaunchFields() {
  const backend = $<HTMLSelectElement>("launch-backend").value;
  const profile = $<HTMLSelectElement>("launch-profile").value;
  for (const l of document.querySelectorAll<HTMLElement>("[data-for-backend]")) l.hidden = l.dataset.forBackend !== backend;
  for (const l of document.querySelectorAll<HTMLElement>("[data-script-only]")) l.hidden = !scriptProfile(profile);
  for (const l of document.querySelectorAll<HTMLElement>("[data-cloud-only]")) l.hidden = !cloudBackend(backend);
}

async function openLaunch() {
  customs = (await api<{ custom: Custom[] }>("profiles").catch(() => ({ custom: [] }))).custom;
  fillSelect($("launch-backend"), meta.backends.map((b) => [b, b]), "grok");
  fillSelect($("launch-profile"), launchProfiles(), "gauntlet");
  syncLaunchFields();
  setStatus("launch-status", "");
  $<HTMLDialogElement>("launch").showModal();
}

function launchSpec(f: HTMLFormElement): Record<string, unknown> {
  const d = new FormData(f);
  const s = (k: string) => String(d.get(k) ?? "").trim();
  const backend = s("backend");
  const profile = s("profile");
  const custom = profile.startsWith("custom:") ? customs.find((c) => `custom:${c.name}` === profile) : undefined;
  return {
    dir: s("dir"),
    backend,
    host: backend === "ssh" ? s("host") : "",
    provider: backend === "provider" ? s("provider") : "",
    profile: custom ? "" : profile,
    profileFile: custom?.path ?? "",
    envFile: scriptProfile(profile) ? s("envFile") : "",
    image: scriptProfile(profile) ? s("image") : "",
    message: cloudBackend(backend) ? s("message") : "",
    keep: d.get("keep") === "on",
    args: s("args") ? s("args").split("\n").map((x) => x.trim()).filter(Boolean) : [],
  };
}

async function launch(f: HTMLFormElement) {
  const spec = launchSpec(f);
  const attach = new FormData(f).get("attach") === "on";
  const before = new Set(items.map((i) => i.id));
  const code = await dock.open(`launch ${String(spec.dir).split("/").pop()}`, "/ws/launch", { spec: JSON.stringify(spec) });
  await refreshFleet();
  if (code !== 0) return;
  const fresh = items.find((i) => !before.has(i.id));
  if (fresh) {
    select(fresh.id);
    if (attach) void term("attach");
  }
}

// ---- profiles editor ----
async function openProfiles() {
  const r = await api<{ builtin: string[]; custom: Custom[] }>("profiles");
  customs = r.custom;
  $("builtin-profiles").textContent = r.builtin.join(", ");
  const form = $<HTMLFormElement>("profiles-form");
  $("custom-profiles").replaceChildren(
    ...(customs.length
      ? customs.map((c) => {
          const b = el("button", { type: "button" }, c.name);
          b.addEventListener("click", () => {
            (form.elements.namedItem("name") as HTMLInputElement).value = c.name;
            (form.elements.namedItem("script") as HTMLTextAreaElement).value = c.script;
            setStatus("profile-status", c.path);
          });
          return el("li", {}, b);
        })
      : [el("li", { className: "hint" }, "No scripts yet.")]),
  );
  $<HTMLDialogElement>("profiles").showModal();
}

async function saveProfile(remove: boolean) {
  const form = $<HTMLFormElement>("profiles-form");
  const name = (form.elements.namedItem("name") as HTMLInputElement).value.trim();
  const script = (form.elements.namedItem("script") as HTMLTextAreaElement).value;
  try {
    if (remove) {
      if (!confirm(`Delete the profile ${name}?`)) return;
      await api(`profiles/${encodeURIComponent(name)}`, { method: "DELETE" });
      setStatus("profile-status", `Deleted ${name}`, "good");
    } else {
      const p = await api<Custom>(`profiles/${encodeURIComponent(name)}`, { method: "PUT", body: JSON.stringify({ script }) });
      setStatus("profile-status", `Saved ${p.path}`, "good");
    }
    $<HTMLDialogElement>("profiles").close();
    await openProfiles();
  } catch (e) {
    setStatus("profile-status", (e as Error).message, "bad");
  }
}

// ---- preflight ----
async function runDoctor() {
  const q = new URLSearchParams({
    backend: $<HTMLSelectElement>("doctor-backend").value,
    profile: $<HTMLSelectElement>("doctor-profile").value,
    dir: $<HTMLInputElement>("doctor-dir").value.trim(),
  });
  const list = $("doctor-checks");
  list.replaceChildren(el("li", { className: "hint" }, "checking"));
  try {
    const r = await api<{ ok: boolean; checks: { name: string; status: string; message: string | null }[] }>(`doctor?${q}`);
    list.replaceChildren(
      ...r.checks.map((c) =>
        el(
          "li",
          {},
          el("span", { className: `lamp ${c.status === "ok" ? "running" : c.status === "fail" ? "failed" : "caution"}`, title: c.status }),
          el("span", {}, c.name),
          ...(c.message ? [el("span", { className: "message" }, c.message)] : []),
        ),
      ),
    );
  } catch (e) {
    list.replaceChildren(el("li", { className: "status-line bad" }, (e as Error).message));
  }
}

// ---- boot ----
async function boot() {
  dock = new Dock(document.querySelector(".dock")!, $("tabs"), $("panes"), gpuAllowed);
  try {
    meta = await api<Meta>("meta");
  } catch (e) {
    $("fleet-count").textContent = (e as Error).message;
    return;
  }
  syncModeRadios();
  for (const r of document.querySelectorAll<HTMLInputElement>('input[name="render"]')) {
    r.addEventListener("change", () => {
      localStorage.setItem(MODE_KEY, r.value);
      void mountGraphics();
    });
  }
  await mountGraphics();
  for (const b of document.querySelectorAll<HTMLButtonElement>("[data-act]")) b.addEventListener("click", () => void act(b.dataset.act ?? ""));
  $<HTMLInputElement>("fleet-filter").addEventListener("input", (e) => {
    fleetQuery = (e.target as HTMLInputElement).value;
    renderFleet();
  });
  $("open-launch").addEventListener("click", () => void openLaunch());
  $("launch-backend").addEventListener("change", syncLaunchFields);
  $("launch-profile").addEventListener("change", syncLaunchFields);
  $<HTMLFormElement>("launch-form").addEventListener("submit", (e) => {
    const f = e.target as HTMLFormElement;
    if ((e.submitter as HTMLButtonElement | null)?.value === "launch") void launch(f);
  });
  $("open-profiles").addEventListener("click", () => void openProfiles());
  $("profile-save").addEventListener("click", () => void saveProfile(false));
  $("profile-delete").addEventListener("click", () => void saveProfile(true));
  $("open-doctor").addEventListener("click", () => {
    fillSelect($("doctor-backend"), meta.backends.map((b) => [b, b]), "grok");
    fillSelect($("doctor-profile"), meta.profiles.map((p) => [p, p]), "gauntlet");
    $<HTMLDialogElement>("doctor").showModal();
  });
  $("doctor-run").addEventListener("click", () => void runDoctor());
  $("prune").addEventListener("click", async () => {
    if (!confirm("Forget archived or cancelled Grok sessions and delete their deploy keys?")) return;
    try {
      const r = await api<{ removed: string[] }>("prune", { method: "POST" });
      $("fleet-count").textContent = `Pruned ${r.removed.length} sessions`;
    } catch (e) {
      $("fleet-count").textContent = `Prune failed: ${(e as Error).message}`;
    }
    void refreshFleet();
  });
  await refreshFleet();
  setInterval(() => void refreshFleet(), FLEET_POLL_MS);
  void refreshGauntlet();
  setInterval(() => void refreshGauntlet(), GAUNTLET_POLL_MS);
}

void boot();
