import { defined } from "../defined.ts";
import { codepoint } from "../codepoint.ts";
import { isUp } from "../machinestate.ts";
import type { Card, Item, Run } from "./types.ts";
import { runBulk } from "./bulk.ts";
import { nameAndId, shortName } from "./dashboard.ts";
import { disclosure as dashCard } from "./disclosure.ts";
import { el, meter, share, svg } from "./dom.ts";
import { figure, spanOf } from "./instrument.ts";
import { formatRate, sampleMachine, type Snapshot } from "./resources.ts";
import { lampOf } from "./viz/model.ts";
import { meanStep } from "./mean.ts";
import { pctOf } from "../pct.ts";
import { dateOf } from "./time.ts";
import { REAL_BROWSER_TIMERS, withDeadline, type BrowserTimers } from "./timers.ts";
const REAL_FALLBACK_TIMERS: BrowserTimers = REAL_BROWSER_TIMERS;

const metrics = {
  cpu: "CPU", memory: "RAM", gpu: "GPU", vram: "VRAM", temperature: "GPU temp",
  disk: "Root disk", read: "Read", write: "Write", receive: "Net in", send: "Net out",
};
type Metric = keyof Snapshot;
type Focus = { title: string; field: string; metrics: Metric[]; probe?: boolean };
const profiles: Record<string, Focus> = {
  blender: { title: "Render farm", field: "Frame progress", metrics: ["gpu", "vram", "cpu", "write"], probe: true },
  gauntlet: { title: "Review queue", field: "Review outcomes", metrics: [] },
  k0s: { title: "Kubernetes workers", field: "Kubelet and peer paths", metrics: ["cpu", "memory", "receive", "send"], probe: true },
  nomad: { title: "Nomad clients", field: "Placement and allocations", metrics: ["cpu", "memory", "disk"], probe: true },
  paseo: { title: "Agent hosts", field: "Agents and daemon", metrics: ["cpu", "memory", "receive"], probe: true },
  bench: { title: "Benchmark results", field: "Reported measurements", metrics: ["cpu", "memory", "write"], probe: true },
  geekbench: { title: "Geekbench results", field: "Report", metrics: ["cpu", "memory"], probe: true },
  ghrunner: { title: "GitHub Actions runners", field: "Expected runner", metrics: ["cpu", "memory", "disk", "write"], probe: true },
  shell: { title: "Interactive workspaces", field: "Checkout", metrics: ["cpu", "memory", "receive", "send"] },
  devcontainer: { title: "Dev containers", field: "Checkout", metrics: ["cpu", "memory", "disk"] },
  "code-server": { title: "Editor workspaces", field: "Checkout", metrics: ["memory", "cpu", "send"] },
  jupyter: { title: "Notebook compute", field: "Checkout", metrics: ["memory", "gpu", "vram", "cpu"] },
  docker: { title: "Container hosts", field: "Host", metrics: ["disk", "write", "cpu", "memory"] },
  buildkit: { title: "Build workers", field: "Build and exit", metrics: ["cpu", "write", "disk"], probe: true },
  playwright: { title: "Browser workers", field: "Host", metrics: ["memory", "cpu", "receive", "send"] },
  postgres: { title: "Database I/O", field: "Host", metrics: ["read", "write", "disk", "memory"] },
  redis: { title: "Cache pressure", field: "Host", metrics: ["memory", "receive", "send", "write"] },
  ollama: { title: "Ollama compute", field: "Host", metrics: ["gpu", "vram", "temperature", "memory"] },
  vllm: { title: "Inference capacity", field: "Host", metrics: ["gpu", "vram", "temperature", "send"] },
  ray: { title: "Ray jobs", field: "Job and exit", metrics: ["cpu", "gpu", "memory", "write"], probe: true },
};
const REVIEWS = ["In flight", "Completed", "Passed", "Failed", "Timed out", "Skipped"] as const;
const script: Focus = { title: "Script runs", field: "Script and exit", metrics: ["cpu", "memory", "write"], probe: true };

export function profileFocus(name: string): Focus {
  return Object.hasOwn(profiles, name) ? defined(profiles[name]) : script;
}

