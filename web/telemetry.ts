import { defined } from "../defined.ts";
import { duration } from "../duration.ts";
import { troubles, type Health } from "./alerts.ts";
import { autoscale, COLORS, HISTORY, type Chart, type Series } from "./viz/model.ts";
import { MEMORY_PRESSURE_PCT, pctOf } from "../pct.ts";
import { meanStep } from "./mean.ts";
import { formatBytes, formatKiB, formatPct } from "./bytes.ts";
import { dd, el, fillRows, keepItems, meter, missing, num, refocus, share, valueUnit } from "./dom.ts";

const NET_FLOOR_BPS = 64 * 1024;
const DISK_FLOOR_BPS = 1024 * 1024;
const MAX_SESSIONS = 32;
const MIN_SAMPLES = 30;

export type TelemetrySample = {
  uptimeS: number;
  cpuPct: number | null;
  iowaitPct: number | null;
  memTotalKiB: number | null;
  memUsedKiB: number | null;
  memCachedKiB: number | null;
  swapUsedKiB: number | null;
  stealPct: number | null;
  tcpInUse: number | null;
  netRxBps: number | null;
  netTxBps: number | null;
  diskReadBps: number | null;
  diskWriteBps: number | null;
  gpuPct?: number | null;
  gpuMemoryUsedMiB?: number | null;
  gpuMemoryTotalMiB?: number | null;
  gpuTemperatureC?: number | null;
};

/** One machine sample as the stats stream sends it. */
export type Metrics = TelemetrySample & {
  load: [number, number, number];
  procsRunning: number | null;
  procsTotal: number | null;
  corePct: (number | null)[];
  ctxtPerS: number | null;
  ifaces: { name: string; rxBps: number | null; txBps: number | null }[];
  diskBusyPct: number | null;
  netBadPerS: number | null;
  oomKills: number | null;
  tcpRetransPerS: number | null;
  psi: Record<string, number | null>;
  fs: { mount: string; type: string; sizeKiB: number; usedKiB: number }[];
  top: { pid: number; started: number; cpu: number; mem: number | null; elapsedS: number; comm: string }[];
};

const na = "n/a";
const CHARTS = { cpu: "CPU", mem: "Memory", net: "Network", disk: "Disk", gpu: "GPU" } as const;
export type ChartKey = keyof typeof CHARTS;
const finite = (v: number | null | undefined): v is number => v !== null && v !== undefined && Number.isFinite(v);

/** The current values above each chart, as value and name. The first is written in the color of the first line, the second in that of the second line. */
export function readouts(m: TelemetrySample): Record<ChartKey, [string, string][]> {
  const mib = (v: number | null | undefined): string => formatKiB(finite(v) ? v * 1024 : null);
  return {
    cpu: [[formatPct(m.cpuPct), "busy"], [formatPct(m.iowaitPct), "iowait"]],
    mem: [[formatKiB(m.memUsedKiB), finite(m.memTotalKiB) ? `of ${formatKiB(m.memTotalKiB)}` : "used"]],
    net: [[formatBytes(m.netRxBps, "/s"), "in"], [formatBytes(m.netTxBps, "/s"), "out"]],
    disk: [[formatBytes(m.diskReadBps, "/s"), "read"], [formatBytes(m.diskWriteBps, "/s"), "write"]],
    gpu: [[formatPct(m.gpuPct ?? null), "busy"], [mib(m.gpuMemoryUsedMiB), finite(m.gpuMemoryTotalMiB) ? `of ${mib(m.gpuMemoryTotalMiB)} VRAM` : "VRAM"]],
  };
}

/** Whether the machine reports a GPU at all. */
export const hasGpu = (m: TelemetrySample): boolean => [m.gpuPct, m.gpuMemoryUsedMiB, m.gpuTemperatureC].some(finite);

/** What stands under a chart: name, value and, where the maximum is real, the filled part of its meter. */
export type Reading = { name: string; text: string; part?: number; tone?: "" | "caution"; kind?: "wide" | "cache" };

const count = (v: number | null | undefined, unit = ""): string => (finite(v) ? `${v > 0 && v < 1 ? "<1" : Math.round(v).toLocaleString()}${unit}` : na);
const pressure = (v: number | null | undefined, caution = Number.POSITIVE_INFINITY): Reading =>
  finite(v) ? { name: "Pressure, 10 s", text: `${v}%`, part: v / 100, tone: v >= caution ? "caution" : "" } : { name: "Pressure, 10 s", text: na };

