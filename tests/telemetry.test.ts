import { defined } from "../defined.ts";
import { expect, test } from "bun:test";
import { splitFrames } from "../src/frames.ts";
import { parseSample, toMetrics } from "../src/stats.ts";
import { markMissing, readouts, TelemetryHistory, type TelemetrySample } from "../web/telemetry.ts";
import { pctOf } from "../pct.ts";
import { HISTORY } from "../web/viz/model.ts";

const sample: TelemetrySample = {
  uptimeS: 10, cpuPct: 20, iowaitPct: null, memTotalKiB: 200, memUsedKiB: 100,
  netRxBps: 1024, netTxBps: 0, diskReadBps: null, diskWriteBps: 0, gpuPct: null,
  memCachedKiB: 40, swapUsedKiB: 0, stealPct: 1, tcpInUse: null,
};
const gpuText = (m: TelemetrySample): string => readouts(m).gpu.join("");
const health = { fs: [], psiMemory: null, oomKills: 0 };

test("history preserves zero, excludes missing readings and marks observation gaps", () => {
  const history = new TelemetryHistory();
  history.select("a");
  history.record(sample, health);
  history.record({ ...sample, uptimeS: 12, gpuPct: 0 }, health);
  expect(history.disconnect()).toBe(true);
  expect(history.disconnect()).toBe(false);
  expect(history.networkActivity()).toBeNull();
  history.record({ ...sample, uptimeS: 90, gpuPct: 60 }, health);
  history.select("b");
  expect(history.summary().samples).toBe(0);
  history.select("a");
  history.record({ ...sample, uptimeS: 100 }, health);
  expect(history.summary()).toMatchObject({ seconds: 2, samples: 4, means: { gpu: 30, mem: 50, rd: null, wr: 0 } });
  expect(history.charts().find((c) => c.key === "gpu")?.series[0]?.values.slice(-6)).toEqual([null, 0, null, 60, null, null]);
  expect(history.disconnect()).toBe(true);
});

test("only telemetry that was there can be lost", () => {
  const history = new TelemetryHistory();
  history.select("a");
  expect(history.disconnect()).toBe(false);
  history.record(sample, health);
  expect(history.disconnect()).toBe(true);
  history.select("a");
  expect(history.disconnect()).toBe(false); // opened again, and nothing has come yet
  expect(history.charts()[0]?.series[0]?.values.slice(-2)).toEqual([20, null]);
});

test("GB10 keeps utilization and temperature when VRAM is unavailable", () => {
  const [frame] = splitFrames("@@uptime\n10 10\n@@loadavg\n0 0 0 1/1\n@@gpu\n0, [N/A], [N/A], 50\n@@end\n").frames;
  const metrics = toMetrics(defined(parseSample(defined(frame), null, null)), null);
  expect(metrics).toMatchObject({
    gpuPct: 0, gpuMemoryUsedMiB: null, gpuMemoryTotalMiB: null, gpuTemperatureC: 50,
  });
  expect(gpuText(metrics)).toBe("0% busy · VRAM n/a · 50 °C");
  const history = new TelemetryHistory();
  history.select("gb10");
  history.record(metrics, health);
  expect(history.summary().means).toMatchObject({ gpu: 0, vram: null });
  const gpu = history.charts().find((chart) => chart.key === "gpu");
  expect(gpu?.series.map((series) => series.values.at(-1))).toEqual([0, null]);
});

test("history bounds chart slots and resets duration across a reboot", () => {
  const history = new TelemetryHistory();
  history.select("a");
  for (let i = 0; i <= HISTORY; i++) history.record({ ...sample, uptimeS: 10 + 2 * i }, health);
  expect(history.summary()).toMatchObject({ seconds: 2 * (HISTORY - 1), samples: HISTORY });
  history.record({ ...sample, uptimeS: 1 }, health);
  expect(history.summary()).toMatchObject({ seconds: 2 * (HISTORY - 3), samples: HISTORY - 1 });
});