/** The lab's plan. Each route carries the number of peer paths seen on it once the workers answered. */
function network(): { card: HTMLElement; observe: (seen: ReadonlyMap<string, number>) => void } {
  const card = dashCard("k0s · Grok lab reference architecture");
  card.classList.add("wide");
  const diagram = svg("svg", { viewBox: "-20 0 780 156", width: "100%", role: "img",
    "aria-label": "Controller and Tailscale gateway connect directly to workers over UDP. Encrypted worker traffic uses the EC2 peer relay in us-east-1 on UDP 40000, with public DERP fallback." });
  diagram.style.minWidth = "37rem";
  diagram.style.maxHeight = "13rem";
  // Diagram faces quote the cockpit scale in viewBox px (780 wide): name at --step--1 (13px),
  // detail/edge captions at --step--2 (11px); CSS var() sizes resolve against the rendered
  // width, not the viewBox, so they would not hold the plate proportions.
  function label(x: number, y: number, text: string, color: string, size = 11) {
    const node = svg("text", { x, y, fill: color, "text-anchor": "middle", "font-size": size });
    node.textContent = text;
    diagram.append(node);
    return node;
  }
  function node(x: number, y: number, name: string, detail: string, color = "var(--text)", width = 170) {
    diagram.append(svg("rect", { x: x - width / 2, y: y - 23, width, height: 46, fill: "var(--panel-raised)", stroke: "var(--hair)" }));
    label(x, y - 3, name, color, 13);
    label(x, y + 13, detail, "var(--dim)");
  }
  // Routes bend at the sweep of the mark, 14 up for 11 across.
  for (const [d, stroke, dash] of [
    ["M177 78 H195 L232.7 30 H280 M195 78 L232.7 126 H280", "var(--cyan)", "none"],
    ["M450 30 H500 L537.7 78 M450 126 H500 L537.7 78 H575", "var(--route)", "none"],
    ["M365 53 V103", "var(--dim)", "4 4"],
  ] as const) diagram.append(svg("path", { d, stroke, "stroke-width": 2, "stroke-dasharray": dash, fill: "none" }));
  node(82, 78, "Controller + gateway", "API 26443 · Konnectivity 28132", undefined, 190);
  node(365, 30, "Worker A", "Pod bridge");
  node(365, 126, "Worker B", "Pod bridge");
  node(660, 78, "EC2 peer relay", "us-east-1 · UDP 40000");
  // The fallback route runs behind its caption: a plate keeps the words readable.
  diagram.append(svg("rect", { x: 275, y: 70, width: 180, height: 17, fill: "var(--panel)" }));
  const routes: [string, string, SVGElement][] = [
    ["Direct", "Direct UDP", label(170, 40, "Direct UDP", "var(--dim)")],
    ["DERP", "Public DERP fallback", label(365, 82, "Public DERP fallback", "var(--dim)")],
    ["Peer relay", "Encrypted worker traffic", label(642, 40, "Encrypted worker traffic", "var(--dim)")],
  ];
  const scroll = el("div", { tabIndex: 0, role: "region", "aria-label": "k0s network diagram" }, diagram);
  scroll.dataset.focusKey = "k0s-diagram";
  scroll.style.overflowX = "auto";
  card.append(scroll);
  return { card, observe(seen) {
    for (const [tag, name, text] of routes) {
      const count = seen.get(tag) ?? 0;
      text.textContent = count ? `${name} · ${count} ${count === 1 ? "path" : "paths"}` : name;
      text.setAttribute("fill", count ? "var(--text)" : "var(--dim)");
    }
  } };
}

export type Sampling = {
  api: <T>(path: string, init?: RequestInit) => Promise<T>;
  interval: number;
  /** Epoch-ms source for the panel's "Checked" stamp: the server-anchored clock (`ServerClock` in app.ts). The browser wall clock would stamp the scan by its skew (see web/time.ts). Called at report time, never a paint-time snapshot. (`nowMs`, not `now`: insights' Context carries a paint-time `now` number and extends this type.) */
  nowMs: () => number;
  /** Monotonic-ms source for the scan throttle (`performance.now()` in production via app.ts); a seeded harness passes its simulated monotonic clock so one seed replays the throttle. */
  monoMs: () => number;
  /** Timer queue for the probe deadline, the scan throttle and the stats-sample window; production real timers via app.ts, a seeded harness its simulated queue (`web/timers.ts`). Optional so a `Sampling` built before the seam still compiles: a missing queue reads as real timers only at the deadline sites below. */
  timers?: BrowserTimers;
};

type Render = Extract<Card, { kind: "progress" }>;
type Daemon = { version: string | null; localPort: number | null; agents: { running: number; total: number } | null };
type Reading = { cards?: Card[]; daemon?: Daemon; failed?: boolean };

export function renderTotals(frames: Render[]): { started: number; total: number } | null {
  if (!frames.length) return null;
  let started = 0, total = 0;
  for (const frame of frames) {
    if (frame.done < 0 || frame.total < 1 || frame.done > frame.total) return null;
    started += frame.done;
    total += frame.total;
    if (!Number.isSafeInteger(started) || !Number.isSafeInteger(total)) return null;
  }
  return { started, total };
}

/** A share of a whole: the figure, then its bar. */
function gauge(label: string, bar: HTMLElement): HTMLElement {
  return el("div", { className: "gauge" }, bar, el("span", {}, label));
}

