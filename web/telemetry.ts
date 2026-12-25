import { defined } from "../defined.ts";
import { troubles, type Health } from "./alerts.ts";
import { autoscale, COLORS, HISTORY, type Chart, type Series } from "./viz/model.ts";
import { pctOf } from "../pct.ts";
import { meanStep } from "./mean.ts";
import { formatBytes, formatKiB, formatPct } from "./bytes.ts";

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

/** The current values beside each chart. The first is written in the color of the first line, the second in that of the second line, the rest is not drawn. */
export function readouts(m: TelemetrySample): Record<"cpu" | "mem" | "net" | "disk" | "gpu", string[]> {
  return {
    cpu: [`${formatPct(m.cpuPct)} busy`, `, ${formatPct(m.iowaitPct)} iowait`, `, ${formatPct(m.stealPct)} steal`],
    mem: [`${formatKiB(m.memUsedKiB)} of ${formatKiB(m.memTotalKiB)}`, "", `, cache ${formatKiB(m.memCachedKiB)}, swap ${formatKiB(m.swapUsedKiB)}`],
    net: [`in ${formatBytes(m.netRxBps, "/s")}`, `, out ${formatBytes(m.netTxBps, "/s")}`, `, TCP ${m.tcpInUse ?? "n/a"}`],
    disk: [`read ${formatBytes(m.diskReadBps, "/s")}`, `, write ${formatBytes(m.diskWriteBps, "/s")}`],
    gpu: gpuReadout(m),
  };
}

function gpuReadout(m: TelemetrySample): string[] {
  // Non-finite readings are missing, never literal "NaN%"/"Infinity °C" text: the
  // JSON wire can only carry finite numbers, but a nullish-only check let a
  // computed NaN (for example, an overflowing upstream average) through verbatim.
  const busy = m.gpuPct === null || m.gpuPct === undefined || !Number.isFinite(m.gpuPct) ? "n/a" : `${m.gpuPct.toFixed(0)}% busy`;
  const memory = m.gpuMemoryUsedMiB === null || m.gpuMemoryUsedMiB === undefined || m.gpuMemoryTotalMiB === null || m.gpuMemoryTotalMiB === undefined || !Number.isFinite(m.gpuMemoryUsedMiB) || !Number.isFinite(m.gpuMemoryTotalMiB) ? "n/a" : `${Math.round(m.gpuMemoryUsedMiB)}/${Math.round(m.gpuMemoryTotalMiB)} MiB`; // sysfs counts bytes
  const heat = m.gpuTemperatureC === null || m.gpuTemperatureC === undefined || !Number.isFinite(m.gpuTemperatureC) ? "n/a" : `${m.gpuTemperatureC} °C`;
  // No reading at all is one n/a, not three.
  return [busy, memory, heat].every((v) => v === "n/a") ? ["n/a"] : [busy, ` · VRAM ${memory}`, ` · ${heat}`];
}

type Point = { at: number; values: Record<"cpu" | "iowait" | "mem" | "rx" | "tx" | "rd" | "wr" | "gpu" | "vram", number | null> };
type Key = keyof Point["values"];

export class TelemetryHistory {
  private readonly sessions = new Map<string, (Point | null)[]>();
  private points: (Point | null)[] = [];
  private health = new Set<string>();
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
    // One percent rule (`pctOf`, root leaf): a non-finite or missing operand is missing, never a false 0%.
    const mem = pctOf(m.memUsedKiB, m.memTotalKiB);
    // A non-finite reading is missing, never a charted sample: `summary()` and
    // `networkActivity()` already skip/guard these, but `charts()` hands the raw
    // values to the renderers, which would have to guess. Null here keeps the
    // invariant at the store, like `mem`/`vram` below.
    const finite = (v: number | null | undefined): number | null => (v !== null && v !== undefined && Number.isFinite(v) ? v : null);
    const point = { at: m.uptimeS, values: {
      cpu: finite(m.cpuPct), iowait: finite(m.iowaitPct), mem, rx: finite(m.netRxBps), tx: finite(m.netTxBps),
      rd: finite(m.diskReadBps), wr: finite(m.diskWriteBps), gpu: finite(m.gpuPct),
      // Clamp like `mem` above: used past total (a stale/counter-reset read) or a
      // negative used reading must not chart as 150%/-50% VRAM on a 0-100 axis.
      vram: pctOf(m.gpuMemoryUsedMiB, m.gpuMemoryTotalMiB),
    } };
    if (last?.at === m.uptimeS) this.points[this.points.length - 1] = point;
    else this.append(point);

    const active = troubles(health, this.oomKills, this.health);
    const alerts = [...active].filter(([key]) => !this.health.has(key)).map(([, message]) => message);
    this.health = new Set(active.keys());
    // A null oom read is unknown, not a reset: keep the last count, like the
    // psi carry above and `MetricHistory.sample` (`src/history.ts`), so a kill
    // counted across a missing vmstat frame still toasts.
    if (health.oomKills !== null) this.oomKills = health.oomKills;
    return alerts;
  }

  networkActivity(): number | null {
    const values = this.points.at(-1)?.values;
    if (!values || values.rx === null || values.tx === null) return null;
    // A non-finite or negative rate names no activity (missing telemetry is null
    // end to end): one NaN rate must not poison the ratio to NaN, which the caller
    // reads as a pulse phase, and a negative must not cancel a positive leg.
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
    // One pass over the points accumulates every key's online mean alongside
    // seconds/samples: the per-key mean() loops below walked the same array nine
    // times per draw (drawScope runs on every telemetry frame).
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

/** Marks readouts that hold no number ("n/a", "in n/a, out n/a") so they are not painted as measurements. */
export function markMissing(values: Iterable<{ textContent: string | null; classList: { toggle(name: string, on: boolean): unknown } }>): void {
  for (const v of values) v.classList.toggle("missing", !/\d/.test(v.textContent ?? ""));
}

export function mountTelemetry(scope: HTMLElement): { show(m: TelemetrySample): void; history: HTMLElement } {
  const gpuRow = document.createElement("div");
  gpuRow.className = "scope-row";
  gpuRow.dataset.chart = "gpu";
  const name = document.createElement("span");
  name.className = "scope-name";
  name.textContent = "GPU";
  const gpu = document.createElement("span");
  gpu.className = "scope-value";
  gpu.textContent = "n/a";
  gpuRow.append(name, gpu);
  scope.append(gpuRow);
  // Readouts are written from several places: watch their text, not each writer.
  const mark = () => markMissing(scope.querySelectorAll<HTMLElement>(".scope-value"));
  new MutationObserver(mark).observe(scope, { childList: true, characterData: true, subtree: true });
  mark();
  const history = document.createElement("p");
  history.className = "hint";
  scope.after(history);
  const show = (m: TelemetrySample) => {
    for (const [chart, parts] of Object.entries(readouts(m))) {
      const value = scope.querySelector(`[data-chart="${chart}"] .scope-value`);
      value?.replaceChildren(...parts.map((text, i) => {
        const part = document.createElement("span");
        part.className = `line-${i + 1}`;
        part.textContent = text;
        return part;
      }));
    }
  };
  return { show, history };
}