test("health toasts fire once per ongoing condition and when OOM count increases", () => {
  const history = new TelemetryHistory();
  history.select("a");
  expect(history.record(sample, health)).toEqual([]);
  const stressed = { ...health, psiMemory: 12, oomKills: 1 };
  expect(history.record({ ...sample, uptimeS: 12 }, stressed)).toHaveLength(2);
  expect(history.record({ ...sample, uptimeS: 14 }, stressed)).toEqual([]);
  history.record({ ...sample, uptimeS: 16 }, { ...stressed, psiMemory: 0 });
  expect(history.record({ ...sample, uptimeS: 18 }, stressed)).toEqual(["memory pressure 12%"]);
  // A missing PSI read (null) between pressured samples is unknown, not a
  // clear: it does not re-toast the same incident (server twin: history.ts).
  expect(history.record({ ...sample, uptimeS: 20 }, { ...stressed, psiMemory: null })).toEqual([]);
  expect(history.record({ ...sample, uptimeS: 22 }, stressed)).toEqual([]);
  // A missing oom read (null) is unknown, not a reset either: the baseline
  // survives it (server twin: `MetricHistory.sample`), so a kill counted
  // across the gap still toasts.
  expect(history.record({ ...sample, uptimeS: 24 }, { ...stressed, oomKills: null })).toEqual([]);
  expect(history.record({ ...sample, uptimeS: 26 }, { ...stressed, oomKills: 2 })).toEqual([
    "the kernel killed a process for memory (2 since boot)",
  ]);
});
test("summary mean stays finite for opposite-signed extremes instead of overflowing to missing", () => {
  const history = new TelemetryHistory();
  history.select("a");
  history.record({ ...sample, cpuPct: 1e308 }, health);
  history.record({ ...sample, uptimeS: 12, cpuPct: -1e308 }, health);
  // True mean is 0; `(v - avg) / n` overflowed the difference to Infinity and
  // dropped the mean entirely. Dividing each sample first keeps it finite.
  expect(history.summary().means.cpu).toBe(0);
});

test("network activity reads missing for a non-finite or negative latest rate, never NaN", () => {
  const history = new TelemetryHistory();
  history.select("a");
  history.record({ ...sample, netRxBps: Number.NaN }, health);
  expect(history.networkActivity()).toBeNull();
  history.record({ ...sample, uptimeS: 12, netRxBps: -5, netTxBps: 10 }, health);
  expect(history.networkActivity()).toBeNull();
  history.record({ ...sample, uptimeS: 14, netRxBps: 1024, netTxBps: 0 }, health);
  expect(history.networkActivity()).toBe(1024 / 65536);
});

test("a non-finite memory total or VRAM reading is missing, never a false 0% share", () => {
  const history = new TelemetryHistory();
  history.select("a");
  // An infinite total made `(used / total) * 100` read a real 0% used; a non-finite used/total
  // pair made NaN/Infinity clamp to a charted 100. Missing telemetry stays missing end to end.
  history.record({ ...sample, memTotalKiB: Number.POSITIVE_INFINITY, gpuMemoryUsedMiB: Number.POSITIVE_INFINITY, gpuMemoryTotalMiB: Number.POSITIVE_INFINITY }, health);
  history.record({ ...sample, uptimeS: 12, memTotalKiB: Number.NaN, gpuMemoryUsedMiB: Number.NaN, gpuMemoryTotalMiB: 100 }, health);
  expect(history.summary().means).toMatchObject({ mem: null, vram: null });
  expect(history.charts().find((chart) => chart.key === "gpu")?.series.map((series) => series.values.at(-1))).toEqual([null, null]);
});