const RATES: ReadonlySet<Metric> = new Set(["read", "write", "receive", "send"]);
/** Full disks and full memory end a machine's work; a busy processor is the point of it. */
const FILLS: ReadonlySet<Metric> = new Set(["memory", "vram", "disk"]);

function spell(key: Metric, value: number | null | undefined): string {
  // An overflowing fleet average (sums near 1e308) is missing, never "Infinity%".
  if (value === null || value === undefined || !Number.isFinite(value)) return "n/a";
  if (key === "temperature") return `${value.toFixed(1)} °C`;
  return RATES.has(key) ? formatRate(value) : `${value.toFixed(0)}%`;
}

function metric(key: Metric, value: number | null | undefined): HTMLElement | string {
  const text = spell(key, value);
  if (text === "n/a" || value === null || value === undefined || RATES.has(key) || key === "temperature") return text;
  return gauge(text, FILLS.has(key) ? meter(value / 100) : share(value / 100));
}

/** Whether every line of a table cell only says its reading is absent. */
export function noReading(lines: readonly (string | null)[]): boolean {
  return lines.length > 0 && lines.every((t) => /^(?:(?:Review data |Frame range )?n\/a|Probe unavailable)$/.test(t ?? ""));
}

/** One channel of the board: the fleet's average as its figure, the scans before it as a trace, and every machine's own reading on one scale under it. */
function summaryCell(name: string, value: string, sub: readonly string[], trace?: SVGElement, scale?: HTMLElement): HTMLElement {
  return el("div", { className: "kpi" }, el("div", { className: "kpi-name" }, name),
    el("div", { className: "kpi-line" }, el("div", { className: value === "n/a" ? "kpi-value missing" : "kpi-value" }, ...figure(value)), ...(trace ? [trace] : [])),
    ...(scale ? [scale] : []), ...sub.filter(Boolean).map((line) => el("div", { className: "kpi-sub" }, line)));
}

/** Where each machine stands on one scale, 0 to `max`, and the average as the bright edge. */
function scaleOf(average: number, values: readonly number[], max: number): HTMLElement {
  const at = (v: number) => `${pctOf(v, max) ?? 0}%`;
  const body = el("span");
  body.style.width = at(average);
  const marks = values.length > 1 ? values.map((v) => {
    const mark = el("i");
    mark.style.left = at(v);
    return mark;
  }) : [];
  return el("div", { className: "scale", "aria-hidden": "true" }, body, ...marks);
}

export function compareReading(a: number | null | undefined, b: number | null | undefined, ascending: boolean): number {
  // A non-finite reading is a missing reading (`metric` renders it "n/a"): last in
  // both directions, like null. `a - b` on NaN would poison the comparator.
  const am = a === null || a === undefined || !Number.isFinite(a);
  const bm = b === null || b === undefined || !Number.isFinite(b);
  if (am || bm) return Number(am) - Number(bm);
  return ascending ? a - b : b - a;
}

function trend(key: Metric, values: (number | null)[]): SVGElement {
  const rates = RATES.has(key);
  // A non-finite scan average names no peak (it would make every height NaN);
  // it labels n/a below like a missing scan.
  const finite = values.map(v => v !== null && Number.isFinite(v) ? v : null);
  const peak = Math.max(rates || key === "temperature" ? 1 : 100, ...finite.map(v => v ?? 0));
  const labels = finite.map(v => v === null ? "n/a" : rates ? formatRate(v) : v.toFixed(1) + (key === "temperature" ? " °C" : "%"));
  const description = `${metrics[key]} averages by scan, oldest first: ${labels.join(", ")}`;
  const chart = svg("svg", { viewBox: "0 0 120 28", preserveAspectRatio: "xMaxYMax slice", role: "img", "aria-label": description });
  const title = svg("title", {});
  title.textContent = description;
  chart.append(title);
  if (values.length < 6) {
    // --step--2 (0.6875rem=11px) in the 120-unit trend plate.
    const count = svg("text", { x: 114 - 12 * values.length, y: 19, "text-anchor": "end", fill: "var(--dim)", "font-size": 11 });
    count.textContent = `${values.length} scans`;
    chart.append(count);
  }
  const step = Math.min(12, 120 / values.length);
  finite.forEach((value, index) => {
    if (value === null) return;
    // Ratio first: `26 * value` overflows to Infinity for a finite rate past ~7e306 (the peak
    // itself), which drew an infinite rect instead of a full-height one.
    const height = Math.max(1, 26 * (value / peak));
    chart.append(svg("rect", { x: 120 - (values.length - index) * step, y: 27 - height, width: step - 2, height,
      fill: index === values.length - 1 ? "var(--cyan)" : "var(--wash)" }));
  });
  return chart;
}

function frameOf(reading: Reading): Render | undefined {
  return reading.cards?.find((c) => c.kind === "progress");
}

