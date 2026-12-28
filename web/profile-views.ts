import { defined } from "../defined.ts";
import { codepoint } from "../codepoint.ts";
import { isUp } from "../machinestate.ts";
import type { Card, Item, Run } from "./types.ts";
import { runBulk } from "./bulk.ts";
import { nameAndId, shortName } from "./dashboard.ts";
import { disclosure as dashCard } from "./disclosure.ts";
import { el, errMessage, keepItems, meter, missing, share, svg } from "./dom.ts";
import { figure, spanOf } from "./instrument.ts";
import { formatRate, sampleMachine, type Snapshot } from "./resources.ts";
import { lampOf } from "./viz/model.ts";
import { meanStep } from "./mean.ts";
import { MEMORY_PRESSURE_PCT, pctOf } from "../pct.ts";
import { when } from "./time.ts";
import { REAL_BROWSER_TIMERS, withDeadline, type BrowserTimers } from "./timers.ts";
const REAL_FALLBACK_TIMERS: BrowserTimers = REAL_BROWSER_TIMERS;

const metrics = {
  cpu: "CPU", memory: "Memory", gpu: "GPU", vram: "VRAM", temperature: "GPU temp",
  disk: "Root disk", read: "Read", write: "Write", receive: "Net in", send: "Net out",
};
type Metric = keyof typeof metrics;

type Render = Extract<Card, { kind: "progress" }>;
type Daemon = { version: string | null; localPort: number | null; agents: { running: number; total: number } | null };
type Reading = { cards?: Card[]; daemon?: Daemon; failed?: boolean };

/** What one cell of a board says: a reading, in small what explains it, and a bar for a share of a whole. */
type Say = { text: string; sub?: string; part?: number; failed?: boolean };
/** A column of a board between the machine and its metrics. `path` is the peer path the reader filters by, `more` the results without a column. */
type Field = { name: string; num?: true; say: (i: Item, reading: Reading, path: string, more: number) => Say };
/** The figure of a workload over its board: how many of the machines that answered do what they are there for. */
type Lead = { name: string; value: string; sub: string[]; scale?: HTMLElement };
type Focus = { title: string; metrics: Metric[]; fields: Field[]; probe?: boolean; /** Columns for what the workload measured, at most. A longer report is on the machine's page. */ results?: number; lead?: (answers: Reading[], workers: number) => Lead };

const cardOf = (r: Reading, title: string) => r.cards?.find((c): c is Extract<Card, { kind: "kv" }> => c.kind === "kv" && c.title === title);
const valueOf = (r: Reading, title: string, name: string): string => cardOf(r, title)?.rows.find(([key]) => key === name)?.[1] ?? "n/a";
/** "3 failed, 1 n/a" of the counts above zero. */
const tally = (counts: readonly (readonly [number, string])[]): string => keepItems(counts.filter(([n]) => n > 0).map(([n, name]) => `${n} ${name}`).join(", "));

const CHECKOUT: Field = { name: "Checkout", say: (i) => (i.repo ? { text: i.repo, sub: i.branch ?? "" } : { text: i.branch || "n/a" }) };

/** What became of the workload's process, as the probe spells it: `still running`, its exit code, or `n/a (no tmux session)`. */
const statusOf = (r: Reading): string => cardOf(r, "Profile")?.rows[0]?.[1] ?? "n/a";
const RUN: Field = { name: "Run", say: (_, r, _path, more) => {
  const status = statusOf(r), [, why] = /^n\/a \((.+)\)$/.exec(status) ?? [];
  const sub = [why ?? "", more ? `${more} more ${more === 1 ? "result" : "results"}` : ""].filter(Boolean).join(", ");
  if (/^\d+$/.test(status)) return { text: `exited ${status}`, sub, failed: Number(status) !== 0 };
  return { text: why ? "n/a" : status === "still running" ? "running" : status, sub };
} };
function runs(answers: Reading[], workers: number): Lead {
  const all = answers.map(statusOf), going = all.filter((s) => s === "still running").length, ended = all.filter((s) => s === "0").length;
  const failed = all.filter((s) => /^\d+$/.test(s)).length - ended;
  return { name: "Still running", value: answers.length ? `${going} / ${workers}` : "n/a", sub: [tally([[failed, "failed"], [ended, "exited 0"], [answers.length - going - ended - failed, "n/a"]])] };
}

const PATHS = ["Direct", "Peer relay", "DERP", "Idle", "Offline", "Unknown"];
const lower = (path: string) => (path === "DERP" ? path : path.toLowerCase());
const peersOf = (r: Reading) => r.cards?.find((c): c is Extract<Card, { kind: "kv" }> => c.kind === "kv" && c.paths !== undefined);
const byPath = (paths: readonly string[], names: readonly string[]) => tally(names.map((name) => [paths.filter((p) => p === name).length, lower(name)] as const));
const PEERS: Field = { name: "Peer paths", say: (_, r, path) => {
  const card = peersOf(r), paths = card?.paths;
  if (!card || !paths) return { text: "n/a" };
  const named = card.rows.filter((_row, n) => path !== "" && paths[n] === path).map(([name, value]) => `${name}: ${value}`);
  if (named.length) return { text: defined(named[0]), sub: [...named.slice(1, 3), ...(named.length > 3 ? [`${named.length - 3} more on its page`] : [])].join("\n") };
  const [open, shut] = [byPath(paths, PATHS.slice(0, 3)), byPath(paths, PATHS.slice(3))];
  return { text: open || (paths.length ? "none open" : "no peers"), sub: shut };
} };

