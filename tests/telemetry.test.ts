import { defined } from "../defined.ts";
import { expect, test } from "bun:test";
import { splitFrames } from "../src/frames.ts";
import { parseSample, toMetrics } from "../src/stats.ts";
import { gpuReadout, TelemetryHistory, type TelemetrySample } from "../web/telemetry.ts";
import { HISTORY } from "../web/viz/model.ts";

const sample: TelemetrySample = {
  uptimeS: 10, cpuPct: 20, iowaitPct: null, memTotalKiB: 200, memUsedKiB: 100,
  netRxBps: 1024, netTxBps: 0, diskReadBps: null, diskWriteBps: 0, gpuPct: null,
};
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

test("GB10 keeps utilization and temperature when VRAM is unavailable", () => {
  const [frame] = splitFrames("@@uptime\n10 10\n@@loadavg\n0 0 0 1/1\n@@gpu\n0, [N/A], [N/A], 50\n@@end\n").frames;
  const metrics = toMetrics(defined(parseSample(defined(frame), null, null)), null);
  expect(metrics).toMatchObject({
    gpuPct: 0, gpuMemoryUsedMiB: null, gpuMemoryTotalMiB: null, gpuTemperatureC: 50,
  });
  expect(gpuReadout(metrics)).toBe("0% busy · VRAM n/a · 50 °C");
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
});
test("summary mean overflows to missing, never Infinity, for opposite-signed extremes", () => {
  const history = new TelemetryHistory();
  history.select("a");
  history.record({ ...sample, cpuPct: 1e308 }, health);
  history.record({ ...sample, uptimeS: 12, cpuPct: -1e308 }, health);
  expect(history.summary().means.cpu).toBeNull();
});