const liveRate = (run: Run | { error: string } | undefined): boolean => run !== undefined && !("error" in run) && run.live !== null && run.live !== undefined;

/** One number for each review reading, in the order of `REVIEWS`. `mixed` marks the averages among live rates; without one the heading says it for all. */
function reviewCells(run: Run, mixed: boolean): HTMLElement[] {
  const cells = [run.inFlight, run.reviews, run.ok, run.failed, run.timeouts, run.skipped].map((n, at) =>
    el("td", { className: `num${n ? at === 3 ? " failed" : "" : " zero"}` }, String(n)));
  if (run.other) cells[1]?.append(el("div", { className: "hint" }, `${run.other} with another outcome`));
  const rate = el("td", { className: "num" }, (run.live ?? run.tokPerS).toFixed(1));
  if (mixed && !liveRate(run)) rate.append(el("div", { className: "hint" }, "10 min average"));
  return [...cells, rate];
}

function details(i: Item, reading: Reading, path = ""): HTMLElement {
  const box = el("div", { className: "notes" });
  const line = (text: string) => box.append(el("div", {}, text));
  const { cards, daemon } = reading;
  if (i.profile === "gauntlet") {
    line("Review data n/a");
  } else if (daemon) {
    line(daemon.agents ? `${daemon.agents.running} running / ${daemon.agents.total} agents` : "Agents n/a");
    line(`${daemon.version ?? "n/a"} · ${daemon.localPort ? `localhost:${daemon.localPort}` : "No tunnel"}`);
  } else if (i.profile === "blender") {
    const frame = frameOf(reading);
    if (frame) box.append(gauge(frame.label, share(frame.done / frame.total)));
    else line("Frame range n/a");
  } else if (i.profile === "ghrunner") {
    line(`sortie-${i.id}`);
  } else if (!profileFocus(i.profile).probe) {
    line(profileFocus(i.profile).field === "Checkout" ? [i.repo, i.branch].filter(Boolean).join(" · ") || "n/a" : i.host || i.backend);
  } else if (!["k0s", "nomad", "bench", "geekbench", "paseo"].includes(i.profile)) {
    line(i.name || i.repo || i.profile);
  }
  // Card titles identify server-defined sections. Remote labels and values are display-only.
  for (const card of cards ?? []) {
    if (card.kind !== "kv") continue;
    if (card.title === "Profile") {
      const status = card.rows[0]?.[1];
      if (status) line(`Run · ${/^\d+$/.test(status) ? `exited ${status}` : status}`);
      continue;
    }
    if (card.title === "Nomad client") {
      box.prepend(el("dl", {}, ...card.rows.map(([name, value]) => el("div", {}, el("dt", { className: "hint" }, name), el("dd", {}, value)))));
      continue;
    }
    const limit = 4;
    const rows = path && card.paths ? card.rows.filter((_, n) => card.paths?.[n] === path) : card.rows;
    for (const [key, value] of rows.slice(0, limit)) line(`${key} · ${value}`);
    if (rows.length > limit) line(`+${rows.length - limit} more. Open this machine for the rest.`);
  }
  if (reading.failed) line("Probe unavailable");
  if (!box.childNodes.length) line("n/a");
  return box;
}

/** What the reader set on a board. A changed fleet rebuilds the board, which takes it over. */
type Choice = { sort: Metric | "progress" | undefined; ascending: boolean; filter: string };
let active: { profile: string; choice: () => Choice | undefined; seen: Item[]; reorder: (items: Item[]) => void; panel: HTMLElement; plan?: HTMLElement; controller: AbortController; update: () => void } | undefined;

/** The fields the board rebuild keys on, in one tuple per item. `name`/`host` are optional
 *  on the wire type, so absent reads exactly like the JSON this replaced spelled it (`null`). */
const boardKey = (i: Item): readonly unknown[] => [i.id, i.created, i.profile, i.machine, i.name ?? null, i.host ?? null, i.backend, i.repo, i.branch, i.labels?.join("\0") ?? ""];

/** Order-insensitive equality of two boards' key fields: same length, and every position
 *  equal in place, or the same tuples sorted. The in-place pass is the common poll shape
 *  (visibleItems() re-sorts deterministically); the sorted pass keeps a reorder a reuse,
 *  exactly as the old sorted-string key did. Tuples compare element-wise, never joined:
 *  a separator join could collide across field boundaries. */