const profiles: Record<string, Focus> = {
  blender: { title: "Render farm", metrics: ["gpu", "vram", "cpu", "write"], probe: true,
    fields: [{ name: "Frame progress", say: (_, r) => { const f = frameOf(r); return f ? { text: `${f.done} / ${f.total}`, sub: f.label, part: f.done / f.total } : { text: "n/a", sub: r.cards ? "no frame range" : "" }; } }, RUN],
    lead: (answers, workers) => {
      const frames = answers.flatMap((r) => frameOf(r) ?? []), sum = renderTotals(frames);
      return { name: "Frames started", value: sum ? `${sum.started} / ${sum.total}` : "n/a", sub: [`Ranges of ${frames.length} / ${workers} workers`], ...(sum && { scale: scaleOf(sum.started, [], sum.total) }) };
    } },
  gauntlet: { title: "Review queue", metrics: [], fields: [] },
  k0s: { title: "Kubernetes workers", metrics: ["cpu", "memory", "receive", "send"], probe: true,
    fields: [{ name: "Kubelet", say: (_, r) => { const text = valueOf(r, "Worker", "Kubelet health"); return { text, failed: text !== "ok" && text !== "n/a" }; } }, PEERS, RUN],
    lead: (answers, workers) => {
      const health = answers.map((r) => valueOf(r, "Worker", "Kubelet health")), ok = health.filter((h) => h === "ok").length, na = health.filter((h) => h === "n/a").length;
      const paths = answers.flatMap((r) => peersOf(r)?.paths ?? []);
      return { name: "Kubelets ok", value: answers.length ? `${ok} / ${workers}` : "n/a", sub: [tally([[health.length - ok - na, "failing"], [na, "n/a"]]), paths.length ? `Peer paths: ${byPath(paths, PATHS)}` : "Peer paths n/a"] };
    } },
  nomad: { title: "Nomad clients", metrics: ["cpu", "memory", "disk"], probe: true,
    fields: [
      { name: "Allocations", num: true, say: (_, r) => ({ text: valueOf(r, "Nomad client", "Allocations") }) },
      { name: "Node", say: (_, r) => ({ text: valueOf(r, "Nomad client", "Node"), sub: ["Datacenter", "Node class"].map((name) => valueOf(r, "Nomad client", name)).filter((v) => v !== "n/a").join(", ") }) },
      { name: "Heartbeat", say: (_, r) => { const servers = valueOf(r, "Nomad client", "Known servers"); return { text: valueOf(r, "Nomad client", "Last heartbeat"), sub: servers === "n/a" ? "" : /^\d+$/.test(servers) ? `${servers} ${servers === "1" ? "server" : "servers"}` : servers }; } },
      RUN,
    ],
    lead: (answers, workers) => {
      const counts = answers.map((r) => Number.parseInt(valueOf(r, "Nomad client", "Allocations"), 10)).filter((n) => Number.isSafeInteger(n) && n >= 0);
      return { name: "Allocations", value: counts.length ? String(counts.reduce((a, b) => a + b, 0)) : "n/a", sub: [`on ${counts.length} / ${workers} clients`] };
    } },
  paseo: { title: "Agent hosts", metrics: ["cpu", "memory", "receive"], probe: true,
    fields: [
      { name: "Agents", say: (_, { daemon }) => (daemon?.agents ? { text: `${daemon.agents.running} running`, sub: `of ${daemon.agents.total}` } : { text: "n/a" }) },
      { name: "Daemon", say: (_, { daemon }) => ({ text: daemon?.version ?? "n/a", sub: daemon ? daemon.localPort ? `localhost:${daemon.localPort}` : "no forward" : "" }) },
    ],
    lead: (answers, workers) => {
      const agents = answers.flatMap((r) => r.daemon?.agents ?? []), add = (key: "running" | "total") => agents.reduce((n, a) => n + a[key], 0);
      return { name: "Agents running", value: agents.length ? `${add("running")} / ${add("total")}` : "n/a", sub: [`on ${agents.length} / ${workers} hosts`] };
    } },
  bench: { title: "Benchmark results", metrics: ["cpu", "memory", "write"], probe: true, results: 4, fields: [RUN], lead: runs },
  geekbench: { title: "Geekbench results", metrics: ["cpu", "memory"], probe: true, results: 3, fields: [RUN], lead: runs },
  ghrunner: { title: "GitHub Actions runners", metrics: ["cpu", "memory", "disk", "write"], probe: true, fields: [{ name: "Expected runner", say: (i) => ({ text: `sortie-${i.id}` }) }, RUN], lead: runs },
  shell: { title: "Interactive workspaces", metrics: ["cpu", "memory", "receive", "send"], fields: [CHECKOUT] },
  devcontainer: { title: "Dev containers", metrics: ["cpu", "memory", "disk"], fields: [CHECKOUT] },
  "code-server": { title: "Editor workspaces", metrics: ["memory", "cpu", "send"], fields: [CHECKOUT] },
  jupyter: { title: "Notebook compute", metrics: ["memory", "gpu", "vram", "cpu"], fields: [CHECKOUT] },
  docker: { title: "Container hosts", metrics: ["disk", "write", "cpu", "memory"], fields: [CHECKOUT] },
  buildkit: { title: "Build workers", metrics: ["cpu", "write", "disk"], probe: true, results: 3, fields: [CHECKOUT, RUN], lead: runs },
  playwright: { title: "Browser workers", metrics: ["memory", "cpu", "receive", "send"], fields: [CHECKOUT] },
  postgres: { title: "Database I/O", metrics: ["read", "write", "disk", "memory"], fields: [CHECKOUT] },
  redis: { title: "Cache pressure", metrics: ["memory", "receive", "send", "write"], fields: [CHECKOUT] },
  ollama: { title: "Ollama compute", metrics: ["gpu", "vram", "temperature", "memory"], fields: [CHECKOUT] },
  vllm: { title: "Inference capacity", metrics: ["gpu", "vram", "temperature", "send"], fields: [CHECKOUT] },
  ray: { title: "Ray jobs", metrics: ["cpu", "gpu", "memory", "write"], probe: true, results: 3, fields: [CHECKOUT, RUN], lead: runs },
};
/** A result that is a number, with its unit: "1874.2 MiB/s", "2314". A longer row of digits names something, such as a seed. */
const MEASURED = /^([+-]?[\d.,]{1,12}[kMBT]?)(?:\s*([a-zA-Z%°µ].{0,11}))?$/;
/** A name such as `cpu_sha256_1_thread` in words, so that it can wrap. */
const spaced = (key: string) => key.replaceAll("_", " ");
const REVIEWS = ["In flight", "Done", "Ok", "Failed", "Timed out", "Skipped"] as const;
const script: Focus = { title: "Script runs", metrics: ["cpu", "memory", "write"], probe: true, results: 3, fields: [CHECKOUT, RUN], lead: runs };
/** What the workload measured, without the name of its own profile. */
const resultsOf = (r: Reading, profile: string) => (cardOf(r, "Result")?.rows ?? []).filter(([key, value]) => key !== "profile" || value !== profile);