export function readings(m: Metrics, means: Point["values"]): Record<ChartKey, Reading[]> {
  const free = finite(m.memTotalKiB) && finite(m.memUsedKiB) ? Math.max(0, m.memTotalKiB - m.memUsedKiB) : null;
  return {
    cpu: [
      { name: "Load, 1/5/15m", text: keepItems(m.load.map((x) => (Number.isFinite(x) ? x.toFixed(2) : na)).join(", ")), kind: "wide" },
      { name: "Average", text: formatPct(means.cpu) },
      { name: "Tasks", text: finite(m.procsRunning) && finite(m.procsTotal) ? `${m.procsRunning} running of ${m.procsTotal}` : na },
      { name: "Steal", text: formatPct(m.stealPct) },
      { name: "Context switches", text: count(m.ctxtPerS, "/s") },
      pressure(m.psi.cpu),
    ],
    mem: [
      { name: "Available", text: formatKiB(free) },
      { name: "Average used", text: formatPct(means.mem) },
      { name: "Cache", text: formatKiB(m.memCachedKiB), kind: "cache" },
      { name: "Swap used", text: formatKiB(m.swapUsedKiB) },
      { name: "OOM kills since boot", text: count(m.oomKills), tone: m.oomKills ? "caution" : "" },
      pressure(m.psi.memory, MEMORY_PRESSURE_PCT),
    ],
    net: [
      { name: "Average in", text: formatBytes(means.rx, "/s") },
      { name: "Average out", text: formatBytes(means.tx, "/s") },
      { name: "TCP connections", text: count(m.tcpInUse) },
      { name: "TCP retransmits", text: count(m.tcpRetransPerS, "/s") },
      { name: "Errors and drops", text: count(m.netBadPerS, "/s"), tone: m.netBadPerS ? "caution" : "" },
    ],
    disk: [
      { name: "Average read", text: formatBytes(means.rd, "/s") },
      { name: "Average write", text: formatBytes(means.wr, "/s") },
      finite(m.diskBusyPct) ? { name: "Busy", text: formatPct(m.diskBusyPct), part: m.diskBusyPct / 100 } : { name: "Busy", text: na },
      pressure(m.psi.io),
    ],
    gpu: [
      { name: "Average", text: formatPct(means.gpu) },
      { name: "Average VRAM", text: formatPct(means.vram) },
      { name: "Temperature", text: finite(m.gpuTemperatureC) ? `${m.gpuTemperatureC} °C` : na },
    ],
  };
}

type Point = { at: number; values: Record<"cpu" | "iowait" | "mem" | "rx" | "tx" | "rd" | "wr" | "gpu" | "vram", number | null> };
type Key = keyof Point["values"];

export class TelemetryHistory {
  private readonly sessions = new Map<string, (Point | null)[]>();
  private points: (Point | null)[] = [];
  /** What is wrong now, by key. The words outlive a sample without a reading, as the key does. */
  private health = new Map<string, string>();
  private oomKills: number | null = null;

  select(id: string): void {
    this.points = this.sessions.get(id) ?? [];
    this.sessions.delete(id);
    this.sessions.set(id, this.points);
    if (this.sessions.size > MAX_SESSIONS) this.sessions.delete(defined(this.sessions.keys().next().value));
    this.breakTrace();
    this.health.clear();
    this.oomKills = null;
  }

  private append(point: Point | null): void {
    this.points.push(point);
    if (this.points.length > HISTORY) this.points.shift();
  }

  private breakTrace(): void {
    if (this.points.at(-1)) this.append(null);
  }

  /** Whether there was telemetry to lose: false before the first sample and until the next one. */
  disconnect(): boolean {
    if (!this.points.at(-1)) return false;
    this.append(null);
    return true;
  }

  record(m: TelemetrySample, health: Health): string[] {
    const last = this.points.at(-1);
    if (last && m.uptimeS < last.at) {
      this.breakTrace();
      this.oomKills = null;
    }
    const mem = pctOf(m.memUsedKiB, m.memTotalKiB);
    // A reading that is not finite is stored as missing, since `charts()` gives the renderers what is stored.
    const known = (v: number | null | undefined): number | null => (finite(v) ? v : null);
    const point = { at: m.uptimeS, values: {
      cpu: known(m.cpuPct), iowait: known(m.iowaitPct), mem, rx: known(m.netRxBps), tx: known(m.netTxBps),
      rd: known(m.diskReadBps), wr: known(m.diskWriteBps), gpu: known(m.gpuPct),
      // Clamped by `pctOf`: a stale reading above the total, or a negative one, must not leave the axis of 0 to 100.
      vram: pctOf(m.gpuMemoryUsedMiB, m.gpuMemoryTotalMiB),
    } };
    if (last?.at === m.uptimeS) this.points[this.points.length - 1] = point;
    else this.append(point);

