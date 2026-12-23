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

// sampleMachine is the /ws/stats consumer behind the resources dialog and the
// profile panels: it had no direct test, so its VRAM/temperature derivations
// (and the whole-frame early finish) could change behind resourceSample's
// tests. Run the real export with only WebSocket/location faked (the
// distro.test.ts pattern): emit real wire frames, assert the settled snapshot.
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

test("sampleMachine settles on a complete first frame, names the watch mode, and derives VRAM/temperature", async () => {
  const done = sampleMachine("20261211-122115", 5_000, noAbort(), true);
  const sock = FakeSocket.last;
  if (!sock) throw new Error("sampleMachine opened no socket");
  expect(sock.url).toBe("ws://127.0.0.1:7777/ws/stats?id=20261211-122115&summary=watch");
  sock.emit("message", frame({ cpuPct: 40, diskReadBps: 1, diskWriteBps: 2, netRxBps: 3, netTxBps: 4, gpuMemoryUsedMiB: 8, gpuMemoryTotalMiB: 16, gpuTemperatureC: 55 }));
  expect(await done).toEqual({ cpu: 40, gpu: null, memory: null, disk: null, read: 1, write: 2, receive: 3, send: 4, vram: 50, temperature: 55 });
  expect(sock.closed).toBe(true);
});