function sameBoard(prev: readonly Item[], items: readonly Item[]): boolean {
  if (prev.length !== items.length) return false;
  let inPlace = true;
  for (let n = 0; n < prev.length; n++) {
    const a = boardKey(defined(prev[n]));
    const b = boardKey(defined(items[n]));
    for (let k = 0; k < a.length; k++) if (a[k] !== b[k]) { inPlace = false; break; }
    if (!inPlace) break;
  }
  if (inPlace) return true;
  const texts = (rows: readonly Item[]) => rows.map((i) => JSON.stringify(boardKey(i))).sort(codepoint);
  const a = texts(prev);
  const b = texts(items);
  return a.every((t, n) => t === b[n]);
}

export function stopSampling(): void {
  active?.controller.abort();
  active = undefined;
}

export function profilePanel(profile: string, items: Item[], runs: Record<string, Run | { error: string }>, select: (id: string, focus: boolean) => void, context: Sampling): HTMLElement[] {
  // Snapshot copies, not the caller's array: items are replaced wholesale per poll, but a
  // caller-owned array/row could be mutated in place between draws, and a snapshot keeps
  // the comparison honest where the old serialised string always re-read current values.
  // The stringify-per-item + sort over the fleet is paid only on a reorder now (sameBoard);
  // the common same-order poll compares fields in place with no allocation.
  const seen = items.map((i) => ({ ...i }));
  if (!active || !sameBoard(active.seen, seen) || profile === "gauntlet") {
    const kept = active?.profile === profile ? active.choice() : undefined;
    stopSampling();
    const controller = new AbortController();
    active = { profile, seen, controller, ...board(profile, items, runs, select, context, controller.signal, kept) };
  } else active.reorder(items);
  active.update();
  return active.plan ? [active.panel, active.plan] : [active.panel];
}