    const active = troubles(health, this.oomKills, new Set(this.health.keys()));
    const alerts = [...active].filter(([key]) => !this.health.has(key)).map(([, message]) => message);
    this.health = new Map([...active].map(([key, message]) => [key, message || (this.health.get(key) ?? "")]));
    // A missing count is no reset. The last one is kept, as in `MetricHistory.sample` (`src/history.ts`), so a kill
    // that is counted while a sample has no figure still gets its toast.
    if (health.oomKills !== null) this.oomKills = health.oomKills;
    return alerts;
  }

  /** The conditions that last, for the top of the machine page. A process killed for memory is over at once: it has its toast and its count. */
  standing(): string[] {
    return [...this.health].filter(([key, text]) => text && !key.startsWith("oom:")).map(([, text]) => text);
  }

  networkActivity(): number | null {
    const values = this.points.at(-1)?.values;
    if (!values || values.rx === null || values.tx === null) return null;
    // No activity from a rate that is not finite or negative: a NaN would end up in the phase of the map's pulses,
    // and a negative one would cancel the other direction.
    if (!Number.isFinite(values.rx) || !Number.isFinite(values.tx) || values.rx < 0 || values.tx < 0) return null;
    let peak = NET_FLOOR_BPS;
    for (const p of this.points) {
      if (!p) continue;
      const { rx, tx } = p.values;
      if (rx !== null && Number.isFinite(rx) && rx > peak) peak = rx;
      if (tx !== null && Number.isFinite(tx) && tx > peak) peak = tx;
    }
    return Math.min(1, Math.max(0, values.rx / peak + values.tx / peak));
  }

  summary(): { seconds: number; samples: number; means: Point["values"] } {
    let seconds = 0;
    let samples = 0;
    let previous: Point | null = null;
    // One pass for all nine keys, since this runs at every sample.
    const counts: Record<Key, number> = { cpu: 0, iowait: 0, mem: 0, rx: 0, tx: 0, rd: 0, wr: 0, gpu: 0, vram: 0 };
    const averages: Record<Key, number> = { cpu: 0, iowait: 0, mem: 0, rx: 0, tx: 0, rd: 0, wr: 0, gpu: 0, vram: 0 };
    const keys: Key[] = ["cpu", "iowait", "mem", "rx", "tx", "rd", "wr", "gpu", "vram"];
    for (const point of this.points) {
      if (point) samples++;
      if (point && previous) seconds += point.at - previous.at;
      previous = point;
      if (!point) continue;
      for (const key of keys) {
        const v = point.values[key];
        if (v !== null && v !== undefined && Number.isFinite(v)) {
          const n = ++counts[key];
          averages[key] = meanStep(averages[key], n, v);
        }
      }
    }
    const mean = (key: Key): number | null => (counts[key] && Number.isFinite(averages[key]) ? averages[key] : null);
    return { seconds, samples, means: {
      cpu: mean("cpu"), iowait: mean("iowait"), mem: mean("mem"), gpu: mean("gpu"), vram: mean("vram"),
      rx: mean("rx"), tx: mean("tx"), rd: mean("rd"), wr: mean("wr"),
    } };
  }

  charts(): Chart[] {
    const s = (key: Key, label: string, color: string): Series => ({
      label, color, values: [
        ...Array<null>(Math.max(0, MIN_SAMPLES - this.points.length)).fill(null),
        ...this.points.map((p) => p?.values[key] ?? null),
      ],
    });
    const net = [s("rx", "in", COLORS.trace), s("tx", "out", COLORS.trace2)];
    const disk = [s("rd", "read", COLORS.trace), s("wr", "write", COLORS.trace2)];
    return [
      { key: "cpu", max: 100, series: [s("cpu", "busy", COLORS.trace), s("iowait", "iowait", COLORS.trace2)] },
      { key: "mem", max: 100, series: [s("mem", "used", COLORS.trace)] },
      { key: "net", max: autoscale(net, NET_FLOOR_BPS), series: net },
      { key: "disk", max: autoscale(disk, DISK_FLOOR_BPS), series: disk },
      { key: "gpu", max: 100, series: [s("gpu", "busiest GPU", COLORS.trace), s("vram", "VRAM", COLORS.trace2)] },
    ];
  }
}

