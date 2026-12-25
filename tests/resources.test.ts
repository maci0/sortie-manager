import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, expect, test } from "bun:test";
import { formatRate, resourceSample, sampleMachine, sortResources } from "../web/resources.ts";
import { formatBytes, formatCount } from "../web/bytes.ts";
import { parsePresets, PRESET_TEXT_FIELDS, savePreset, type PresetForm } from "../web/presets.ts";
import { fakeTimers } from "./fixtures/fake-timers.ts";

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

test("resource row ties break in codepoint order, not the browser locale", () => {
  const prefix = { name: "machine", machine: "running", ...resourceSample(null) };
  // Equal measures tie-break on id; `localeCompare` orders the non-ASCII id
  // differently in en/de vs sv, so the rows would swap between browsers.
  const rows = [{ ...prefix, id: "\u00c4", cpu: 5 }, { ...prefix, id: "b", cpu: 5 }, { ...prefix, id: "a", cpu: 5 }];
  expect(sortResources(rows, "cpu", true).map((row) => row.id)).toEqual(["a", "b", "\u00c4"]);
  expect(sortResources(rows, "cpu", false).map((row) => row.id)).toEqual(["a", "b", "\u00c4"]);
  expect(readFileSync(join(import.meta.dir, "..", "web", "resources.ts"), "utf8")).not.toContain(".localeCompare(");
  expect(readFileSync(join(import.meta.dir, "..", "web", "presets.ts"), "utf8")).not.toContain(".localeCompare(");
});

test("named fleet presets persist count and attach and read old stored forms", () => {
  const old = { ...Object.fromEntries(PRESET_TEXT_FIELDS.map((key) => [key, ""])), keep: false } as PresetForm;
  const current = { ...old, count: 6, attach: false };
  const presets = savePreset(savePreset([], "old", old), "fleet", current);
  expect(parsePresets(JSON.stringify(presets))).toEqual([{ name: "fleet", form: current }, { name: "old", form: old }]);
  expect(() => savePreset([], "bad", { ...old, count: 21 })).toThrow("Machine count");
});

// `sampleMachine` reads /ws/stats for the resources dialog and the profile panels. Only WebSocket and location are
// fakes here: the tests send it frames as the server does.
type Listener = (event: { data?: unknown; reason?: string }) => void;
class FakeSocket {
  static last: FakeSocket | undefined;
  readonly url: string;
  closed = false;
  private readonly listeners = new Map<string, Set<Listener>>();
  constructor(url: string) {
    this.url = url;
    FakeSocket.last = this;
  }
  addEventListener(type: string, fn: Listener): void {
    const set = this.listeners.get(type) ?? new Set<Listener>();
    set.add(fn);
    this.listeners.set(type, set);
  }
  removeEventListener(type: string, fn: Listener): void {
    this.listeners.get(type)?.delete(fn);
  }
  close(): void {
    this.closed = true;
  }
  emit(type: string, data?: unknown, reason = ""): void {
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn({ data, reason });
  }
}
const fakeGlobals = globalThis as { WebSocket?: unknown; location?: unknown };
const prevSocket = fakeGlobals.WebSocket;
const prevLocation = fakeGlobals.location;
fakeGlobals.WebSocket = FakeSocket;
fakeGlobals.location = { origin: "http://127.0.0.1:7777" };
afterAll(() => {
  if (prevSocket === undefined) delete fakeGlobals.WebSocket;
  else fakeGlobals.WebSocket = prevSocket;
  if (prevLocation === undefined) delete fakeGlobals.location;
  else fakeGlobals.location = prevLocation;
});
const frame = (m: unknown) => JSON.stringify({ t: "m", m });
const noAbort = () => new AbortController().signal;

test("sampleMachine is done with the first complete frame, and works out the share of the VRAM", async () => {
  const done = sampleMachine("20261211-122115", 5_000, noAbort(), true);
  const sock = FakeSocket.last;
  if (!sock) throw new Error("sampleMachine opened no socket");
  expect(sock.url).toBe("ws://127.0.0.1:7777/ws/stats?id=20261211-122115&summary=watch");
  sock.emit("message", frame({ cpuPct: 40, diskReadBps: 1, diskWriteBps: 2, netRxBps: 3, netTxBps: 4, gpuMemoryUsedMiB: 8, gpuMemoryTotalMiB: 16, gpuTemperatureC: 55 }));
  expect(await done).toEqual({ cpu: 40, gpu: null, memory: null, disk: null, read: 1, write: 2, receive: 3, send: 4, vram: 50, temperature: 55 });
  expect(sock.closed).toBe(true);
});

test("sampleMachine gives a silent stream up after its window, by the injected timers", async () => {
  const fake = fakeTimers();
  let outcome = "pending";
  const done = sampleMachine("20261211-122115", 30_000, noAbort(), false, fake).then(
    () => { outcome = "resolved"; },
    (e: unknown) => { outcome = e instanceof Error ? e.message : String(e); },
  );
  fake.advance(29_999);
  await Promise.resolve();
  expect(outcome).toBe("pending");
  fake.advance(1);
  await done;
  expect(outcome).toContain("timed out after 30000 ms");
});