function board(profile: string, items: Item[], runs: Record<string, Run | { error: string }>, select: (id: string, focus: boolean) => void, context: Sampling, lifetime: AbortSignal, kept?: Choice) {
  const focus = profileFocus(profile);
  const summary = el("div", { className: "run-card" });
  const status = el("span", { className: "hint", role: "status" });
  const refresh = el("button", { type: "button", className: "mini" }, "Refresh readings");
  refresh.dataset.focusKey = "readings-refresh";
  const body = el("tbody");
  const reviews = profile === "gauntlet";
  const mixed = reviews && items.some((i) => liveRate(runs[i.id]));
  const columns = ["Machine", ...(reviews ? [...REVIEWS, mixed ? "tok/s" : "tok/s, 10 min average"] : [focus.field]), ...focus.metrics.map(k => metrics[k])];
  const heading = el("tr", {}, ...columns.map((name, n) => el("th", { scope: "col", className: reviews && n ? "num" : "" }, name)));
  const header = el("thead", {}, heading);
  const table = el("table", { className: "grid", "aria-label": focus.title }, header, body);
  const scroll = el("div", { className: "board", tabIndex: 0, role: "region", "aria-label": `${focus.title} readings` }, table);
  scroll.dataset.focusKey = "readings";
  const panel = dashCard(focus.title, summary, scroll);
  panel.classList.add("wide");
  const rows = new Map<string, HTMLTableRowElement>();
  const readings = new Map<string, Partial<Snapshot> & { progress: number | null }>();
  const cluster = profile === "k0s";
  const plan = cluster ? network() : undefined;
  const states = new Map<string, string[]>();
  const peerRows = new Map<string, () => void>();
  const paths = el("div", { className: "hint" });
  const filters = el("select", { "aria-label": cluster ? "Workers by peer path" : "Render workers" });
  filters.dataset.focusKey = "worker-filter";
  const none = el("p", { className: "hint", hidden: true }, "No matching workers. Choose All workers to see the full table.");
  function filterWorkers() {
    let visible = 0;
    for (const [id, row] of rows) {
      row.hidden = !!filters.value && !states.get(id)?.includes(filters.value);
      if (!row.hidden) visible++;
    }
    none.hidden = visible !== 0;
  }
  function updateFilters() {
    const names = cluster ? ["", "Peer relay", "Direct", "DERP", "Offline", "Idle", "Unknown", "No path data", "Probe unavailable", "Not running"]
      : ["", "Frames started", "Waiting for first frame", "No frame range", "Probe unavailable", "Not running"];
    const counts = new Map<string, number>();
    const observations = new Map<string, number>();
    for (const tags of states.values()) {
      for (const tag of new Set(tags)) counts.set(tag, (counts.get(tag) ?? 0) + 1);
      if (cluster) for (const tag of tags) observations.set(tag, (observations.get(tag) ?? 0) + 1);
    }
    if (cluster) {
      const totals = names.slice(1, 7).filter(name => observations.has(name)).map(name => `${name} ${observations.get(name)}`);
      paths.textContent = totals.length ? `Peer observations · ${totals.join(" · ")}` : "Peer paths n/a";
      plan?.observe(observations);
    }
    const selected = filters.value;
    filters.replaceChildren(...names.map(name => {
      const count = name ? counts.get(name) ?? 0 : rows.size;
      return new Option(`${name || "All workers"} · ${count}`, name, false, selected === name);
    }));
    filterWorkers();
    filters.disabled = false;
    filters.removeAttribute("aria-describedby");
    const checkingNote = panel.querySelector<HTMLElement>("#worker-paths-checking");
    if (checkingNote) checkingNote.hidden = true;
  }
  let fleetOrder = items;
  let sort: Metric | "progress" | undefined;
  let ascending = false;
  function reorder(order: Item[]) {
    fleetOrder = order;
    const key = sort;
    const sorted = key ? order.toSorted((a, b) => compareReading(readings.get(a.id)?.[key], readings.get(b.id)?.[key], ascending) || codepoint(a.id, b.id)) : order;
    // Moving a pressed button loses its click; the next scan sorts again.
    if (sorted.some((i, n) => rows.get(i.id) !== body.rows[n]) && !body.querySelector(":active")) {
      const active = document.activeElement;
      body.replaceChildren(...sorted.map(i => defined(rows.get(i.id))));
      if (active instanceof HTMLElement && body.contains(active)) active.focus({ preventScroll: true });
    }
  }
  const workers = items.map(i => {
    const name = shortName(i);
    const button = el("button", { type: "button", className: "link", "aria-label": `Open machine ${nameAndId(i)}` }, name);
    button.dataset.focusKey = `session:${i.id}`;
    button.onclick = () => select(i.id, true);
    const run = runs[i.id];
    const counted = reviews && run && !("error" in run) ? run : undefined;
    const lamp = lampOf(i.machine);
    const identity = el("td", { className: "who" }, el("span", { className: `lamp ${lamp}`, "aria-hidden": "true" }), button,
      el("div", { className: "hint" }, el("span", { className: `state ${lamp}` }, i.machine), ` · ${[i.backend, ...(name === i.id ? [] : [i.id]), ...(counted?.truncated ? ["recent reviews only"] : [])].join(" · ")}`));
    const info = el("td", { className: "info", colSpan: reviews ? REVIEWS.length + 1 : 1 });
    const cells = focus.metrics.map(() => el("td", { className: "num missing" }, "n/a"));
    const row = el("tr", {}, identity, ...(counted ? reviewCells(counted, mixed) : [info]), ...cells);
    rows.set(i.id, row);
    if ((cluster || profile === "blender") && !isUp(i.machine)) states.set(i.id, [i.machine === "unknown" ? "Did not answer" : "Not running"]);
    body.append(row);
    function paint(reading: Reading) {
      const show = () => {
        const box = details(i, reading, cluster ? filters.value : "");
        info.replaceChildren(box);
        info.classList.toggle("missing", noReading([...box.children].map((c) => c.textContent)));
      };
      if (cluster) peerRows.set(i.id, show);
      show();
    }
    paint({});
    return { i, paint, cells };
  }).filter(({ i }) => isUp(i.machine));
  if (!focus.metrics.length || !workers.length) {
    summary.remove();
    return { panel, ...(plan && { plan: plan.card }), reorder, update() {}, choice: () => kept };
  }
  const tools = el("div", { className: "row readings" }, status, refresh);
  const reporting = el("span", { className: "hint" });
  tools.prepend(reporting);
  summary.after(tools);
  if (cluster || profile === "blender") {
    if (cluster) tools.before(paths);
    filters.disabled = true;
    // The disabled reason is visible text, not title-only hover: a keyboard/SR user
    // landing on the disabled select hears why via this note, and sighted users see it
    // (WCAG 3.3.1/4.1.2). `status` already announces the scan; this names the filter.
    filters.setAttribute("aria-describedby", "worker-paths-checking");
    const checking = el("p", { className: "hint", id: "worker-paths-checking" }, "Checking workers. Paths appear here when the check finishes.");
    filters.append(new Option("Checking workers", kept?.filter ?? ""));
    filters.onchange = () => {
      filterWorkers();
      for (const show of peerRows.values()) show();
      scroll.scrollTop = 0;
    };
    tools.prepend(filters);
    tools.after(none);
    none.after(checking);
  }
  const sortable: (Metric | "progress")[] = [...focus.metrics];
  if (profile === "blender") sortable.unshift("progress");
  const headers = sortable.map((key, n) => {
    const cell = defined(heading.cells[columns.length - sortable.length + n]);
    const label = key === "progress" ? "Frame progress" : metrics[key];
    // Name from creation, not only after the first click: a screen reader listing the
    // sort controls before any click must hear each one's purpose (WCAG 4.1.2). The
    // style sheet draws the direction from `aria-sort`, so no glyph can join the name.
    const button = el("button", { type: "button", className: "mini", "aria-label": `Sort by ${label}` }, label);
    button.dataset.focusKey = `metric:${key}`;
    if (key !== "progress") cell.className = "num";
    cell.replaceChildren(button);
    button.onclick = () => {
      if (sort !== key) { sort = key; ascending = false; }
      else if (!ascending) ascending = true;
      else sort = undefined;
      markSort();
      reorder(fleetOrder);
      scroll.scrollTop = 0;
    };
    return { button, cell, key, label };
  });
  function markSort() {
    for (const h of headers) {
      const selected = sort === h.key;
      if (selected) h.cell.setAttribute("aria-sort", ascending ? "ascending" : "descending");
      else h.cell.removeAttribute("aria-sort");
      h.button.setAttribute("aria-label", `Sort by ${h.label}${selected ? ascending ? ", ascending" : ", descending" : ""}`);
    }
  }
  if (kept?.sort) {
    ({ sort, ascending } = kept);
    markSort();
  }
  const history = focus.metrics.map(() => [] as (number | null)[]);
  let next = 0;
  let pending: ReturnType<typeof setTimeout> | undefined;
  let current: AbortController | undefined;
  async function scan() {
    if (!panel.open || lifetime.aborted || refresh.disabled || document.hidden) return;
    current = new AbortController();
    const signal = AbortSignal.any([lifetime, current.signal]);
    refresh.disabled = true;
    // In-flight label like Resources/Doctor (see ux.test "resources refresh"): a disabled
    // "Refresh readings" alone read as silence for the whole multi-second scan.
    const refreshLabel = refresh.textContent;
    refresh.textContent = "Checking…";
    refresh.setAttribute("aria-busy", "true");
    // A failure above the per-worker catches (render, fleet read) must re-enable
    // Refresh and name itself in the status line: the bare `void scan()` callers
    // would otherwise strand a disabled "Checking…" button with no trace — the
    // same guard resources.ts scan() carries (`failScan`).
    const failScan = (e: unknown) => {
      refresh.disabled = false;
      refresh.removeAttribute("aria-busy");
      refresh.textContent = refreshLabel;
      if (!signal.aborted) {
        console.error("sortie-manager: workload scan failed", e);
        status.textContent = `Workload check failed: ${e instanceof Error ? e.message : String(e)}. Press Refresh readings to try again.`;
      }
    };
    try {
    const frames: Render[] = [];
    let count = 0;
    // Running mean, not a sum: two finite 1e308 readings sum to Infinity (reading n/a
    // though their mean is finite). Each step divides before subtracting, so no
    // intermediate overflows; a non-finite reading still folds to a non-finite mean.
    const sums = focus.metrics.map(() => ({ mean: 0, count: 0 }));
    function report() {
      const checked = count === workers.length ? dateOf(context.nowMs()) : null;
      status.textContent = count !== workers.length ? `Checking ${count} / ${workers.length}` : checked === null ? "Checked" : `Checked ${checked.toLocaleTimeString(undefined, { timeZoneName: "short" })}`;
      if (count !== workers.length && history[0]?.length) return;
      // The same number of machines behind every figure is said once.
      const together = sums.every((s) => s.count === sums[0]?.count);
      reporting.textContent = together ? `${sums[0]?.count ?? 0} / ${workers.length} reporting` : "";
      summary.replaceChildren();
      if (profile === "blender") {
        const totals = renderTotals(frames);
        summary.append(summaryCell("Frames started", totals ? `${totals.started} / ${totals.total}` : "n/a",
          ["Ranges summed", `${frames.length} / ${workers.length} reporting`], undefined, totals ? scaleOf(totals.started, [], totals.total) : undefined));
      }
      focus.metrics.forEach((k, n) => {
        const s = defined(sums[n]);
        const average = s.count && Number.isFinite(s.mean) ? s.mean : null;
        const series = defined(history[n]);
        if (count === workers.length) {
          series.push(average);
          if (series.length > 24) series.shift();
        }
        const values = [...readings.values()].flatMap((r) => { const v = r[k]; return v !== null && v !== undefined && Number.isFinite(v) ? [v] : []; });
        const [low, high] = [Math.min(...values), Math.max(...values)];
        const spread = values.length > 1 ? spanOf(spell(k, low), spell(k, high)) : "";
        summary.append(summaryCell(`Avg ${metrics[k]}`, spell(k, average), [spread, together ? "" : `${s.count} / ${workers.length} reporting`],
          series.length > 1 && series.some(v => v !== null) ? trend(k, series) : undefined,
          average !== null && (values.length > 1 || !RATES.has(k)) ? scaleOf(average, values, RATES.has(k) ? high : 100) : undefined));
      });
    }
    const partial = new Set<string>();
    function complete(id: string) {
      if (!focus.probe || partial.delete(id)) count++;
      else partial.add(id);
      report();
    }
    report();
    // Independent queues let a slow workload probe finish without delaying the next OS sample.
    const probes = focus.probe && runBulk(workers, 4, signal, async ({ i, paint }) => {
      const reading: Reading = {};
      let deadline: ReturnType<typeof withDeadline> | undefined;
      try {
        const path = `sessions/${encodeURIComponent(i.id)}`;
        // The 65 s probe deadline runs on the injected queue, not the real clock a
        // seeded replay cannot advance (same rule as `src/nomad.ts`); disarmed
        // when the probe settles so a completed read never aborts after the fact.
        deadline = withDeadline(context.timers ?? REAL_FALLBACK_TIMERS, 65000, signal);
        const init = { signal: deadline.signal };
        if (profile === "paseo") reading.daemon = await context.api<Daemon>(`${path}/paseo`, init);
        else {
          const data = await context.api<{ cards: Card[] }>(`${path}/probe?profile=${encodeURIComponent(profile)}`, init);
          reading.cards = data.cards.filter(c => c.kind === "kv" || c.kind === "progress");
        }
        deadline.disarm();
      } catch (e) {
        deadline?.disarm();
        reading.failed = true;
        if (!signal.aborted) console.warn(`sortie-manager: probe failed for ${i.id}`, e);
      }
      if (signal.aborted) return;
      paint(reading);
      const frame = frameOf(reading);
      if (profile === "blender") {
        states.set(i.id, [reading.failed ? "Probe unavailable" : !frame ? "No frame range"
          : frame.done === 0 ? "Waiting for first frame" : "Frames started"]);
      } else if (cluster) {
        const peers = reading.cards?.find(c => c.kind === "kv" && c.paths);
        states.set(i.id, peers?.kind === "kv" && peers.paths ? peers.paths : [reading.failed ? "Probe unavailable" : "No path data"]);
      }
      readings.set(i.id, { ...readings.get(i.id), progress: frame ? frame.done / frame.total : null });
      if (frame) frames.push(frame);
      complete(i.id);
    });
    // Failed samples name themselves in the status line, like the probe queue
    // above and resources.ts's scan: a console-only warning left the cells
    // reading n/a-indistinguishable from an idle machine, and the averages
    // below quietly excluded the dead machine as if it reported nothing.
    const failedSamples: string[] = [];
    const samples = runBulk(workers, focus.probe ? 4 : 8, signal, async ({ i, cells }) => {
      const sample = await sampleMachine(i.id, (context.interval * 2 + 10) * 1000, signal, true, context.timers).catch((e: unknown) => {
        if (!signal.aborted) {
          console.warn(`sortie-manager: resource sample failed for ${i.id}`, e);
          failedSamples.push(`${i.id} (${e instanceof Error ? e.message : String(e)})`);
        }
        return undefined;
      });
      if (signal.aborted) return;
      readings.set(i.id, { ...sample, progress: readings.get(i.id)?.progress ?? null });
      focus.metrics.forEach((k, n) => {
        const value = sample?.[k];
        const cell = defined(cells[n]);
        cell.replaceChildren(metric(k, value));
        cell.classList.toggle("missing", noReading([cell.textContent]));
        if (value !== null && value !== undefined) {
          const total = defined(sums[n]);
          total.count++;
          total.mean = meanStep(total.mean, total.count, value);
        }
      });
      complete(i.id);
    });
    await Promise.all([probes, samples]);
    // Name after the queues settle: report() above overwrites status on every
    // completion ("Checked …"), so a failure note written per-worker would be
    // clobbered by the last completion. The abort re-entry below reschedules
    // unsettled work only when not aborted; a settled failure stays named here.
    if (!signal.aborted && failedSamples.length) status.textContent = `Could not sample ${failedSamples.join(", ")}. Shown as n/a. Press Refresh readings to try again.`;
    if (!signal.aborted && (cluster || profile === "blender")) updateFilters();
    if (!signal.aborted && sort) reorder(fleetOrder);
    current = undefined;
    next = signal.aborted ? 0 : context.monoMs() + 30000;
    refresh.disabled = false;
    refresh.removeAttribute("aria-busy");
    refresh.textContent = refreshLabel;
    if (signal.aborted && !lifetime.aborted) update();
    } catch (e) { failScan(e); }
  }
  refresh.onclick = scan;
  panel.addEventListener("toggle", () => {
    if (panel.open) update();
    else current?.abort();
  });
  function update() {
    if (panel.open && context.monoMs() >= next && !refresh.disabled && !pending) {
      const timers = context.timers ?? REAL_FALLBACK_TIMERS;
      pending = timers.setTimeout(() => { pending = undefined; void scan(); }, 250);
    }
  }
  return { panel, ...(plan && { plan: plan.card }), reorder, update, choice: () => ({ sort, ascending, filter: filters.value }) };
}