test("pctOf is the one percent rule: null for missing/non-finite operands, clamped to 0-100", () => {
  expect(pctOf(50, 100)).toBe(50);
  expect(pctOf(150, 100)).toBe(100);
  expect(pctOf(-50, 100)).toBe(0);
  expect(pctOf(null, 100)).toBeNull();
  expect(pctOf(50, null)).toBeNull();
  expect(pctOf(50, 0)).toBeNull();
  expect(pctOf(Number.NaN, 100)).toBeNull();
  expect(pctOf(50, Number.POSITIVE_INFINITY)).toBeNull();
  expect(pctOf(1e308, 1e308)).toBe(100);
  // A ratio past the float range is over-full, not missing: `(1e308 / 1) * 100` is Infinity.
  expect(pctOf(1e308, 1)).toBe(100);
  expect(pctOf(-1e308, 1)).toBe(0);
});

test("the GPU readout names non-finite readings n/a, and VRAM share clamps to the 0-100 axis", () => {
  expect(gpuText({ ...sample, gpuPct: Number.NaN, gpuTemperatureC: Number.POSITIVE_INFINITY })).toBe("n/a");
  expect(gpuText({ ...sample, gpuPct: Number.NaN, gpuTemperatureC: 50 })).toBe("n/a · VRAM n/a · 50 °C");
  const history = new TelemetryHistory();
  history.select("a");
  history.record({ ...sample, gpuMemoryUsedMiB: 150, gpuMemoryTotalMiB: 100 }, health);
  history.record({ ...sample, uptimeS: 12, gpuMemoryUsedMiB: -50, gpuMemoryTotalMiB: 100 }, health);
  // 150% and -50% clamp to 100 and 0, so the mean is 50, never outside the axis.
  expect(history.summary().means.vram).toBe(50);
});

test("VRAM read in bytes shows whole MiB", () => {
  // Two cards of one machine, as amdgpu's sysfs files report them.
  const [frame] = splitFrames("@@uptime\n10 10\n@@loadavg\n0 0 0 1/1\n@@gpu\nsysfs,10,3675631616,25753026560,53000\nsysfs,0,20963328,2147483648,58000\n@@end\n").frames;
  expect(gpuText(toMetrics(defined(parseSample(defined(frame), null, null)), null))).toBe("10% busy · VRAM 3525/26608 MiB · 58 °C");
});

test("readouts without a single number are marked missing, and unmarked once one arrives", () => {
  const readout = (textContent: string) => {
    const on = new Set<string>();
    return { textContent, on, classList: { toggle: (name: string, set: boolean) => (set ? on.add(name) : on.delete(name)) } };
  };
  const none = readout("n/a");
  const allMissing = readout("in n/a, out n/a, TCP n/a");
  const partial = readout("0% busy, n/a iowait");
  markMissing([none, allMissing, partial]);
  expect([none, allMissing, partial].map((r) => r.on.has("missing"))).toEqual([true, true, false]);
  none.textContent = "12% busy";
  markMissing([none]);
  expect(none.on.has("missing")).toBe(false);
});

test("each readout starts with the value of the first line, then that of the second", () => {
  const parts = readouts({ ...sample, gpuPct: 7, gpuMemoryUsedMiB: 1, gpuMemoryTotalMiB: 2 });
  expect(parts).toEqual({
    cpu: ["20% busy", ", n/a iowait", ", 1% steal"], mem: ["100 KiB of 200 KiB", "", ", cache 40 KiB, swap 0 B"],
    net: ["in 1.0 KiB/s", ", out 0 B/s", ", TCP n/a"], disk: ["read n/a", ", write 0 B/s"], gpu: ["7% busy", " · VRAM 1/2 MiB", " · n/a"],
  });
  // The text names the lines the chart draws, in the order it draws them. Memory draws one.
  const lines = Object.fromEntries(new TelemetryHistory().charts().map(({ key, series }) => [key, series.map(({ label }) => label)]));
  for (const key of ["cpu", "net", "disk"] as const) for (const [i, label] of defined(lines[key]).entries()) expect(parts[key][i]).toContain(label);
  expect(lines["mem"]).toHaveLength(1);
});