test("sampleMachine expires a silent stream off the injected timer queue, not real time", async () => {
  // A seeded replay advances the simulated queue to expire the window; the real
  // clock must not settle it first (a bare setTimeout would wait the full 30 s).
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

test("sampleMachine reads non-finite or out-of-range VRAM as missing, never a false 0% or over-100% share", async () => {
  // Non-finite wire numbers arrive as JSON text `1e999`, which JSON.parse reads
  // as Infinity (JSON.stringify would emit null and test nothing). Regression
  // pin: `used=8, total=Infinity` satisfies `used <= total` and 100*8/Infinity
  // is a finite 0 — before the finite guard it settled as vram 0 ("0% VRAM")
  // instead of missing, unlike every sibling share; Infinity/Infinity settled
  // as NaN, which profile-views then sums into every fleet average.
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

test("sampleMachine reads a fully-used huge VRAM share as 100, not Infinity", async () => {
  // Regression pin: `100 * used / total` evaluates left-to-right, so used = total = 1e308
  // formed Infinity before dividing and settled vram as Infinity ("Infinity%"); ratio-first
  // (the disk/memory shares above) reads the same full GPU as 100.
  const done = sampleMachine("m", 5_000, noAbort());
  const raw = `{"t":"m","m":{"cpuPct":1,"gpuMemoryUsedMiB":1e308,"gpuMemoryTotalMiB":1e308,"gpuTemperatureC":40}}`;
  FakeSocket.last?.emit("message", raw);
  FakeSocket.last?.emit("message", raw);
  const settled = await done;
  expect(settled.vram).toBe(100);
});

test("sampleMachine ignores malformed frames until the window, and down/abort settle with the last good sample", async () => {
  // A `down` before any sample rejects naming the server's cause: resolving
  // the empty snapshot read as a machine with no telemetry (silent n/a),
  // discarding the spawn/stall/cap reason the collector sent.
  const down = sampleMachine("m", 5_000, noAbort());
  FakeSocket.last?.emit("message", "not json");
  FakeSocket.last?.emit("message", JSON.stringify({ t: "down", message: "cannot run sortie ssh m", retryMs: 5000 }));
  await expect(down).rejects.toThrow("stats stream for m down: cannot run sortie ssh m");
  expect(FakeSocket.last?.closed).toBe(true);

  // A `down` after a sample keeps that sample (partial settle, like timeout).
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

  // Already-aborted: no socket, empty (all-missing) sample.
  FakeSocket.last = undefined;
  expect(await sampleMachine("m", 5_000, ctl.signal)).toEqual(resourceSample(null));
  expect(FakeSocket.last).toBeUndefined();
});

test("sampleMachine rejects a window that closes with no usable frame instead of resolving all-missing", async () => {
  // Timeout with no frame: a wedged stream must reject (callers name it as a
  // failed sample), not resolve the empty snapshot that reads as n/a.
  const timedOut = sampleMachine("m", 20, noAbort());
  await expect(timedOut).rejects.toThrow("stats stream for m timed out after 20 ms with no sample");
  expect(FakeSocket.last?.closed).toBe(true);

  // Timeout after one partial frame keeps that frame's sample.
  const partial = sampleMachine("m", 20, noAbort());
  FakeSocket.last?.emit("message", frame({ cpuPct: 3 }));
  expect((await partial).cpu).toBe(3);
});

test("sampleMachine rejects a stream the server opened and closed with no sample, naming the reason", async () => {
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

test("formatBytes promotes at every unit, ceilings at EiB, keeps negative deltas signed, and starts at KiB on request", () => {
  // ux.test.ts only string-pins `"PiB"` in this file; no test called the one
  // shared formatter, so its promotion/ceiling branches could break behind
  // green source checks. `formatRate` below covers only the `/s` spelling.
  expect(formatBytes(null)).toBe("n/a");
  expect(formatBytes(Number.NaN)).toBe("n/a");
  expect(formatBytes(Number.POSITIVE_INFINITY)).toBe("n/a");
  expect(formatBytes(0)).toBe("0 B");
  expect(formatBytes(999.4)).toBe("999 B");
  expect(formatBytes(999.5)).toBe("1.0 KiB"); // rounds to 1000+ in B: promote, never "1000 B"
  expect(formatBytes(1048575)).toBe("1.0 MiB"); // 1024 KiB by rounding: promote at KiB too
  expect(formatBytes(1023.9 * 1024 ** 4)).toBe("1.0 PiB");
  expect(formatBytes(1023.9 * 1024 ** 5)).toBe("1.0 EiB");
  // Ceiling: EiB has no next unit, so a rounding overflow there prints in
  // full EiB (never "1024.0 EiB", which overshoots the boundary from above).
  expect(formatBytes(1023.9 * 1024 ** 6)).toBe("1024 EiB");
  expect(formatBytes(-5)).toBe("-5 B"); // signed deltas keep their sign (formatRate rejects them earlier)
  expect(formatBytes(-1536)).toBe("-1.5 KiB");
  expect(formatBytes(-1023.9)).toBe("-1.0 KiB");
  // Negative zero (and a tiny negative rounding to it) never reads "-0 B"/"-0.0 KiB".
  expect(formatBytes(-0)).toBe("0 B");
  expect(formatBytes(-0.04)).toBe("0 B");
  expect(formatBytes(-0.04, "", 1)).toBe("0.0 KiB");
  expect(formatBytes(1536, "/s")).toBe("1.5 KiB/s");
  // KiB start (app.ts `kib`): the count is already KiB, so 1 reads "1.0 KiB",
  // 1023.9 promotes to MiB, and a huge counter never forms `v * 1024`.
  expect(formatBytes(1, "", 1)).toBe("1.0 KiB");
  expect(formatBytes(1023.9, "", 1)).toBe("1.0 MiB");
  expect(formatBytes(1048575, "", 1)).toBe("1.0 GiB");
  // Out-of-range startUnit clamps to the valid range, never an `undefined` unit.
  expect(formatBytes(1, "", 99)).toBe("1.0 EiB");
  expect(formatBytes(1, "", -1)).toBe("1 B");
  expect(formatBytes(1, "", 1.5)).toBe("1 B");
});

test("compact counts promote at every rung (k/M/B/T) and read non-finite as missing", () => {
  // The app-local tok had no called test and no B rung: 999999999 read 1000.0M.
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
  // Same -0 fold as formatBytes: a tiny negative that rounds to zero never reads "-0".
  expect(formatCount(-0)).toBe("0");
  expect(formatCount(-0.4)).toBe("0");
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
  // The dialog dims exactly these cells; a real 0 ("0.0%", "0 B/s") keeps the reading colour.
  expect(readFileSync("web/resources.ts", "utf8")).toContain('[...tr.cells].slice(3)) cell.classList.toggle("missing", cell.textContent === "n/a")');
});
