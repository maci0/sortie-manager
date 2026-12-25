import { defined } from "../defined.ts";
import { expect, test } from "bun:test";
import { splitFrames } from "../src/frames.ts";
import { parseSample, toMetrics } from "../src/stats.ts";
import { hasGpu, readings, readouts, TelemetryHistory, type Metrics, type TelemetrySample } from "../web/telemetry.ts";
import { valueUnit } from "../web/dom.ts";
import { pctOf } from "../pct.ts";
import { HISTORY } from "../web/viz/model.ts";

const sample: TelemetrySample = {
  uptimeS: 10, cpuPct: 20, iowaitPct: null, memTotalKiB: 200, memUsedKiB: 100,
  netRxBps: 1024, netTxBps: 0, diskReadBps: null, diskWriteBps: 0, gpuPct: null,
  memCachedKiB: 40, swapUsedKiB: 0, stealPct: 1, tcpInUse: null,
};
const gpuText = (m: TelemetrySample): string => readouts(m).gpu.map((part) => part.join(" ")).join(", ");
const full: Metrics = {
  ...sample, load: [1, 2.5, 3], procsRunning: 2, procsTotal: 9, corePct: [10, null], ctxtPerS: 20_999.6, ifaces: [], diskBusyPct: 18,
  netBadPerS: 0, oomKills: 0, tcpRetransPerS: null, psi: { cpu: 10.77, memory: 9.9, io: null }, fs: [], top: [],
};
const reading = (m: Metrics, key: "cpu" | "mem" | "net" | "disk" | "gpu", name: string) => defined(readings(m, new TelemetryHistory().summary().means)[key].find((r) => r.name === name));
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
  expect(gpuText(metrics)).toBe("0% busy, n/a VRAM");
  expect(reading(metrics, "gpu", "Temperature").text).toBe("50 °C");
  expect(hasGpu(metrics)).toBe(true);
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

test("a condition of a machine is told once while it lasts, and a kill for memory each time the count rises", () => {
  const history = new TelemetryHistory();
  history.select("a");
  expect(history.record(sample, health)).toEqual([]);
  const stressed = { ...health, psiMemory: 12, oomKills: 1 };
  expect(history.record({ ...sample, uptimeS: 12 }, stressed)).toHaveLength(2);
  expect(history.record({ ...sample, uptimeS: 14 }, stressed)).toEqual([]);
  history.record({ ...sample, uptimeS: 16 }, { ...stressed, psiMemory: 0 });
  expect(history.record({ ...sample, uptimeS: 18 }, stressed)).toEqual(["memory pressure 12%"]);
  // A reading that is missing between two under pressure does not end the condition. `MetricHistory` in
  // src/history.ts follows the same rule.
  expect(history.record({ ...sample, uptimeS: 20 }, { ...stressed, psiMemory: null })).toEqual([]);
  expect(history.record({ ...sample, uptimeS: 22 }, stressed)).toEqual([]);
  // Nor does a missing count of kills start the count again: a kill during the gap is told after it.
  expect(history.record({ ...sample, uptimeS: 24 }, { ...stressed, oomKills: null })).toEqual([]);
  expect(history.record({ ...sample, uptimeS: 26 }, { ...stressed, oomKills: 2 })).toEqual([
    "the kernel killed a process to free memory, 2 since boot",
  ]);
});

test("the mean of two extremes with opposite signs is finite", () => {
  const history = new TelemetryHistory();
  history.select("a");
  history.record({ ...sample, cpuPct: 1e308 }, health);
  history.record({ ...sample, uptimeS: 12, cpuPct: -1e308 }, health);
  // Each sample is divided before the difference is taken: `v - avg` is Infinity here.
  expect(history.summary().means.cpu).toBe(0);
});

test("there is no network activity while the latest rate is negative or no number", () => {
  const history = new TelemetryHistory();
  history.select("a");
  history.record({ ...sample, netRxBps: Number.NaN }, health);
  expect(history.networkActivity()).toBeNull();
  history.record({ ...sample, uptimeS: 12, netRxBps: -5, netTxBps: 10 }, health);
  expect(history.networkActivity()).toBeNull();
  history.record({ ...sample, uptimeS: 14, netRxBps: 1024, netTxBps: 0 }, health);
  expect(history.networkActivity()).toBe(1024 / 65536);
});