/** Hidden rows measure nothing, so the renderers skip the chart of a GPU that is not there. */
const instrument = (key: ChartKey, ...parts: HTMLElement[]): HTMLElement => {
  const row = el("div", { className: "scope-row" }, el("h4", { className: "scope-name" }, CHARTS[key]), el("span", { className: "scope-value", id: `v-${key}` }, na));
  row.dataset.chart = key;
  return el("section", { className: "instrument", "aria-label": CHARTS[key], hidden: key === "gpu" }, row, el("div", { className: "under" }, ...parts, el("dl", { className: "readings" })));
};

function table(id: string, name: string, columns: string[]): HTMLTableElement {
  return el("table", { className: "grid", id, "aria-label": name }, el("thead", {}, el("tr", {}, ...columns.map((c) => el("th", { scope: "col" }, c)))), el("tbody"));
}

/** Percent text for a meter value labeled in words (filesystem used): whole percent, or n/a when missing (never zero). */
export function pctText(v: number): string {
  if (!Number.isFinite(v)) return na;
  // `v * 100` is Infinity for a ratio past about 1.8e306 (malformed `df` figures): a large number stands in for it.
  const p = v * 100;
  return `${Math.round(Number.isFinite(p) ? p : v > 0 ? Number.MAX_SAFE_INTEGER : 0)}% full`;
}

/** Heights change in place, so the bars move instead of being drawn anew. */
function showCores(box: HTMLElement, cores: Metrics["corePct"]): void {
  if (box.children.length !== cores.length) {
    box.classList.toggle("many", cores.length > 16);
    box.replaceChildren(...cores.map((_, i) => el("div", { className: "core", role: "meter", "aria-label": `core ${i} CPU`, "aria-valuemin": "0", "aria-valuemax": "100" }, el("span", { className: "level" }), el("span", { className: "core-id" }, String(i)))));
  }
  cores.forEach((c, i) => {
    const core = defined(box.children[i] as HTMLElement | undefined);
    const known = finite(c) ? Math.min(100, Math.max(0, c)) : null;
    core.classList.toggle("missing", known === null);
    if (known === null) core.removeAttribute("aria-valuenow");
    else core.setAttribute("aria-valuenow", String(Math.round(known)));
    core.setAttribute("aria-valuetext", formatPct(known));
    core.style.setProperty("--level", ((known ?? 0) / 100).toFixed(2));
  });
}

/** Figures behind a bar share one width, so the bars above and below start in one line. */
const behindBar = (bar: HTMLElement, text: string): HTMLElement[] => [bar, el("span", { className: "num" }, text)];

function showReadings(list: HTMLElement, rows: Reading[]): void {
  list.replaceChildren(...rows.map(({ name, text, part, tone = "", kind = "" }) => {
    const value = dd(text);
    if (tone) value.classList.add(tone);
    if (part !== undefined) value.replaceChildren(...behindBar(share(part, `gauge ${tone}`), text));
    return el("div", { className: kind }, el("dt", {}, name), value);
  }));
}

/** Memory in use, then the part of the rest that holds cache and can be given back. */
function showMemory(bar: HTMLElement, m: Metrics): void {
  const used = pctOf(m.memUsedKiB, m.memTotalKiB);
  const cache = pctOf(m.memCachedKiB, m.memTotalKiB);
  const parts = [used, cache === null ? null : Math.min(cache, 100 - (used ?? 0))];
  parts.forEach((part, i) => {
    const fill = bar.children[i] as HTMLElement;
    fill.hidden = part === null; // the edge of a bar at nothing would read as a zero
    fill.style.width = `${(part ?? 0).toFixed(1)}%`;
  });
}

type Summary = ReturnType<TelemetryHistory["summary"]>;
export type TelemetryView = {
  /** Draws a sample with the averages of its history. */
  show(m: Metrics, summary: Summary): void;
  /** Takes the live values off the page, as they are no longer true. With `kept`, the averages of a stream that broke off, what it named stays, so the page keeps its place until the stream is back. */
  clear(kept?: Summary): void;
};