test("sampleMachine takes VRAM figures that make no share as missing", async () => {
  // JSON.parse reads `1e999` as Infinity, which JSON.stringify would write as null. 8 of Infinity would be a share
  // of 0, and Infinity of Infinity a NaN that spoils every average of the fleet.
  const raw = (cpu: number, used: string, total: string) =>
    `{"t":"m","m":{"cpuPct":${cpu},"gpuMemoryUsedMiB":${used},"gpuMemoryTotalMiB":${total},"gpuTemperatureC":1e999}}`;
  for (const [label, used, total] of [
    ["8/Infinity", "8", "1e999"],
    ["Infinity/Infinity", "1e999", "1e999"],
    ["used>total", "24", "16"],
    ["negative used", "-8", "16"],
    ["zero total", "8", "0"],
  ] as const) {
    const done = sampleMachine("m", 5_000, noAbort());
    FakeSocket.last?.emit("message", raw(1, used, total));
    FakeSocket.last?.emit("message", raw(2, used, total));
    const settled = await done;
    expect(settled.vram, label).toBeUndefined();
    expect(settled.cpu, label).toBe(2);
    expect(settled.temperature, label).toBeUndefined();
  }
});

test("sampleMachine reads a huge VRAM that is full as 100%", async () => {
  // The ratio is taken first: `100 * used` is Infinity at 1e308.
  const done = sampleMachine("m", 5_000, noAbort());
  const raw = `{"t":"m","m":{"cpuPct":1,"gpuMemoryUsedMiB":1e308,"gpuMemoryTotalMiB":1e308,"gpuTemperatureC":40}}`;
  FakeSocket.last?.emit("message", raw);
  FakeSocket.last?.emit("message", raw);
  const settled = await done;
  expect(settled.vram).toBe(100);
});

test("sampleMachine skips a malformed frame, and ends with what it has when the stream goes down or is aborted", async () => {
  // With no sample yet, `down` rejects with the reason of the server: an empty sample would show as `n/a`, like a
  // machine that has no telemetry.
  const down = sampleMachine("m", 5_000, noAbort());
  FakeSocket.last?.emit("message", "not json");
  FakeSocket.last?.emit("message", JSON.stringify({ t: "down", message: "cannot run sortie ssh m", retryMs: 5000 }));
  await expect(down).rejects.toThrow("stats stream for m down: cannot run sortie ssh m");
  expect(FakeSocket.last?.closed).toBe(true);

  // After a sample, `down` keeps it, as a timeout does.
  const downLate = sampleMachine("m", 5_000, noAbort());
  FakeSocket.last?.emit("message", frame({ cpuPct: 9 }));
  FakeSocket.last?.emit("message", JSON.stringify({ t: "down", message: "telemetry stream exited 1" }));
  expect((await downLate).cpu).toBe(9);

  const ctl = new AbortController();
  const aborted = sampleMachine("m", 5_000, ctl.signal);
  FakeSocket.last?.emit("message", frame({ cpuPct: 7 }));
  ctl.abort();
  expect((await aborted).cpu).toBe(7);
  expect(FakeSocket.last?.closed).toBe(true);

  // Aborted before it began: no socket, and a sample in which all is missing.
  FakeSocket.last = undefined;
  expect(await sampleMachine("m", 5_000, ctl.signal)).toEqual(resourceSample(null));
  expect(FakeSocket.last).toBeUndefined();
});

test("sampleMachine rejects when its window ends without a sample", async () => {
  // The callers show it as a failed sample. An empty one would show as `n/a`.
  const timedOut = sampleMachine("m", 20, noAbort());
  await expect(timedOut).rejects.toThrow("stats stream for m timed out after 20 ms with no sample");
  expect(FakeSocket.last?.closed).toBe(true);

  // One incomplete frame in hand is the answer.
  const partial = sampleMachine("m", 20, noAbort());
  FakeSocket.last?.emit("message", frame({ cpuPct: 3 }));
  expect((await partial).cpu).toBe(3);
});

test("sampleMachine rejects a stream that closes before a sample, with the reason of the server", async () => {
  // At the stream cap the server accepts the upgrade, then closes with 1011: that must not read as n/a.
  const capped = sampleMachine("m", 5_000, noAbort());
  FakeSocket.last?.emit("open");
  FakeSocket.last?.emit("close", undefined, "too many live streams");
  await expect(capped).rejects.toThrow("stats stream for m closed before a sample: too many live streams");

  // A connection lost after opening reports an error first; the close still names it.
  const dropped = sampleMachine("m", 5_000, noAbort());
  FakeSocket.last?.emit("open");
  FakeSocket.last?.emit("error");
  FakeSocket.last?.emit("close");
  await expect(dropped).rejects.toThrow("stats stream for m closed before a sample");

  const unopened = sampleMachine("m", 5_000, noAbort());
  FakeSocket.last?.emit("error");
  FakeSocket.last?.emit("close");
  await expect(unopened).rejects.toThrow("stats stream for m closed before opening");

  // One frame in hand stays the answer, and a cancelled scan settles without an error.
  const partial = sampleMachine("m", 5_000, noAbort());
  FakeSocket.last?.emit("open");
  FakeSocket.last?.emit("message", frame({ cpuPct: 4 }));
  FakeSocket.last?.emit("close");
  expect((await partial).cpu).toBe(4);
});

