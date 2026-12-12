import { expect, test } from "bun:test";
import { TelemetryHistory, type TelemetrySample } from "../web/telemetry.ts";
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