const NOTHING: Metrics = {
  uptimeS: Number.NaN, cpuPct: null, iowaitPct: null, memTotalKiB: null, memUsedKiB: null, memCachedKiB: null, swapUsedKiB: null, stealPct: null, tcpInUse: null, netRxBps: null, netTxBps: null, diskReadBps: null, diskWriteBps: null,
  load: [Number.NaN, Number.NaN, Number.NaN], procsRunning: null, procsTotal: null, corePct: [], ctxtPerS: null, ifaces: [], diskBusyPct: null, netBadPerS: null, oomKills: null, tcpRetransPerS: null, psi: {}, fs: [], top: [],
};
const NO_MEANS: Point["values"] = { cpu: null, iowait: null, mem: null, rx: null, tx: null, rd: null, wr: null, gpu: null, vram: null };

/** Builds the instruments in `scope`, whose canvas draws the charts, and the process table after the run. `endButton` makes the button that ends a process. */
export function mountTelemetry(scope: HTMLElement, endButton: (pid: number, started: number, comm: string) => HTMLElement): TelemetryView {
  const cores = el("div", { className: "cores", id: "cores", role: "group", "aria-label": "Load per core" });
  const memory = el("div", { className: "gauge memory", "aria-hidden": "true" }, el("span"), el("span", { className: "cache" }));
  scope.append(
    instrument("cpu", cores),
    instrument("mem", memory),
    instrument("net", table("ifaces", "Network interfaces", ["Interface", "In", "Out"])),
    instrument("disk", table("filesystems", "Filesystems", ["Mount", "Type", "Used", "Size"])),
    instrument("gpu"),
  );
  const processes = table("processes", "Busiest processes", ["PID", "Command", "CPU", "Mem", "Age", ""]);
  defined(processes.querySelector("th:last-child")).append(el("span", { className: "visually-hidden" }, "End"));
  defined(document.getElementById("run")).after(el("div", { className: "sheets" }, el("section", { className: "sheet", id: "busiest" }, el("h3", {}, "Busiest processes"), processes)));
  const averaged = el("p", { className: "hint", id: "telemetry-window" });
  document.getElementById("telemetry-state")?.after(averaged);
  const chartKeys = Object.keys(CHARTS) as ChartKey[];
  const partMap = Object.fromEntries(chartKeys.map((k) => [k, defined(scope.querySelector<HTMLElement>(`#v-${k}`))])) as Record<ChartKey, HTMLElement>;
  const listMap = Object.fromEntries(chartKeys.map((k) => [k, defined(partMap[k].closest(".instrument")?.querySelector<HTMLElement>(".readings"))])) as Record<ChartKey, HTMLElement>;
  const lastReadouts: Partial<Record<ChartKey, string>> = {};
  const lastReadings: Partial<Record<ChartKey, string>> = {};

  const gpu = defined(partMap.gpu.closest<HTMLElement>(".instrument"));
  let last = NOTHING;
  let lastFs: Metrics["fs"] | null = null;
  let lastIfaces: Metrics["ifaces"] | null = null;
  let lastTop: Metrics["top"] | null = null;
  const sameFs = (a: Metrics["fs"] | null, b: Metrics["fs"]) =>
    a !== null && a.length === b.length && a.every((x, i) => {
      const y = defined(b[i]);
      return x.mount === y.mount && x.type === y.type && Object.is(x.sizeKiB, y.sizeKiB) && Object.is(x.usedKiB, y.usedKiB);
    });
  const sameIfaces = (a: Metrics["ifaces"] | null, b: Metrics["ifaces"]) =>
    a !== null && a.length === b.length && a.every((x, i) => {
      const y = defined(b[i]);
      return x.name === y.name && Object.is(x.rxBps, y.rxBps) && Object.is(x.txBps, y.txBps);
    });
  const sameTop = (a: Metrics["top"] | null, b: Metrics["top"]) =>
    a !== null && a.length === b.length && a.every((x, i) => {
      const y = defined(b[i]);
      return x.pid === y.pid && x.started === y.started && Object.is(x.cpu, y.cpu) && Object.is(x.mem, y.mem) && Object.is(x.elapsedS, y.elapsedS) && x.comm === y.comm;
    });

  return {
    show(m, summary) {
      gpu.hidden = !hasGpu(m);
      last = m;
      draw(m, summary);
    },
    clear(kept) {
      if (!kept) {
        gpu.hidden = true;
        last = NOTHING;
      }
      draw({
        ...NOTHING,
        corePct: last.corePct.map(() => null),
        ifaces: last.ifaces.map((f) => ({ ...f, rxBps: null, txBps: null })),
        fs: last.fs.map((f) => ({ ...f, usedKiB: Number.NaN })),
      }, kept ?? { seconds: 0, samples: 0, means: NO_MEANS });
    },
  };

  function draw(m: Metrics, { seconds, samples, means }: Summary): void {
    const rOut = readouts(m);
    for (const key of chartKeys) {
      const values = rOut[key];
      const snap = values.map(([t, n]) => `${t}\x1f${n}`).join("\x1e");
      if (lastReadouts[key] !== snap) {
        lastReadouts[key] = snap;
        partMap[key].replaceChildren(...values.map(([text, name], i) => el("span", { className: `line-${i + 1} ${missing(text)}` }, ...valueUnit(text), ` ${name}`)));
      }
    }
    const rList = readings(m, means);
    for (const key of chartKeys) {
      const rows = rList[key];
      const snap = rows.map((r) => `${r.name}\x1f${r.text}\x1f${r.part ?? ""}\x1f${r.tone ?? ""}\x1f${r.kind ?? ""}`).join("\x1e");
      if (lastReadings[key] !== snap) {
        lastReadings[key] = snap;
        showReadings(listMap[key], rows);
      }
    }
    const avgText = samples ? `Averages over ${seconds < 60 ? `${Math.floor(seconds)}s` : duration(seconds)}, ${samples} sample${samples === 1 ? "" : "s"}` : "No samples yet";
    if (averaged.textContent !== avgText) averaged.textContent = avgText;
    showCores(cores, m.corePct);
    showMemory(memory, m);
    if (!sameFs(lastFs, m.fs)) {
      lastFs = m.fs.map((f) => ({ ...f }));
      fillRows("filesystems", m.fs.map((f) => {
        const ratio = f.sizeKiB ? f.usedKiB / f.sizeKiB : Number.NaN;
        const used = formatKiB(f.usedKiB);
        return el("tr", {},
          el("td", {}, f.mount),
          el("td", {}, f.type),
          el("td", { className: missing(used) }, meter(ratio, "gauge "), el("span", { className: "visually-hidden" }, `${pctText(ratio)} `), el("span", { className: "num" }, used)),
          num(formatKiB(f.sizeKiB)),
        );
      }));
    }
    if (!sameIfaces(lastIfaces, m.ifaces)) {
      lastIfaces = m.ifaces.map((f) => ({ ...f }));
      fillRows("ifaces", m.ifaces.map((f) => el("tr", {}, el("td", {}, f.name), num(formatBytes(f.rxBps, "/s")), num(formatBytes(f.txBps, "/s")))));
    }
    if (!sameTop(lastTop, m.top)) {
      lastTop = m.top.map((p) => ({ ...p }));
      const held = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      const row = held?.closest<HTMLTableRowElement>("#processes tr")?.sectionRowIndex;
      const busiest = Math.max(0, ...m.top.map((p) => (finite(p.cpu) ? p.cpu : 0)));
      // One count of decimals for a column, so that its points stand under each other.
      const digits = (key: "cpu" | "mem") => (m.top.some((p) => finite(p[key]) && !Number.isInteger(p[key])) ? 1 : 0);
      const [cpuDigits, memDigits] = [digits("cpu"), digits("mem")];
      fillRows("processes", m.top.map((p) => {
        const load = finite(p.cpu) ? `${p.cpu.toFixed(cpuDigits)}%` : na;
        const cpu = num(load);
        cpu.replaceChildren(...behindBar(share(busiest ? p.cpu / busiest : 0), load));
        return el("tr", {}, num(String(p.pid)), el("td", {}, p.comm), cpu, num(finite(p.mem) ? `${p.mem.toFixed(memDigits)}%` : na), num(duration(p.elapsedS)), el("td", {}, endButton(p.pid, p.started, p.comm)));
      }));
      refocus(held, processes);
      // Its process has ended: on to the one that took its place in the list.
      if (row !== undefined && document.activeElement === document.body) {
        const ends = processes.querySelectorAll<HTMLElement>("tbody button");
        (ends[Math.min(row, ends.length - 1)] ?? document.getElementById("machine-title"))?.focus({ preventScroll: true });
      }
    }
  }
}