test("formatBytes takes the next unit where a figure would round past its own, up to EiB", () => {
  expect(formatBytes(null)).toBe("n/a");
  expect(formatBytes(Number.NaN)).toBe("n/a");
  expect(formatBytes(Number.POSITIVE_INFINITY)).toBe("n/a");
  expect(formatBytes(0)).toBe("0 B");
  expect(formatBytes(999.4)).toBe("999 B");
  expect(formatBytes(999.5)).toBe("1.0 KiB"); // rounds to 1000+ in B: promote, never "1000 B"
  expect(formatBytes(1048575)).toBe("1.0 MiB"); // 1024 KiB by rounding: promote at KiB too
  expect(formatBytes(1023.9 * 1024 ** 4)).toBe("1.0 PiB");
  expect(formatBytes(1023.9 * 1024 ** 5)).toBe("1.0 EiB");
  // Past EiB there is no unit: the figure stays in EiB, without a decimal.
  expect(formatBytes(1023.9 * 1024 ** 6)).toBe("1024 EiB");
  expect(formatBytes(-5)).toBe("-5 B"); // `formatRate` refuses a negative figure before it gets here
  expect(formatBytes(-1536)).toBe("-1.5 KiB");
  expect(formatBytes(-1023.9)).toBe("-1.0 KiB");
  // What rounds to zero has no sign.
  expect(formatBytes(-0)).toBe("0 B");
  expect(formatBytes(-0.04)).toBe("0 B");
  expect(formatBytes(-0.04, "", 1)).toBe("0.0 KiB");
  expect(formatBytes(1536, "/s")).toBe("1.5 KiB/s");
  // A figure in KiB starts there, so that no huge counter is multiplied by 1024 first.
  expect(formatBytes(1, "", 1)).toBe("1.0 KiB");
  expect(formatBytes(1023.9, "", 1)).toBe("1.0 MiB");
  expect(formatBytes(1048575, "", 1)).toBe("1.0 GiB");
  // A start outside the units is held to the nearest, and a fraction starts at B.
  expect(formatBytes(1, "", 99)).toBe("1.0 EiB");
  expect(formatBytes(1, "", -1)).toBe("1 B");
  expect(formatBytes(1, "", 1.5)).toBe("1 B");
});

test("formatCount takes the next of k, M, B and T where a figure would round past its own", () => {
  expect(formatCount(Number.NaN)).toBe("n/a");
  expect(formatCount(Number.POSITIVE_INFINITY)).toBe("n/a");
  expect(formatCount(0)).toBe("0");
  expect(formatCount(999)).toBe("999");
  expect(formatCount(999.9)).toBe("1.0k");
  expect(formatCount(1500)).toBe("1.5k");
  expect(formatCount(999999)).toBe("1.0M");
  expect(formatCount(1500000)).toBe("1.5M");
  expect(formatCount(999949999)).toBe("999.9M");
  expect(formatCount(999950000)).toBe("1.0B");
  expect(formatCount(999999999)).toBe("1.0B");
  expect(formatCount(2500000000)).toBe("2.5B");
  expect(formatCount(999950000000)).toBe("1.0T");
  expect(formatCount(Number.MAX_SAFE_INTEGER)).toBe("9007.2T");
  expect(formatCount(-999999999)).toBe("-1.0B");
  // What rounds to zero has no sign, as in `formatBytes`.
  expect(formatCount(-0)).toBe("0");
  expect(formatCount(-0.4)).toBe("0");
});

test("formatRate follows formatBytes, and a negative rate is missing", () => {
  expect(formatRate(0)).toBe("0 B/s");
  expect(formatRate(999.4)).toBe("999 B/s");
  expect(formatRate(1023.4)).toBe("1.0 KiB/s");
  expect(formatRate(1023.96)).toBe("1.0 KiB/s");
  expect(formatRate(1023.999 * 1024)).toBe("1.0 MiB/s");
  expect(formatRate(1536)).toBe("1.5 KiB/s");
  expect(formatRate(null)).toBe("n/a");
  expect(formatRate(Number.NaN)).toBe("n/a");
  expect(formatRate(Number.POSITIVE_INFINITY)).toBe("n/a");
  expect(formatRate(-5)).toBe("n/a");
  // The dialog dims exactly these cells; a real 0 ("0.0%", "0 B/s") keeps the reading colour.
  expect(readFileSync("web/resources.ts", "utf8")).toContain('className: text === "n/a" ? "missing" : ""');
});