export function profileFocus(name: string): Focus {
  return Object.hasOwn(profiles, name) ? defined(profiles[name]) : script;
}

/** A drawing of the lab's plan: its size, its boxes (middle, width, name, detail), its routes, and where the words of each route stand. */
type Plan = {
  className: string; box: string; size: number;
  nodes: readonly (readonly [x: number, y: number, width: number, name: string, detail: string])[];
  routes: readonly (readonly [d: string, stroke: string, dash: string])[];
  words: Readonly<Record<"Direct" | "DERP" | "Peer relay", readonly [x: number, y: number]>>;
};
const LAB = [["Controller + gateway", "API 26443 · Konnectivity 28132"], ["Worker A", "Pod bridge"], ["Worker B", "Pod bridge"], ["EC2 peer relay", "us-east-1 · UDP 40000"]] as const;
// Routes bend at the sweep of the mark, 14 up for 11 across. The style sheet shows the drawing that fits the card.
const PLANS: readonly Plan[] = [
  { className: "plan across", box: "-20 0 780 156", size: 11,
    nodes: [[82, 78, 190, ...LAB[0]], [365, 30, 170, ...LAB[1]], [365, 126, 170, ...LAB[2]], [660, 78, 170, ...LAB[3]]],
    routes: [["M177 78 H195 L232.7 30 H280 M195 78 L232.7 126 H280", "var(--cyan)", "none"], ["M450 30 H500 L537.7 78 M450 126 H500 L537.7 78 H575", "var(--route)", "none"], ["M365 53 V70 M365 87 V103", "var(--dim)", "4 4"]],
    words: { Direct: [158, 40], DERP: [365, 82], "Peer relay": [642, 40] } },
  { className: "plan down", box: "0 0 340 312", size: 12,
    nodes: [[170, 24, 220, ...LAB[0]], [82, 128, 148, ...LAB[1]], [258, 128, 148, ...LAB[2]], [170, 288, 180, ...LAB[3]]],
    routes: [["M170 47 V77 M93 77 H247 L258 91 V105 M93 77 L82 91 V105", "var(--cyan)", "none"], ["M34 151 V223 L45 237 H295 L306 223 V151 M170 237 V265", "var(--route)", "none"], ["M110 151 V169 H230 V151", "var(--dim)", "4 4"]],
    words: { Direct: [170, 95], DERP: [170, 187], "Peer relay": [170, 227] } },
];