test("a memory total or a VRAM reading that is no finite number is missing", () => {
  const history = new TelemetryHistory();
  history.select("a");
  // An infinite total would give a share of 0%, and Infinity held to the scale one of 100%.
  history.record({ ...sample, memTotalKiB: Number.POSITIVE_INFINITY, gpuMemoryUsedMiB: Number.POSITIVE_INFINITY, gpuMemoryTotalMiB: Number.POSITIVE_INFINITY }, health);
  history.record({ ...sample, uptimeS: 12, memTotalKiB: Number.NaN, gpuMemoryUsedMiB: Number.NaN, gpuMemoryTotalMiB: 100 }, health);
  expect(history.summary().means).toMatchObject({ mem: null, vram: null });
  expect(history.charts().find((chart) => chart.key === "gpu")?.series.map((series) => series.values.at(-1))).toEqual([null, null]);
});

test("pctOf keeps a share between 0 and 100, and has none for a missing or infinite figure", () => {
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

test("the GPU readout shows n/a for what is no finite number, and keeps the share of the VRAM on the axis", () => {
  expect(gpuText({ ...sample, gpuPct: Number.NaN })).toBe("n/a busy, n/a VRAM");
  expect(reading({ ...full, gpuTemperatureC: Number.POSITIVE_INFINITY }, "gpu", "Temperature").text).toBe("n/a");
  // No finite reading is no GPU: its chart stays away. One reading, a cold 0% too, shows it.
  expect(hasGpu({ ...sample, gpuPct: Number.NaN, gpuTemperatureC: Number.POSITIVE_INFINITY })).toBe(false);
  expect(hasGpu({ ...sample, gpuPct: 0 })).toBe(true);
  const history = new TelemetryHistory();
  history.select("a");
  history.record({ ...sample, gpuMemoryUsedMiB: 150, gpuMemoryTotalMiB: 100 }, health);
  history.record({ ...sample, uptimeS: 12, gpuMemoryUsedMiB: -50, gpuMemoryTotalMiB: 100 }, health);
  // 150% and -50% clamp to 100 and 0, so the mean is 50, never outside the axis.
  expect(history.summary().means.vram).toBe(50);
});

test("VRAM read in bytes keeps the units of memory", () => {
  // Two cards of one machine, as amdgpu's sysfs files report them.
  const [frame] = splitFrames("@@uptime\n10 10\n@@loadavg\n0 0 0 1/1\n@@gpu\nsysfs,10,3675631616,25753026560,53000\nsysfs,0,20963328,2147483648,58000\n@@end\n").frames;
  expect(gpuText(toMetrics(defined(parseSample(defined(frame), null, null)), null))).toBe("10% busy, 3.4 GiB of 26 GiB VRAM");
});

test("a reading splits into its number and unit; what is no reading stays whole", () => {
  type Made = { tag: string; kids: unknown[]; append(...kids: unknown[]): void };
  const had = Object.getOwnPropertyDescriptor(globalThis, "document");
  Object.defineProperty(globalThis, "document", { configurable: true, value: { createElement: (tag: string): Made => ({ tag, kids: [], append(...kids) { this.kids.push(...kids); } }) } });
  const split = (text: string) => (valueUnit(text) as unknown as (Made | string)[]).map((part) => (typeof part === "string" ? part : `${part.tag}:${part.kids.join("")}`));
  try {
    expect(split("18 GiB")).toEqual(["b:18", " ", "span:GiB"]);
    expect(split("74%")).toEqual(["b:74", "", "span:%"]);
    expect(split("1.1M")).toEqual(["b:1.1M"]);
    expect(split("125 tok/s")).toEqual(["b:125", " ", "span:tok/s"]);
    for (const text of ["n/a", "2h 0m", "+3 / -4"]) expect(split(text), text).toEqual([text]);
  } finally {
    if (had) Object.defineProperty(globalThis, "document", had);
    else Reflect.deleteProperty(globalThis, "document");
  }
});

test("a reading under a chart carries a meter only for a known share of a real maximum", () => {
  expect(reading(full, "cpu", "Pressure, 10 s")).toMatchObject({ text: "10.77%", part: 10.77 / 100, tone: "" });
  expect(reading(full, "disk", "Pressure, 10 s")).toEqual({ name: "Pressure, 10 s", text: "n/a" });
  expect(reading(full, "disk", "Busy")).toMatchObject({ text: "18%", part: 0.18 });
  expect(reading({ ...full, diskBusyPct: null }, "disk", "Busy")).toEqual({ name: "Busy", text: "n/a" });
  expect(reading(full, "cpu", "Load average").text).toBe("1m\u00a01.00, 5m\u00a02.50, 15m\u00a03.00");
  expect(reading({ ...full, load: [1, Number.NaN, 3] }, "cpu", "Load average").text).toBe("1m\u00a01.00, 5m\u00a0n/a, 15m\u00a03.00");
  // Zero is a measurement, missing is not: neither may pass for the other.
  expect(reading(full, "net", "Errors and drops")).toMatchObject({ text: "0/s", tone: "" });
  expect(reading(full, "net", "TCP retransmits").text).toBe("n/a");
  expect(reading(full, "mem", "OOM kills since boot")).toMatchObject({ text: "0", tone: "" });
  expect(reading({ ...full, memUsedKiB: null }, "mem", "Available").text).toBe("n/a");
});

test("what is wrong turns amber beside its number: memory pressure from 10%, drops and kills from the first", () => {
  expect(reading(full, "mem", "Pressure, 10 s").tone).toBe("");
  expect(reading({ ...full, psi: { memory: 10 } }, "mem", "Pressure, 10 s").tone).toBe("caution");
  expect(reading({ ...full, psi: { cpu: 90 } }, "cpu", "Pressure, 10 s").tone).toBe(""); // a busy machine, not a broken one
  expect(reading({ ...full, oomKills: 1 }, "mem", "OOM kills since boot").tone).toBe("caution");
  expect(reading({ ...full, netBadPerS: 0.4 }, "net", "Errors and drops")).toMatchObject({ text: "<1/s", tone: "caution" });
});

test("a condition stands with its first words until it ends or another machine is opened", () => {
  const history = new TelemetryHistory();
  const disk = (used: number) => [{ mount: "/", type: "ext4", sizeKiB: 100, usedKiB: used }];
  history.select("a");
  expect(history.standing()).toEqual([]);
  const alerts = history.record(sample, { ...health, fs: disk(94) });
  expect(alerts).toHaveLength(1);
  expect(history.standing()).toEqual(alerts);
  expect(history.record({ ...sample, uptimeS: 12 }, { ...health, fs: disk(94) })).toEqual([]); // told once
  expect(history.standing()).toHaveLength(1); // and still true
  history.record({ ...sample, uptimeS: 14 }, { ...health, fs: disk(40) });
  expect(history.standing()).toEqual([]);
  history.record({ ...sample, uptimeS: 16 }, { ...health, fs: disk(94) });
  history.select("b");
  expect(history.standing()).toEqual([]);
});

test("a process killed for memory is a toast and a count, not a condition that lasts", () => {
  const history = new TelemetryHistory();
  history.select("a");
  history.record(sample, { ...health, oomKills: 0 });
  expect(history.record({ ...sample, uptimeS: 12 }, { ...health, oomKills: 1 })).toHaveLength(1);
  expect(history.standing()).toEqual([]);
});

test("each readout starts with the value of the first line, then that of the second", () => {
  const parts = readouts({ ...sample, gpuPct: 7, gpuMemoryUsedMiB: 1, gpuMemoryTotalMiB: 2 });
  expect(parts).toEqual({
    cpu: [["20%", "busy"], ["n/a", "iowait"]], mem: [["100 KiB", "of 200 KiB"]],
    net: [["1.0 KiB/s", "in"], ["0 B/s", "out"]], disk: [["n/a", "read"], ["0 B/s", "write"]], gpu: [["7%", "busy"], ["1.0 MiB", "of 2.0 MiB VRAM"]],
  });
  expect([reading(full, "cpu", "Steal").text, reading(full, "mem", "Cache").text, reading(full, "mem", "Swap used").text, reading(full, "net", "TCP connections").text]).toEqual(["1%", "40 KiB", "0 B", "n/a"]);
  // The text names the lines the chart draws, in the order it draws them. Memory draws one.
  const lines = Object.fromEntries(new TelemetryHistory().charts().map(({ key, series }) => [key, series.map(({ label }) => label)]));
  for (const key of ["cpu", "net", "disk"] as const) for (const [i, label] of defined(lines[key]).entries()) expect(defined(parts[key][i])[1]).toBe(label);
  expect(lines["mem"]).toHaveLength(1);
});

test("pctText treats missing or zero-size filesystem ratios as n/a consistently with meter", async () => {
  const { pctText } = await import("../web/telemetry.ts");
  const { readFileSync } = await import("node:fs");
  expect(pctText(Number.NaN)).toBe("n/a");
  expect(pctText(Number.POSITIVE_INFINITY)).toBe("n/a");
  const src = readFileSync("web/telemetry.ts", "utf8");
  expect(src).toContain("const ratio = f.sizeKiB ? f.usedKiB / f.sizeKiB : Number.NaN;");
  expect(src).toContain("meter(ratio, \"gauge \")");
  expect(src).toContain("pctText(ratio)");
});
