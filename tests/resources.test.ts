import { expect, test } from "bun:test";
import { formatRate, resourceSample, sortResources } from "../web/resources.ts";
import { parsePresets, PRESET_TEXT_FIELDS, savePreset, type PresetForm } from "../web/presets.ts";

test("resource measurements distinguish zero from missing and use the root filesystem", () => {
  expect(resourceSample({
    cpuPct: 0, gpuPct: null, memUsedKiB: 2, memTotalKiB: 4,
    diskReadBps: 0, diskWriteBps: 8192, netRxBps: null, netTxBps: -1,
    fs: [{ mount: "/tmp", usedKiB: 3, sizeKiB: 4 }, { mount: "/", usedKiB: 1, sizeKiB: 4 }],
  })).toEqual({ cpu: 0, gpu: null, memory: 50, disk: 25, read: 0, write: 8192, receive: null, send: null });
  const prefix = { name: "machine", machine: "running", ...resourceSample(null) };
  const workers = [{ ...prefix, id: "a", name: "worker-10" }, { ...prefix, id: "b", name: "worker-2" }];
  expect(sortResources(workers, "name", true).map((row) => row.id)).toEqual(["b", "a"]);
  const rows = [{ ...prefix, id: "a" }, { ...prefix, id: "b", cpu: 0 }, { ...prefix, id: "c", cpu: 42 }];
  expect(sortResources(rows, "cpu", true).map((row) => row.id)).toEqual(["b", "c", "a"]);
  expect(sortResources(rows, "cpu", false).map((row) => row.id)).toEqual(["c", "b", "a"]);
  for (const field of ["read", "write", "receive", "send"] as const) {
    const rates = [{ ...prefix, id: "a" }, { ...prefix, id: "b", [field]: 0 }, { ...prefix, id: "c", [field]: 32 }];
    expect(sortResources(rates, field, false).map((row) => row.id)).toEqual(["c", "b", "a"]);
  }
  // Non-finite measures are missing measures: last in both directions, like null.
  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    const rows2 = [{ ...prefix, id: "a", cpu: bad }, { ...prefix, id: "b", cpu: 0 }, { ...prefix, id: "c", cpu: 42 }, { ...prefix, id: "d" }];
    expect(sortResources(rows2, "cpu", true).map((row) => row.id)).toEqual(["b", "c", "a", "d"]);
    expect(sortResources(rows2, "cpu", false).map((row) => row.id)).toEqual(["c", "b", "a", "d"]);
  }
});

test("named fleet presets persist count and attach and read old stored forms", () => {
  const old = { ...Object.fromEntries(PRESET_TEXT_FIELDS.map((key) => [key, ""])), keep: false } as PresetForm;
  const current = { ...old, count: 6, attach: false };
  const presets = savePreset(savePreset([], "old", old), "fleet", current);
  expect(parsePresets(JSON.stringify(presets))).toEqual([{ name: "fleet", form: current }, { name: "old", form: old }]);
  expect(() => savePreset([], "bad", { ...old, count: 21 })).toThrow("Machine count");
});
test("rate formatting promotes a rounding overflow and reads non-finite as missing", () => {
  expect(formatRate(0)).toBe("0 B/s");
  // One promotion rule (web/bytes.ts, shared with app `bytes`): a B value that
  // would round to 1000+ promotes to KiB, so 1023.4 never reads "1023 B/s"
  // while the fleet panel reads "1.0 KiB" for the same count.
  expect(formatRate(999.4)).toBe("999 B/s");
  expect(formatRate(1023.4)).toBe("1.0 KiB/s");
  expect(formatRate(1023.96)).toBe("1.0 KiB/s");
  expect(formatRate(1023.999 * 1024)).toBe("1.0 MiB/s");
  expect(formatRate(1536)).toBe("1.5 KiB/s");
  expect(formatRate(null)).toBe("n/a");
  expect(formatRate(Number.NaN)).toBe("n/a");
  expect(formatRate(Number.POSITIVE_INFINITY)).toBe("n/a");
  expect(formatRate(-5)).toBe("n/a");
});