/** The lab's plan. Each route carries the number of peer paths seen on it once the workers answered. */
function network(): { card: HTMLElement; observe: (seen: ReadonlyMap<string, number>) => void } {
  const card = dashCard("k0s · Grok lab reference architecture");
  card.classList.add("wide");
  const texts: [tag: string, name: string, text: SVGElement][] = [];
  for (const plan of PLANS) {
    const diagram = svg("svg", { class: plan.className, viewBox: plan.box, role: "img",
      "aria-label": "Controller and Tailscale gateway connect directly to workers over UDP. Encrypted worker traffic uses the EC2 peer relay in us-east-1 on UDP 40000, with public DERP fallback." });
    // Text sizes are viewBox units, like the boxes: a size of the style sheet follows the browser's text size, and the
    // words would outgrow their boxes.
    function label(x: number, y: number, text: string, color: string, size = plan.size) {
      const node = svg("text", { x, y, fill: color, "text-anchor": "middle", "font-size": size });
      node.textContent = text;
      diagram.append(node);
      return node;
    }
    for (const [d, stroke, dash] of plan.routes) diagram.append(svg("path", { d, stroke, "stroke-width": 2, "stroke-dasharray": dash, fill: "none" }));
    for (const [x, y, width, name, detail] of plan.nodes) {
      diagram.append(svg("rect", { x: x - width / 2, y: y - 23, width, height: 46, fill: "var(--panel-raised)", stroke: "var(--hair)" }));
      label(x, y - 3, name, "var(--text)", plan.size + 2);
      label(x, y + 13, detail, "var(--dim)");
    }
    for (const [tag, name] of [["Direct", "Direct UDP"], ["DERP", "Public DERP fallback"], ["Peer relay", "Encrypted worker traffic"]] as const) texts.push([tag, name, label(...plan.words[tag], name, "var(--dim)")]);
    card.append(diagram);
  }
  return { card, observe(seen) {
    for (const [tag, name, text] of texts) {
      const count = seen.get(tag) ?? 0;
      text.textContent = count ? `${name} · ${count} ${count === 1 ? "path" : "paths"}` : name;
      text.setAttribute("fill", count ? "var(--text)" : "var(--dim)");
    }
  } };
}

export type Sampling = {
  api: <T>(path: string, init?: RequestInit) => Promise<T>;
  interval: number;
  /** Epoch ms on the server's clock (`ServerClock` in `time.ts`): the browser's own would put its skew into the "Checked" time. Not named `now`: the `Context` of `insights.ts` extends this type, and its `now` is the time of the paint. */
  nowMs: () => number;
  /** Monotonic ms, for the pause between two scans: `performance.now()` on the page, a simulated clock in a seeded test. */
  monoMs: () => number;
  /** Timers for the deadline of a probe, the start of a scan and the wait for samples (`timers.ts`). The real ones when left out. */
  timers?: BrowserTimers;
  /** What a machine runs on: its backend, and its host where it has one. */
  hubOf: (item: Item) => string;
  /** `hubOf` as the map writes it: `build-01` for `ssh build-01.example.net`, the whole host where two begin alike. */
  hostOf: (hub: string) => string;
};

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

function spell(key: Metric, value: number | null | undefined): string {
  // An overflowing fleet average (sums near 1e308) is missing, never "Infinity%".
  if (value === null || value === undefined || !Number.isFinite(value)) return "n/a";
  if (key === "temperature") return `${value.toFixed(1)} °C`;
  return RATES.has(key) ? formatRate(value) : `${value.toFixed(0)}%`;
}

/** A busy processor and memory in use are the point of a machine. A state color says what the alerts say: a full disk, or work that waits for memory. */
function metric(key: Metric, sample: Snapshot | undefined): (HTMLElement | string)[] {
  const value = sample?.[key];
  const text = spell(key, value);
  if (text === "n/a" || value === null || value === undefined || RATES.has(key) || key === "temperature") return [text];
  if (key === "disk") return [gauge(text, meter(value / 100))];
  const pressure = key === "memory" ? sample?.pressure ?? 0 : 0, waits = pressure >= MEMORY_PRESSURE_PCT;
  return [gauge(text, share(value / 100, waits ? "caution" : "")), ...(waits ? [el("div", { className: "hint caution" }, `pressure ${pressure.toFixed(0)}%`)] : [])];
}

/** Writes a cell. What was cut keeps its whole text as a tip. */
function write(cell: HTMLElement, { text, sub = "", part, failed }: Say): void {
  const value = part === undefined ? el("div", { className: "say", title: text.length > 24 ? text : "" }, text) : gauge(text, share(part));
  cell.replaceChildren(value, ...(sub ? [el("div", { className: "hint", title: sub.length > 32 ? sub : "" }, sub)] : []));
  cell.classList.toggle("failed", failed === true);
  cell.classList.toggle("missing", text === "n/a");
}

/** One channel of the board: the fleet's average as its figure, the scans before it as a trace, and every machine's own reading on one scale under it. */
function summaryCell(name: string, value: string, sub: readonly string[], trace?: SVGElement, scale?: HTMLElement): HTMLElement {
  return el("div", { className: "kpi" }, el("div", { className: "kpi-name" }, name),
    el("div", { className: "kpi-line" }, el("div", { className: value === "n/a" ? "kpi-value missing" : "kpi-value" }, ...figure(value)), ...(trace ? [trace] : [])),
    ...(scale ? [scale] : []), el("div", { className: "kpi-sub" }, ...sub.filter(Boolean).map((line) => el("div", {}, line))));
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
  return el("div", { className: "kpi-scale", "aria-hidden": "true" }, body, ...marks);
}

export function compareReading(a: number | null | undefined, b: number | null | undefined, ascending: boolean): number {
  // A reading that is not finite is shown as n/a and sorts like null: last in both directions. `a - b` on a NaN
  // would leave the table unsorted.
  const am = a === null || a === undefined || !Number.isFinite(a);
  const bm = b === null || b === undefined || !Number.isFinite(b);
  if (am || bm) return Number(am) - Number(bm);
  return ascending ? a - b : b - a;
}

function trend(key: Metric, values: (number | null)[]): SVGElement {
  const rates = RATES.has(key);
  // An average that is not finite counts as missing: as the peak it would make every height NaN.
  const finite = values.map(v => v !== null && Number.isFinite(v) ? v : null);
  const peak = Math.max(rates || key === "temperature" ? 1 : 100, ...finite.map(v => v ?? 0));
  const labels = finite.map(v => v === null ? "n/a" : rates ? formatRate(v) : v.toFixed(1) + (key === "temperature" ? " °C" : "%"));
  const description = `${metrics[key]} averages by scan, oldest first: ${labels.join(", ")}`;
  const chart = svg("svg", { viewBox: "0 0 120 28", preserveAspectRatio: "xMaxYMax slice", role: "img", "aria-label": description });
  const title = svg("title", {});
  title.textContent = description;
  chart.append(title);
  if (values.length < 6) {
    const count = svg("text", { x: 114 - 12 * values.length, y: 19, "text-anchor": "end", fill: "var(--dim)", "font-size": 11 });
    count.textContent = `${values.length} scans`;
    chart.append(count);
  }
  const step = Math.min(12, 120 / values.length);
  finite.forEach((value, index) => {
    if (value === null) return;
    // The ratio first: `26 * value` is Infinity for a rate past about 7e306.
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

/** A cell that carries the name of its column: a narrow board has no headings over its cells. */
function td(name: string, className: string, text = ""): HTMLElement {
  const cell = el("td", { className, role: "cell" }, text);
  cell.dataset.name = name;
  return cell;
}

/** One number for each review reading, in the order of `REVIEWS`. `mixed` marks the averages among live rates; without one the heading says it for all. */
function reviewCells(run: Run, mixed: boolean): HTMLElement[] {
  const cells = [run.inFlight, run.reviews, run.ok, run.failed, run.timeouts, run.skipped].map((n, at) =>
    td(defined(REVIEWS[at]), `num${n ? at === 3 ? " failed" : at === 4 ? " caution" : "" : " zero"}`, n.toLocaleString()));
  if (run.other) cells[1]?.append(el("div", { className: "hint" }, `${run.other} with another outcome`));
  const rate = td("tok/s", "num", (run.live ?? run.tokPerS).toLocaleString(undefined, { minimumFractionDigits: 1, maximumFractionDigits: 1 }));
  if (mixed && !liveRate(run)) rate.append(el("div", { className: "hint" }, "10 min average"));
  return [...cells, rate];
}

/** What the reader set on a board. A changed fleet rebuilds the board, which takes it over. */
type Choice = { sort: Metric | "progress" | undefined; ascending: boolean; filter: string };
type RunEntry = Run | { error: string } | undefined;
const copyRun = (r: RunEntry): RunEntry => (r ? { ...r } : undefined);
const sameRun = (a: RunEntry, b: RunEntry): boolean => {
  if (a === b) return true;
  if (!a || !b) return false;
  if ("error" in a || "error" in b) return "error" in a && "error" in b && a.error === b.error;
  return a.inFlight === b.inFlight && a.reviews === b.reviews && a.ok === b.ok && a.failed === b.failed
    && a.timeouts === b.timeouts && a.skipped === b.skipped && a.other === b.other
    && a.truncated === b.truncated && Object.is(a.live, b.live) && Object.is(a.tokPerS, b.tokPerS);
};
const sameRuns = (prev: readonly RunEntry[] | undefined, items: readonly Item[], runs: Record<string, Run | { error: string }>): boolean => {
  if (!prev || prev.length !== items.length) return false;
  for (let i = 0; i < items.length; i++) {
    if (!sameRun(prev[i], runs[defined(items[i]).id])) return false;
  }
  return true;
};

let active: { profile: string; choice: () => Choice | undefined; seen: Item[]; seenRuns?: RunEntry[] | undefined; reorder: (items: Item[]) => void; panel: HTMLElement; plan?: HTMLElement; controller: AbortController; update: () => void } | undefined;

/** What a board is built from: it is built again when one of these changes. A name or host that is absent counts as null. */
const boardKey = (i: Item): readonly unknown[] => [i.id, i.created, i.profile, i.machine, i.name ?? null, i.host ?? null, i.backend, i.repo, i.branch, i.labels?.join("\0") ?? ""];

/** True if two fleet snapshots render the same board (compares in place first; sorts JSON only if order changed). */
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
  let current = active;
  if (!current || current.profile !== profile || !sameBoard(current.seen, items) || (profile === "gauntlet" && !sameRuns(current.seenRuns, items, runs))) {
    const kept = current?.profile === profile ? current.choice() : undefined;
    stopSampling();
    const controller = new AbortController();
    // Copies: if the caller changed its array or a row in place between two draws, the comparison would miss it.
    const seen = items.map((i) => ({ ...i }));
    const seenRuns = profile === "gauntlet" ? items.map((i) => copyRun(runs[i.id])) : undefined;
    current = active = { profile, seen, seenRuns, controller, ...board(profile, items, runs, select, context, controller.signal, kept) };
  } else current.reorder(items);
  current.update();
  return current.plan ? [current.panel, current.plan] : [current.panel];
}

function board(profile: string, items: Item[], runs: Record<string, Run | { error: string }>, select: (id: string, focus: boolean) => void, context: Sampling, lifetime: AbortSignal, kept?: Choice) {
  const focus = profileFocus(profile);
  const summary = el("div", { className: "run-card" });
  const status = el("span", { className: "hint", role: "status" });
  const refresh = el("button", { type: "button", className: "mini" }, "Refresh readings");
  refresh.dataset.focusKey = "readings-refresh";
  const body = el("tbody", { role: "rowgroup" });
  const reviews = profile === "gauntlet";
  const mixed = reviews && items.some((i) => liveRate(runs[i.id]));
  const th = (name: string, num: boolean) => el("th", { scope: "col", role: "columnheader", className: num ? "num" : "" }, name);
  const heads = new Map<Metric | "progress", HTMLElement>(focus.metrics.map((k) => [k, th(metrics[k], true)]));
  const fieldHeads = focus.fields.map((f) => th(f.name, f.num === true));
  if (profile === "blender") heads.set("progress", defined(fieldHeads[0]));
  // The roles by name: the sheet lays a narrow board out in blocks, and a browser then takes a table for text.
  const heading = el("tr", { role: "row" }, th("Machine", false), ...(reviews ? [...REVIEWS, mixed ? "tok/s" : "tok/s, 10 min average"].map((name) => th(name, true)) : fieldHeads), ...focus.metrics.map((k) => defined(heads.get(k))));
  const header = el("thead", { role: "rowgroup" }, heading);
  const table = el("table", { className: "grid", role: "table", "aria-label": focus.title }, header, body);
  const scroll = el("div", { className: reviews ? "board counts" : "board", tabIndex: 0, role: "region", "aria-label": `${focus.title} readings` }, table);
  scroll.dataset.focusKey = "readings";
  const panel = dashCard(focus.title, summary, scroll);
  panel.classList.add("wide");
  const rows = new Map<string, HTMLTableRowElement>();
  const readings = new Map<string, Partial<Snapshot> & { progress: number | null }>();
  /** The last answer of each machine's workload. */
  const answers = new Map<string, Reading>();
  const cluster = profile === "k0s";
  const plan = cluster ? network() : undefined;
  const states = new Map<string, string[]>();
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
    const names = cluster ? ["", "Peer relay", "Direct", "DERP", "Offline", "Idle", "Unknown", "No path data", "Probe unavailable", "Did not answer", "Not running"]
      : ["", "Frames started", "Waiting for first frame", "No frame range", "Probe unavailable", "Did not answer", "Not running"];
    const counts = new Map<string, number>();
    const observations = new Map<string, number>();
    for (const tags of states.values()) {
      for (const tag of new Set(tags)) counts.set(tag, (counts.get(tag) ?? 0) + 1);
      if (cluster) for (const tag of tags) observations.set(tag, (observations.get(tag) ?? 0) + 1);
    }
    plan?.observe(observations);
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
  let keys: string[] = [];
  let numeric = new Set<string>();
  const itemResults = new Map<string, [string, string][]>();
  const keyCounts = new Map<string, number>();
  const nonNumericCounts = new Map<string, number>();
  let keyHeads: HTMLElement[] = [];
  const fills: ((keys: readonly string[]) => void)[] = [];
  const workers = items.map(i => {
    const name = shortName(i);
    const button = el("button", { type: "button", className: "link", "aria-label": `Open machine ${nameAndId(i)}` }, name);
    button.dataset.focusKey = `session:${i.id}`;
    button.onclick = () => select(i.id, true);
    const run = runs[i.id];
    const counted = reviews && run && !("error" in run) ? run : undefined;
    const lamp = lampOf(i.machine);
    const identity = el("td", { className: "who", role: "cell" }, el("div", {}, el("span", { className: `lamp ${lamp}`, "aria-hidden": "true" }), button),
      el("div", { className: "hint" }, el("span", { className: `state ${lamp}` }, i.machine), `\u00a0· ${[context.hostOf(context.hubOf(i)), ...(name === i.id ? [] : [i.id]), ...(counted?.truncated ? ["newest reviews only"] : [])].join("\u00a0· ")}`));
    const unread = el("td", { className: "missing", role: "cell", colSpan: REVIEWS.length + 1 }, "Review data n/a");
    const said = focus.fields.map((f) => td(f.name, f.num ? "num" : ""));
    const cells = focus.metrics.map((k) => td(metrics[k], "num missing", "n/a"));
    rows.set(i.id, el("tr", { role: "row", className: isUp(i.machine) ? "" : "off" }, identity, ...(counted ? reviewCells(counted, mixed) : reviews ? [unread] : said), ...cells));
    if ((cluster || profile === "blender") && !isUp(i.machine)) states.set(i.id, [i.machine === "unknown" ? "Did not answer" : "Not running"]);
    body.append(defined(rows.get(i.id)));
    let measured: HTMLElement[] = [];
    /** Writes what the workload said, with a cell for each of `keys`. */
    function fill(keys: readonly string[]) {
      const reading = answers.get(i.id) ?? {};
      const results = focus.results ? (itemResults.get(i.id) ?? resultsOf(reading, profile)) : [];
      const says = focus.fields.map((f) => f.say(i, reading, cluster ? filters.value : "", results.filter(([key]) => !keys.includes(key)).length));
      const lost = reading.failed ? says.find((s) => s.text === "n/a") : undefined;
      if (lost) lost.sub = "Probe unavailable";
      says.forEach((say, n) => { write(defined(said[n]), say); });
      for (const cell of measured) cell.remove();
      measured = keys.map((key) => {
        const value = results.find(([name]) => name === key)?.[1] ?? "n/a";
        const [, number, unit = ""] = MEASURED.exec(value) ?? [];
        const cell = td(spaced(key), numeric.has(key) ? "num" : "free");
        write(cell, number === undefined ? { text: value } : { text: number, sub: unit });
        return cell;
      });
      cells[0]?.before(...measured);
    }
    fills.push(fill);
    fill(keys);
    /** Shows an answer. A result nobody had before gets its column in every row. */
    function paint(reading: Reading) {
      answers.set(i.id, reading);
      if (!focus.results) return fill(keys);
      const prev = itemResults.get(i.id);
      let membershipChanged = false;
      if (prev) {
        for (const [key, value] of prev) {
          const left = (keyCounts.get(key) ?? 1) - 1;
          if (left <= 0) { keyCounts.delete(key); membershipChanged = true; }
          else keyCounts.set(key, left);
          if (!MEASURED.test(value)) {
            const badLeft = (nonNumericCounts.get(key) ?? 1) - 1;
            if (badLeft <= 0) nonNumericCounts.delete(key);
            else nonNumericCounts.set(key, badLeft);
          }
        }
      }
      const next = resultsOf(reading, profile);
      itemResults.set(i.id, next);
      for (const [key, value] of next) {
        const seen = keyCounts.get(key) ?? 0;
        if (seen === 0) membershipChanged = true;
        keyCounts.set(key, seen + 1);
        if (!MEASURED.test(value)) nonNumericCounts.set(key, (nonNumericCounts.get(key) ?? 0) + 1);
      }
      let found = keys;
      if (membershipChanged) {
        const ordered: string[] = [];
        const seenKeys = new Set<string>();
        for (const x of items) {
          const res = itemResults.get(x.id);
          if (!res) continue;
          for (const [key] of res) {
            if (seenKeys.has(key)) continue;
            seenKeys.add(key);
            ordered.push(key);
            if (ordered.length >= focus.results) break;
          }
          if (ordered.length >= focus.results) break;
        }
        found = ordered;
      }
      const nextNumeric = new Set<string>();
      for (const key of found) if (!nonNumericCounts.has(key)) nextNumeric.add(key);
      let changed = found.length !== keys.length || nextNumeric.size !== numeric.size;
      if (!changed) {
        for (let k = 0; k < found.length; k++) if (found[k] !== keys[k]) { changed = true; break; }
      }
      if (!changed) {
        for (const key of nextNumeric) if (!numeric.has(key)) { changed = true; break; }
      }
      numeric = nextNumeric;
      if (!changed) return fill(keys);
      keys = found;
      for (const head of keyHeads) head.remove();
      keyHeads = keys.map((key) => th(spaced(key), numeric.has(key)));
      if (focus.metrics[0]) heads.get(focus.metrics[0])?.before(...keyHeads);
      for (const each of fills) each(keys);
    }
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
    filters.disabled = true;
    // Why the filter is disabled stands in a visible note that belongs to it, not in a tip: the keyboard and a
    // screen reader get it too (WCAG 3.3.1, 4.1.2). `status` announces the scan itself.
    filters.setAttribute("aria-describedby", "worker-paths-checking");
    const checking = el("p", { className: "hint", id: "worker-paths-checking" }, "Checking workers. This filter opens when the check finishes.");
    filters.append(new Option("Checking workers", kept?.filter ?? ""));
    filters.onchange = () => {
      filterWorkers();
      for (const fill of fills) fill(keys);
      scroll.scrollTop = 0;
    };
    tools.prepend(filters);
    tools.after(none);
    none.after(checking);
  }
  const sortable: (Metric | "progress")[] = [...focus.metrics];
  if (profile === "blender") sortable.unshift("progress");
  const headers = sortable.map((key) => {
    const cell = defined(heads.get(key));
    const label = key === "progress" ? "Frame progress" : metrics[key];
    // Named from the start, not only once it sorts: a screen reader that lists the buttons must say what each one
    // does (WCAG 4.1.2). The style sheet draws the direction from `aria-sort`, so no glyph joins the name.
    const button = el("button", { type: "button", className: "mini", "aria-label": `Sort by ${label}` }, label);
    button.dataset.focusKey = `metric:${key}`;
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
    // A scan takes seconds, and a disabled button alone does not say that one is running.
    const refreshLabel = refresh.textContent;
    refresh.textContent = "Checking…";
    refresh.setAttribute("aria-busy", "true");
    // For a failure outside the catch of each worker. Nobody handles the promise of `scan()`, so without this the
    // button would stay disabled at "Checking…" and nothing would say why.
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
    let count = 0;
    // Running means, since a sum of finite readings can overflow (`meanStep`).
    const sums = focus.metrics.map(() => ({ mean: 0, count: 0 }));
    function report() {
      status.textContent = count !== workers.length ? `Checking ${count} / ${workers.length}` : `Checked ${when(context.nowMs(), context.nowMs(), true)}`;
      if (count !== workers.length && history[0]?.length) return;
      // The same number of machines behind every figure is said once.
      const together = sums.every((s) => s.count === sums[0]?.count);
      reporting.textContent = together ? `${sums[0]?.count ?? 0} / ${workers.length} reporting` : "";
      summary.replaceChildren();
      const lead = focus.lead?.([...answers.values()], workers.length);
      if (lead) summary.append(summaryCell(lead.name, lead.value, lead.sub, undefined, lead.scale));
      focus.metrics.forEach((k, n) => {
        const s = defined(sums[n]);
        const average = s.count && Number.isFinite(s.mean) ? s.mean : null;
        const series = defined(history[n]);
        if (count === workers.length) {
          series.push(average);
          if (series.length > 24) series.shift();
        }
        const values: number[] = [];
        let low = Number.POSITIVE_INFINITY;
        let high = Number.NEGATIVE_INFINITY;
        for (const r of readings.values()) {
          const v = r[k];
          if (v !== null && v !== undefined && Number.isFinite(v)) {
            values.push(v);
            if (v < low) low = v;
            if (v > high) high = v;
          }
        }
        const spread = values.length > 1 ? spanOf(spell(k, low), spell(k, high)) : "";
        summary.append(summaryCell(`Avg ${metrics[k].replace(/^[A-Z](?=[a-z])/, (c) => c.toLowerCase())}`, spell(k, average), [spread, together ? "" : `${s.count} / ${workers.length} reporting`],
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
        // On the given timers, so a seeded test can advance the deadline. Disarmed once the probe settles.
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
      complete(i.id);
    });
    // Named in the status line: their cells say only n/a, and the averages leave these machines out.
    const failedSamples: string[] = [];
    const samples = runBulk(workers, focus.probe ? 4 : 8, signal, async ({ i, cells }) => {
      const sample = await sampleMachine(i.id, (context.interval * 2 + 10) * 1000, signal, true, context.timers).catch((e: unknown) => {
        if (!signal.aborted) {
          console.warn(`sortie-manager: resource sample failed for ${i.id}`, e);
          failedSamples.push(`${shortName(i)}: ${errMessage(e)}`);
        }
        return undefined;
      });
      if (signal.aborted) return;
      readings.set(i.id, { ...sample, progress: readings.get(i.id)?.progress ?? null });
      focus.metrics.forEach((k, n) => {
        const value = sample?.[k];
        const cell = defined(cells[n]);
        cell.replaceChildren(...metric(k, sample));
        cell.className = `num ${missing(cell.textContent)}`;
        if (value !== null && value !== undefined) {
          const total = defined(sums[n]);
          total.count++;
          total.mean = meanStep(total.mean, total.count, value);
        }
      });
      complete(i.id);
    });
    await Promise.all([probes, samples]);
    // Written once both queues are done: `report()` writes the status line at every completion and would replace it.
    if (!signal.aborted && failedSamples.length) status.textContent = `Could not sample ${failedSamples.join("; ")}. Shown as n/a. Press Refresh readings to try again.`;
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
  const timers = context.timers ?? REAL_FALLBACK_TIMERS;
  const clearPending = () => {
    if (pending === undefined) return;
    timers.clearTimeout(pending);
    pending = undefined;
  };
  lifetime.addEventListener("abort", clearPending, { once: true });
  refresh.onclick = scan;
  panel.addEventListener("toggle", () => {
    if (panel.open) update();
    else { clearPending(); current?.abort(); }
  });
  function update() {
    if (panel.open && context.monoMs() >= next && !refresh.disabled && pending === undefined) {
      pending = timers.setTimeout(() => { pending = undefined; void scan(); }, 250);
    }
  }
  return { panel, ...(plan && { plan: plan.card }), reorder, update, choice: () => ({ sort, ascending, filter: filters.value }) };
}
