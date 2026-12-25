import { defined } from "../defined.ts";
import { expect, test } from "bun:test";
import { Database, Statement } from "bun:sqlite";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HISTORY_SCHEMA_VERSION, historyConfig, MetricHistory, parseHistoryQuery, verifyHistoryFile, type HistoryResult } from "../src/history.ts";
import { loadConfig } from "../src/config.ts";
import { splitFrames } from "../src/frames.ts";
import { parseSample, toMetrics, type Metrics } from "../src/stats.ts";
import { startServer } from "../src/server.ts";
import { parseSchema, sortieJSON } from "../src/sortie.ts";
import { captureStderr } from "./fixtures/capture-stderr.ts";
import { until } from "./fixtures/until.ts";

const a = "20261211-122115";
const b = "20261211-130000";
const t = 1800000000000;

function metrics(): Metrics {
  const frame = defined(splitFrames("@@uptime\n30 30\n@@loadavg\n0 0 0 1/1\n@@end\n").frames[0]);
  return {
    ...toMetrics(defined(parseSample(frame, null, null)), null),
    cpuPct: 40, gpuMemoryUsedMiB: 8, gpuMemoryTotalMiB: 16, gpuTemperatureC: 63, oomKills: 0,
    fs: [{ mount: "/", type: "ext4", usedKiB: 91, sizeKiB: 100 }],
    top: [
      { pid: 2, started: 1, comm: "worker", cpu: 80, mem: 5, elapsedS: 10 },
      { pid: 3, started: 1, comm: "worker", cpu: 40, mem: 5, elapsedS: 10 },
    ],
  };
}

const query = (params: Record<string, string> = {}) =>
  defined(parseHistoryQuery(new URLSearchParams({ ids: `${a},${b}`, ...params })));

test("history persists downsampled host and workload data across restarts and expires old rows", () => {
  const dir = mkdtempSync(join(tmpdir(), "manager-history-"));
  const file = join(dir, "metrics.db");
  const cfg = defined(historyConfig(file, undefined, undefined));
  let store = new MetricHistory(cfg, () => {});
  try {
    const m = metrics();
    store.sample(a, t, { ...m, cpuPct: null, top: [] });
    store.sample(a, t + 2000, m);
    store.sample(a, t + 3000, { ...m, cpuPct: 99 });
    store.sample(b, t, {
      ...m, cpuPct: 0, gpuPct: 0, gpuMemoryUsedMiB: null, gpuMemoryTotalMiB: null, gpuTemperatureC: 50,
    });
    store.sample(a, t + 30_000, { ...m, cpuPct: 60 });
    expect(statSync(file).mode & 0o777).toBe(0o600);
    store.close();
    store = new MetricHistory(cfg, () => {});
    const result = store.read(query(), t + 40_000);
    expect(result.points.map(({ id, value }) => [id, value])).toEqual([[a, 40], [a, 60], [b, 0]]);
    expect(defined(result.points[1]).bucket).toBe(defined(result.points[0]).bucket + 1);
    expect(store.read(query({ metric: "gpuMemory" }), t + 40_000).points.map(({ id, value }) => [id, value])).toEqual([[a, 50], [a, 50], [b, null]]);
    expect(store.read(query({ metric: "gpu" }), t + 40_000).points.map(({ id, value }) => [id, value])).toEqual([[a, null], [a, null], [b, 0]]);
    expect(store.read(query({ metric: "gpuTemperature" }), t + 40_000).points.map(({ id, value }) => [id, value])).toEqual([[a, 63], [a, 63], [b, 50]]);
    // 80+40 for the one name `worker` in the frame. The sample at t+3000 falls
    // in the same bucket and replaces the one at t+2000.
    expect(defined(store.read(query({ metric: "workloadCpu", workload: "worker" }), t + 40_000).points[0]).value).toBe(120);
    expect(defined(store.read(query({ metric: "workloadMemory", workload: "worker" }), t + 40_000).points[0]).value).toBe(10);
    // The same frame again in the same bucket changes nothing.
    store.sample(a, t + 3000, { ...m, cpuPct: 99 });
    expect(defined(store.read(query({ metric: "workloadCpu", workload: "worker" }), t + 40_000).points[0]).value).toBe(120);
    // Stored names are NFC (`label()`), and the lookup term is folded the same way.
    store.sample(a, t + 60_000, { ...m, top: [{ pid: 4, started: 1, comm: "café", cpu: 7, mem: 1, elapsedS: 1 }] });
    expect(defined(store.read(query({ metric: "workloadCpu", workload: "cafe\u0301" }), t + 90_000).points[0]).value).toBe(7);
    // Sessions are ordered by their newest host or alert stamp within retention: `a` was
    // last sampled at t+60_000 (the café sample above), `b` only at t.
    expect(store.read(query({ range: "7d", alerts: "1" }), t + 90_000).sessions).toEqual([
      { id: a, at: t + 60_000 },
      { id: b, at: t },
    ]);
    expect(store.read(query({ range: "7d", alerts: "1" }), t + 8 * 86400000)).toMatchObject({ sessions: [], events: [], points: [] });
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("history retention goes on after the wall clock steps back", () => {
  const dir = mkdtempSync(join(tmpdir(), "manager-history-step-"));
  const cfg = defined(historyConfig(join(dir, "metrics.db"), undefined, undefined));
  const store = new MetricHistory(cfg, () => {});
  try {
    const m = metrics();
    const stepped = t + 30 * 86400000;
    store.sample(a, t, m);
    // After a step forward (bad NTP, a snapshot dated in the future) retention
    // reads the step as elapsed time and drops the rows outside the window.
    store.sample(a, stepped, m);
    expect(store.read(query({ range: "7d" }), stepped + 40_000).points.map(({ id, value }) => [id, value])).toEqual([[a, 40]]);
    // The next sweep is scheduled from the current reading. From the stepped
    // future plus 1 h it would wait until real time got there.
    store.sample(a, t + 3600000, m);
    store.sample(b, t + 8 * 86400000, m);
    const read = store.read(query({ range: "7d" }), t + 8 * 86400000 + 40_000);
    expect(read.points.map(({ id, value }) => [id, value])).toEqual([[b, 40]]);
    // The future stamp of `a` is still inside the retention window, so the
    // session is listed, with no points in the range yet.
    expect(read.sessions).toEqual([{ id: a, at: stepped }, { id: b, at: t + 8 * 86400000 }]);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("history stores a non-finite memory or GPU-memory ratio as missing", () => {
  const dir = mkdtempSync(join(tmpdir(), "manager-history-finite-"));
  const cfg = defined(historyConfig(join(dir, "metrics.db"), undefined, undefined));
  const store = new MetricHistory(cfg, () => {});
  try {
    const m = metrics();
    // `percent()` does not go through `finiteOrNull`: NaN was bound as NULL, which defeated
    // the conflict guard, and Infinity became an infinite REAL and came back as a point.
    store.sample(a, t, { ...m, memUsedKiB: Number.NaN, memTotalKiB: 100, gpuMemoryUsedMiB: Number.POSITIVE_INFINITY, gpuMemoryTotalMiB: 100 });
    store.sample(b, t, { ...m, memUsedKiB: 50, memTotalKiB: Number.POSITIVE_INFINITY, gpuMemoryUsedMiB: 8, gpuMemoryTotalMiB: Number.NaN });
    expect(store.read(query({ metric: "memory" }), t + 40_000).points.map(({ id, value }) => [id, value])).toEqual([[a, null], [b, null]]);
    expect(store.read(query({ metric: "gpuMemory" }), t + 40_000).points.map(({ id, value }) => [id, value])).toEqual([[a, null], [b, null]]);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("history stores a negative used counter as missing, not as 0%", () => {
  const dir = mkdtempSync(join(tmpdir(), "manager-history-neg-"));
  const cfg = defined(historyConfig(join(dir, "metrics.db"), undefined, undefined));
  const store = new MetricHistory(cfg, () => {});
  try {
    const m = metrics();
    // Clamped to 0, it stored a false "0% used" and pulled down the averages. A value
    // above the total still clamps to 100.
    store.sample(a, t, { ...m, memUsedKiB: -50, memTotalKiB: 100, gpuMemoryUsedMiB: -8, gpuMemoryTotalMiB: 16, fs: [{ mount: "/", type: "ext4", usedKiB: -1, sizeKiB: 100 }] });
    store.sample(b, t, { ...m, memUsedKiB: 150, memTotalKiB: 100 });
    expect(store.read(query({ metric: "memory" }), t + 40_000).points.map(({ id, value }) => [id, value])).toEqual([[a, null], [b, 100]]);
    expect(store.read(query({ metric: "gpuMemory" }), t + 40_000).points.map(({ id, value }) => [id, value])).toEqual([[a, null], [b, 50]]);
    // History stores no disk column; the disk only raises alerts.
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("history backup() writes a copy that can be restored, and refuses an existing file", () => {
  const dir = mkdtempSync(join(tmpdir(), "manager-history-backup-"));
  const file = join(dir, "metrics.db");
  const cfg = defined(historyConfig(file, undefined, undefined));
  const store = new MetricHistory(cfg, () => {});
  try {
    store.sample(a, t, metrics());
    const copy = join(dir, "metrics-backup.db");
    store.backup(copy);
    expect(statSync(copy).mode & 0o777).toBe(0o600);
    // EEXIST itself must reach the caller, so that a scheduler can tell "already
    // taken" from a failure.
    let clobber: unknown;
    try { store.backup(copy); } catch (e) { clobber = e; }
    expect((clobber as { code?: string }).code).toBe("EEXIST");
    expect(() => store.backup("relative.db")).toThrow(/absolute/);
    // The snapshot opens and answers alone, with no -wal beside it.
    const restored = new MetricHistory({ ...cfg, file: copy }, () => {});
    try {
      const points = restored.read(query(), t + 40_000).points;
      expect(points.map(({ id, value }) => [id, value])).toEqual([[a, 40]]);
    } finally { restored.close(); }
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("a failed history backup() leaves no file, and a corrupted snapshot does not open", () => {
  const dir = mkdtempSync(join(tmpdir(), "manager-history-backupfail-"));
  const file = join(dir, "metrics.db");
  const cfg = defined(historyConfig(file, undefined, undefined));
  const store = new MetricHistory(cfg, () => {});
  try {
    store.sample(a, t, metrics());
    // A torn file would look like a good backup to a check of age or size.
    const missing = join(dir, "nope", "snap.db");
    // ENOENT tells this failure from the refusal of an existing file above.
    let gone: unknown;
    try { store.backup(missing); } catch (e) { gone = e; }
    expect((gone as { code?: string }).code).toBe("ENOENT");
    expect(existsSync(missing)).toBe(false);
    // A corrupted snapshot must not be appended to.
    const copy = join(dir, "corrupt.db");
    store.backup(copy);
    const bytes = Buffer.from(readFileSync(copy));
    const at = 100;
    bytes[at] = defined(bytes[at]) ^ 0xff;
    writeFileSync(copy, bytes, { mode: 0o600 });
    expect(() => new MetricHistory({ ...cfg, file: copy }, () => {})).toThrow(/integrity check|malformed/);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("a history file with foreign-key orphans is refused at open, backup and verify, and verify never writes", () => {
  const dir = mkdtempSync(join(tmpdir(), "manager-history-fk-"));
  const file = join(dir, "metrics.db");
  const cfg = defined(historyConfig(file, undefined, undefined));
  try {
    const store = new MetricHistory(cfg, () => {});
    store.sample(a, t, metrics());
    // An orphan workload row passes quick_check. A partial restore or another
    // writer with foreign keys off leaves one. It is inserted through a second
    // connection while the healthy store is open, so backup() copies it, its
    // own check must refuse, and the partial destination must be gone.
    const { Database: Sqlite } = require("bun:sqlite") as typeof import("bun:sqlite");
    const raw = new Sqlite(file);
    raw.exec("PRAGMA foreign_keys = OFF; PRAGMA busy_timeout = 5000");
    raw.query("INSERT INTO history_workload VALUES ('20261211-122115', 1800000999999, 'orphan', 1, 1)").run();
    raw.close();
    const orphanDest = join(dir, "orphan-snap.db");
    expect(() => store.backup(orphanDest)).toThrow(/foreign key/);
    expect(existsSync(orphanDest)).toBe(false);
    store.close();
    expect(() => new MetricHistory(cfg, () => {})).toThrow(/foreign key/);
    expect(() => verifyHistoryFile(file)).toThrow(/foreign key/);
    const good = join(dir, "good.db");
    const healthy = new MetricHistory({ ...cfg, file: good }, () => {});
    healthy.sample(a, t, metrics());
    const snap = join(dir, "snap.db");
    healthy.backup(snap);
    healthy.close();
    expect(() => verifyHistoryFile(snap)).not.toThrow();
    // Verify refuses another schema version too, and names both.
    const wrong = join(dir, "wrong.db");
    const w = new MetricHistory({ ...cfg, file: wrong }, () => {});
    w.close();
    const wdb = new Sqlite(wrong);
    wdb.exec(`PRAGMA user_version = ${HISTORY_SCHEMA_VERSION + 1}`);
    wdb.close();
    expect(() => verifyHistoryFile(wrong)).toThrow(/schema version/);
    // Verify leaves the bytes as they are and does not create a missing path.
    const before = readFileSync(snap);
    verifyHistoryFile(snap);
    expect(readFileSync(snap).equals(before)).toBe(true);
    const absent = join(dir, "absent.db");
    expect(() => verifyHistoryFile(absent)).toThrow(/ENOENT/);
    chmodSync(snap, 0o400);
    expect(() => verifyHistoryFile(snap)).toThrow(/read-only/);
    chmodSync(snap, 0o600);
    expect(existsSync(absent)).toBe(false);
    expect(() => verifyHistoryFile("relative.db")).toThrow(/absolute/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a history file with another schema version does not open, and a fresh one gets the current version", () => {
  const dir = mkdtempSync(join(tmpdir(), "manager-history-schema-"));
  const file = join(dir, "metrics.db");
  const cfg = defined(historyConfig(file, undefined, undefined));
  try {
    const store = new MetricHistory(cfg, () => {});
    store.sample(a, t, metrics());
    store.close();
    new MetricHistory(cfg, () => {}).close();
    // A file from another build.
    const { Database } = require("bun:sqlite");
    const db = new Database(file);
    db.exec(`PRAGMA user_version = ${HISTORY_SCHEMA_VERSION + 1}`);
    db.close();
    expect(() => new MetricHistory(cfg, () => {})).toThrow(new RegExp(`schema version ${HISTORY_SCHEMA_VERSION + 1} does not match expected ${HISTORY_SCHEMA_VERSION}`));
    // A 0.10.0 file has user_version 0 and exactly these tables. It is adopted
    // and stamped, so that an upgrade needs no migration. Version 0 with an
    // extra table is something else and is refused.
    const db2 = new Database(file);
    db2.exec(`PRAGMA user_version = 0; CREATE TABLE stray (x TEXT)`);
    db2.close();
    expect(() => new MetricHistory(cfg, () => {})).toThrow(/schema version 0 does not match/);
    const db3 = new Database(file);
    db3.exec(`DROP TABLE stray; PRAGMA user_version = 0`);
    db3.close();
    // The line has the injected wall clock, so a seeded run replays it byte for byte.
    const seeded = Date.parse("2027-01-01T00:00:00.000Z");
    const { lines, restore } = captureStderr();
    try {
      new MetricHistory(cfg, () => {}, () => seeded).close();
    } finally { restore(); }
    const adopted = lines.map((l) => { try { return JSON.parse(l.trim()) as Record<string, unknown>; } catch { return {}; } })
      .filter((o) => o.msg === "history database adopted: pre-pin schema restamped");
    expect(adopted).toHaveLength(1);
    expect(adopted[0]?.ts).toBe("2027-01-01T00:00:00.000Z");
    const db4 = new Database(file);
    expect(db4.query("PRAGMA user_version").get()).toEqual({ user_version: HISTORY_SCHEMA_VERSION });
    db4.close();
    new MetricHistory(cfg, () => {}).close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the history grid starts at the start of the range, so a stepped clock cannot push a bucket past the end", () => {
  const dir = mkdtempSync(join(tmpdir(), "manager-history-step-"));
  const cfg = defined(historyConfig(join(dir, "metrics.db"), undefined, undefined));
  const store = new MetricHistory(cfg, () => {});
  try {
    const m = metrics();
    // When summer time ends, 01:30 EDT and 01:30 EST are one hour apart: two buckets.
    const first = Date.parse("2026-11-01T05:30:00Z");
    const second = Date.parse("2026-11-01T06:30:00Z");
    store.sample(a, first, { ...m, cpuPct: 40 });
    store.sample(a, second, { ...m, cpuPct: 80 });
    // After the clock steps back, the earlier stamp must still land inside the grid.
    store.sample(a, second - 2 * 3600000, { ...m, cpuPct: 99 });
    const result = store.read(query({ range: "24h" }), second + 1000);
    expect(result.start).toBe(second + 1000 - 86400000);
    expect(result.buckets).toBe(121);
    expect(result.points.map((p) => [p.bucket, p.value])).toEqual([
      [109, 99],
      [114, 40],
      [119, 80],
    ]);
    const stepped = store.read(query({ range: "24h" }), second - 2 * 3600000 + 1000);
    expect(stepped.points.every((p) => p.bucket >= 0 && p.bucket < stepped.buckets)).toBe(true);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("a history bucket gives its highest reading, and is no shorter than the telemetry interval", () => {
  const dir = mkdtempSync(join(tmpdir(), "manager-history-peak-"));
  const store = new MetricHistory(defined(historyConfig(join(dir, "metrics.db"), undefined, undefined)), () => {});
  try {
    const m = metrics();
    store.sample(a, t, { ...m, cpuPct: 10 });
    store.sample(a, t + 60_000, { ...m, cpuPct: 90 });
    const day = store.read(query({ range: "24h" }), t + 61_000).points;
    expect(day.map(({ count, value, peak }) => [count, value, peak])).toEqual([[2, 50, 90]]);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  // Readings a little more than one interval apart, for an hour: no bucket between two of them stays empty.
  for (const interval of [2, 15, 30, 40, 60, 300]) {
    const at = mkdtempSync(join(tmpdir(), "manager-history-grid-"));
    const hour = new MetricHistory(defined(historyConfig(join(at, "metrics.db"), undefined, undefined)), () => {});
    try {
      const pace = Math.max(interval, 15) * 1000 + 200;
      for (let ms = 0; ms <= 3_600_000; ms += pace) hour.sample(a, t + ms, metrics());
      const { points, step } = hour.read(query(), t + 3_600_000, interval);
      const gaps = points.slice(1).filter((p, i) => p.bucket - defined(points[i]).bucket !== 1);
      expect([interval, step, gaps]).toEqual([interval, { 2: 30_000, 15: 30_000, 30: 45_000, 40: 45_000, 60: 75_000, 300: 315_000 }[interval] as number, []]);
    } finally { hour.close(); rmSync(at, { recursive: true, force: true }); }
  }
});

test("alert destinations receive deduplicated incidents and recover on fresh samples", () => {
  const dir = mkdtempSync(join(tmpdir(), "manager-alerts-"));
  const logged: HistoryResult["events"][number]["kind"][] = [];
  const cfg = defined(historyConfig(join(dir, "metrics.db"), undefined, "log,history"));
  const store = new MetricHistory(cfg, (_id, kind) => logged.push(kind));
  try {
    const m = metrics();
    store.sample(a, t, m);
    store.sample(a, t + 1000, { ...m, psi: { memory: 20 }, oomKills: 1 });
    store.sample(a, t + 2000, { ...m, psi: { memory: 20 }, oomKills: 1 });
    // A missing PSI reading between two high ones clears nothing, so the
    // incident does not alert again.
    store.sample(a, t + 2500, { ...m, psi: { memory: null }, oomKills: 1 });
    store.sample(a, t + 2600, { ...m, psi: { memory: 20 }, oomKills: 1 });
    expect(logged).toEqual(["disk-full", "memory-pressure", "oom"]);
    // Nor is a disk that `df` left out for one sample, because another mount hung.
    store.sample(a, t + 2700, { ...m, fs: [{ mount: "/boot", type: "ext4", sizeKiB: 100, usedKiB: 1 }], oomKills: 1 });
    store.sample(a, t + 2800, { ...m, oomKills: 1 });
    expect(logged).toEqual(["disk-full", "memory-pressure", "oom"]);
    store.disconnect(a, t + 3000);
    store.disconnect(a, t + 4000);
    store.sample(a, t + 5000, { ...m, uptimeS: 1, fs: [] });
    store.disconnect(a, t + 6000);
    expect(logged).toEqual(["disk-full", "memory-pressure", "oom", "disconnect", "disconnect"]);
    expect(store.read(query({ alerts: "1" }), t + 7000).events.map((e) => e.kind)).toEqual([...logged].reverse());
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("the open database keeps SQLite's lock on its file", () => {
  // Without it, an older SQLite that opened and closed the file deleted the live write-ahead log, and later readings
  // were in no file.
  if (process.platform !== "linux") return;
  const dir = mkdtempSync(join(tmpdir(), "manager-history-lock-"));
  const cfg = defined(historyConfig(join(dir, "metrics.db"), undefined, "history"));
  for (const again of [false, true]) {
    const store = new MetricHistory(cfg, () => {});
    try {
      store.sample(a, t, metrics());
      const { ino } = statSync(join(dir, "metrics.db"));
      const locks = readFileSync("/proc/locks", "utf8").split("\n").filter((l) => l.includes(` ${process.pid} `) && new RegExp(`:${ino} `).test(l));
      expect(locks.length, `opened again: ${again}`).toBeGreaterThan(0);
    } finally { store.close(); }
  }
  rmSync(dir, { recursive: true, force: true });
});

test("malformed incident readings count as missing: they clear no guard and are no reboot", () => {
  const dir = mkdtempSync(join(tmpdir(), "manager-alerts-malformed-"));
  const logged: string[] = [];
  const cfg = defined(historyConfig(join(dir, "metrics.db"), undefined, "log,history"));
  const store = new MetricHistory(cfg, (_id, kind) => logged.push(kind));
  try {
    const m = { ...metrics(), psi: { memory: 20 }, oomKills: 0 };
    store.sample(a, t, m);
    expect(logged).toEqual(["disk-full", "memory-pressure"]);
    logged.length = 0;
    // `parseSample` never emits these values. NaN and negative PSI read as
    // cleared, Infinity as pressure, a fractional OOM count as an increase, and
    // a negative, NaN or infinite uptime as a reboot or a new reboot baseline.
    // The next proper sample must still belong to the same incident.
    for (const bad of [
      { ...m, psi: { memory: Number.NaN } },
      { ...m, psi: { memory: Number.POSITIVE_INFINITY } },
      { ...m, psi: { memory: -5 } },
      { ...m, psi: { memory: 101 } },
      { ...m, oomKills: 1.5 },
      { ...m, oomKills: Number.NaN },
      { ...m, oomKills: -1 },
      { ...m, uptimeS: -1 },
      { ...m, uptimeS: Number.NaN },
      { ...m, uptimeS: Number.POSITIVE_INFINITY },
    ]) store.sample(a, t + 1000, bad);
    expect(logged).toEqual([]);
    store.sample(a, t + 2000, m);
    expect(logged).toEqual([]);
    // A smaller valid uptime is a reboot and resets the guards.
    store.sample(a, t + 3000, { ...m, uptimeS: 1 });
    expect(logged).toEqual(["disk-full", "memory-pressure"]);
    expect(store.read(query({ alerts: "1" }), t + 4000).events.map((e) => e.kind)).toEqual([
      "memory-pressure", "disk-full", "memory-pressure", "disk-full",
    ]);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("history alerts are not re-notified when a sample replays after a restart", () => {
  const dir = mkdtempSync(join(tmpdir(), "manager-alerts-replay-"));
  const cfg = defined(historyConfig(join(dir, "metrics.db"), undefined, "log,history"));
  const m = metrics();
  let logged: string[] = [];
  let store = new MetricHistory(cfg, (_id, kind, detail) => logged.push(`${kind}:${detail}`));
  try {
    // One incident of every kind, all active at the last sample.
    store.sample(a, t, m);
    store.sample(a, t + 1000, { ...m, psi: { memory: 20 }, oomKills: 1 });
    store.disconnect(a, t + 2000);
    expect(logged).toEqual([
      "disk-full:/ is 91% full",
      "memory-pressure:Memory pressure reached 10%",
      "oom:Kernel OOM kills increased to 1",
      "disconnect:Telemetry disconnected",
    ]);
    // After a crash a new store on the same file gets the same conditions
    // again. The stored alerts prime the guards.
    store.close();
    logged = [];
    store = new MetricHistory(cfg, (_id, kind, detail) => logged.push(`${kind}:${detail}`));
    // A disconnect before any fresh sample finds `down` primed.
    store.disconnect(a, t + 3000);
    expect(logged).toEqual([]);
    store.sample(a, t + 4000, { ...m, psi: { memory: 20 }, oomKills: 1 });
    expect(logged).toEqual([]);
    expect(store.read(query({ alerts: "1" }), t + 5000).events).toHaveLength(4);
    // A clear sample (disk emptied, pressure gone) resets the guards, and the
    // next incident alerts. A sample without any disk is no reading and clears
    // nothing.
    store.sample(a, t + 50_000, { ...m, psi: { memory: 20 }, fs: [] });
    store.sample(a, t + 51_000, { ...m, psi: { memory: 20 } });
    expect(logged).toEqual([]);
    store.sample(a, t + 60_000, { ...m, psi: { memory: 0 }, fs: m.fs.map((disk) => ({ ...disk, usedKiB: 0 })) });
    store.sample(a, t + 61_000, { ...m, psi: { memory: 20 } });
    expect(logged).toEqual(["disk-full:/ is 91% full", "memory-pressure:Memory pressure reached 10%"]);
    // The same frames once more: the new incident is still active, so nothing
    // alerts.
    store.sample(a, t + 63_000, { ...m, psi: { memory: 20 } });
    store.sample(a, t + 64_000, { ...m, psi: { memory: 20 } });
    expect(logged).toEqual(["disk-full:/ is 91% full", "memory-pressure:Memory pressure reached 10%"]);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("a failed history write neither notifies nor suppresses the alert on redelivery", () => {
  // The alert is written before it is sent, and the guard moves last: sending
  // first notified twice after a failed write, and moving the guard first lost
  // the alert. A closed database stands in for SQLITE_FULL.
  const dir = mkdtempSync(join(tmpdir(), "manager-alerts-writefail-"));
  const cfg = defined(historyConfig(join(dir, "metrics.db"), undefined, "log,history"));
  const m = metrics();
  const logged: string[] = [];
  let store = new MetricHistory(cfg, (_id, kind, detail) => logged.push(`${kind}:${detail}`));
  try {
    store.close();
    expect(() => store.sample(a, t, m)).toThrow();
    expect(() => store.disconnect(a, t + 1000)).toThrow();
    expect(logged).toEqual([]);
    store = new MetricHistory(cfg, (_id, kind, detail) => logged.push(`${kind}:${detail}`));
    store.sample(a, t, m);
    store.disconnect(a, t + 1000);
    expect(logged).toEqual(["disk-full:/ is 91% full", "disconnect:Telemetry disconnected"]);
    expect(store.read(query({ alerts: "1" }), t + 2000).events.map((e) => e.kind)).toEqual(["disconnect", "disk-full"]);
    // The stored alert guards the incident, and `down` is set already. (A
    // sample after the disconnect would clear `down`, which is a new disconnect
    // and not a duplicate.)
    store.disconnect(a, t + 1000);
    expect(logged).toHaveLength(2);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("the OOM baseline after a restart comes from the newest alert", () => {
  // The query returns the newest row per (session, kind, detail) and the last
  // one wins. Without ORDER BY seq the counts 9, 10, 100 come as 10, 100, 9:
  // the baseline is 9, and the true count of 100 alerts again after every
  // restart.
  const dir = mkdtempSync(join(tmpdir(), "manager-history-oom-order-"));
  const cfg = defined(historyConfig(join(dir, "metrics.db"), undefined, "log,history"));
  const m = metrics();
  let logged: string[] = [];
  let store = new MetricHistory(cfg, (_id, kind, detail) => logged.push(`${kind}:${detail}`));
  try {
    store.sample(a, t, { ...m, fs: [], oomKills: 1 });
    store.sample(a, t + 15000, { ...m, fs: [], oomKills: 9 });
    store.sample(a, t + 30000, { ...m, fs: [], oomKills: 10 });
    store.sample(a, t + 45000, { ...m, fs: [], oomKills: 100 });
    expect(logged).toEqual([
      "oom:Kernel OOM kills increased to 9",
      "oom:Kernel OOM kills increased to 10",
      "oom:Kernel OOM kills increased to 100",
    ]);
    store.close();
    logged = [];
    store = new MetricHistory(cfg, (_id, kind, detail) => logged.push(`${kind}:${detail}`));
    // The latest frame once more: no new alert and no new row.
    store.sample(a, t + 60000, { ...m, fs: [], oomKills: 100 });
    expect(logged).toEqual([]);
    expect(store.read(query({ alerts: "1" }), t + 75000).events.filter((e) => e.kind === "oom")).toHaveLength(3);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("the disk-full guard after a restart matches a mount with ' is ' in its path", () => {
  // The stored detail is `${mount} is ${pct}% full`, and the guard's key is cut
  // from it at the last " is ". Cut at the first, "/media/My is Disk" became
  // "/media/My" and alerted again after every restart.
  const dir = mkdtempSync(join(tmpdir(), "manager-history-disk-is-"));
  const cfg = defined(historyConfig(join(dir, "metrics.db"), undefined, "log,history"));
  const mount = "/media/My is Disk";
  const withMount = { ...metrics(), fs: [{ mount, type: "ext4", usedKiB: 95, sizeKiB: 100 }] };
  let logged: string[] = [];
  let store = new MetricHistory(cfg, (_id, kind, detail) => logged.push(`${kind}:${detail}`));
  try {
    store.sample(a, t, withMount);
    expect(logged).toEqual([`disk-full:${mount} is 95% full`]);
    store.close();
    logged = [];
    store = new MetricHistory(cfg, (_id, kind, detail) => logged.push(`${kind}:${detail}`));
    store.sample(a, t + 1000, withMount);
    expect(logged).toEqual([]);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("a wall-clock step forward keeps the guard of a live incident, and real elapsed time ends it", () => {
  const dir = mkdtempSync(join(tmpdir(), "manager-history-step-"));
  const logged: string[] = [];
  const cfg = defined(historyConfig(join(dir, "metrics.db"), undefined, "log,history"));
  let mono = 0;
  const store = new MetricHistory(cfg, (_id, kind) => logged.push(kind), undefined, () => mono);
  try {
    const m = metrics();
    store.sample(a, t, m);
    expect(logged).toEqual(["disk-full"]);
    // NTP moves the clock 2 h forward one real second later. The database prune
    // runs, because its gate reads the wall clock; the sweep of the guards in
    // memory measures monotonic time.
    const stepped = t + 2 * 3600000;
    mono += 1000;
    store.read(query({}), stepped);
    store.sample(a, stepped + 1000, m);
    expect(logged).toEqual(["disk-full"]);
    // After ten real minutes the guard is dropped (read an hour past the step,
    // so that the prune gate opens again) and the condition alerts afresh.
    mono += 10 * 60000;
    store.read(query({}), stepped + 3600000);
    store.sample(a, stepped + 3601000, m);
    expect(logged).toEqual(["disk-full", "disk-full"]);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("an actively sampled session keeps its incident guard past the 512 cap", () => {
  const dir = mkdtempSync(join(tmpdir(), "manager-history-incident-cap-"));
  const logged: string[] = [];
  const cfg = defined(historyConfig(join(dir, "metrics.db"), undefined, "log"));
  let mono = 0;
  const store = new MetricHistory(cfg, (_id, kind) => logged.push(kind), undefined, () => mono);
  try {
    const m = metrics();
    store.sample(a, t, m);
    expect(logged).toEqual(["disk-full"]);
    // 600 sessions with one sample each exceed the cap while `a` keeps sampling:
    // the least recently seen go first.
    for (let i = 0; i < 600; i++) {
      mono += 1;
      store.sample(`20261212-${String(120000 + i).padStart(6, "0")}`, t + i, { ...m, fs: [] });
      if (i % 100 === 99) { mono += 1; store.sample(a, t + 5000 + i, m); }
    }
    mono += 1;
    store.sample(a, t + 999999, m);
    expect(logged).toEqual(["disk-full"]);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("history rejects invalid filters and private file violations", () => {
  const dir = mkdtempSync(join(tmpdir(), "manager-history-private-"));
  const file = join(dir, "metrics.db");
  try {
    const load = (overrides: Record<string, string>) => loadConfig({ SORTIE_MANAGER_HISTORY: file, ...overrides });
    expect(load({ SORTIE_MANAGER_HISTORY_WATCH: `${a}, ${a}` }).history?.watch).toEqual([a]);
    // Empty segments (a trailing or doubled comma) are no ids, and duplicates
    // are dropped before the cap of 16, so 16 ids and a repeat of the first
    // load. A routes list of separators alone selects no destination and fails:
    // alerts would be recorded nowhere.
    expect(load({ SORTIE_MANAGER_HISTORY_WATCH: `${a},,${b},` }).history?.watch).toEqual([a, b]);
    // A watch list that is present and names no session is refused by name,
    // like the alert routes below: a blanked `.env` line collected nothing
    // while history was on. An absent one is the documented default without a
    // watch.
    expect(() => load({ SORTIE_MANAGER_HISTORY_WATCH: "," })).toThrow(/HISTORY_WATCH must list/);
    expect(() => load({ SORTIE_MANAGER_HISTORY_WATCH: "" })).toThrow(/HISTORY_WATCH must list/);
    expect(() => load({ SORTIE_MANAGER_HISTORY_WATCH: "   " })).toThrow(/HISTORY_WATCH must list/);
    expect(load({}).history?.watch).toEqual([]);
    expect(() => historyConfig(undefined, "", undefined)).toThrow(/SORTIE_MANAGER_HISTORY must be set/);
    const sixteen = Array.from({ length: 16 }, (_, i) => `20261211-1221${String(i).padStart(2, "0")}`);
    expect(load({ SORTIE_MANAGER_HISTORY_WATCH: [...sixteen, sixteen[0] as string].join(",") }).history?.watch).toEqual(sixteen);
    expect(load({ SORTIE_MANAGER_ALERT_ROUTES: "log,,history," }).history?.routes).toEqual(new Set(["history", "log"]));
    expect(() => load({ SORTIE_MANAGER_ALERT_ROUTES: "," })).toThrow(/history and log/);
    // An empty or whitespace value for the routes is refused like `,`; only an
    // absent one defaults to `history`.
    expect(() => load({ SORTIE_MANAGER_ALERT_ROUTES: "   " })).toThrow(/history and log/);
    expect(() => load({ SORTIE_MANAGER_ALERT_ROUTES: "" })).toThrow(/history and log/);
    expect(load({}).history?.routes).toEqual(new Set(["history"]));
    expect(() => historyConfig(file, undefined, "")).toThrow(/history and log/);
    expect(() => historyConfig(undefined, undefined, "")).toThrow(/SORTIE_MANAGER_HISTORY must be set/);
    expect(() => load({ SORTIE_MANAGER_HISTORY: "relative.db" })).toThrow(/absolute/);
    expect(() => load({ SORTIE_MANAGER_HISTORY_WATCH: "not-an-id" })).toThrow(/session IDs/);
    expect(() => load({ SORTIE_MANAGER_ALERT_ROUTES: "remote" })).toThrow(/history and log/);
    // A directory or a missing parent is named at loadConfig, and not as a bare
    // EISDIR or ENOENT when the database opens after the bind.
    expect(() => loadConfig({ SORTIE_MANAGER_HISTORY: dir })).toThrow(/SORTIE_MANAGER_HISTORY must name a regular file/);
    expect(() => loadConfig({ SORTIE_MANAGER_HISTORY: join(dir, "nope", "metrics.db") })).toThrow(/SORTIE_MANAGER_HISTORY parent directory does not exist/);
    // `statSync` follows a symlink to the private file behind it, but the open
    // has `O_NOFOLLOW` and would refuse with ELOOP after `Bun.serve` had bound.
    const linkTarget = join(dir, "linked-target.db");
    writeFileSync(linkTarget, "", { mode: 0o600 });
    symlinkSync(linkTarget, join(dir, "linked.db"));
    expect(() => loadConfig({ SORTIE_MANAGER_HISTORY: join(dir, "linked.db") })).toThrow(/SORTIE_MANAGER_HISTORY must name a regular file, not a symlink/);
    // A dangling link is absent to `statSync`, and the open refuses it with ELOOP all the same.
    symlinkSync(join(dir, "absent.db"), join(dir, "dangling.db"));
    expect(() => loadConfig({ SORTIE_MANAGER_HISTORY: join(dir, "dangling.db") })).toThrow(/SORTIE_MANAGER_HISTORY must name a regular file, not a symlink/);
    expect(loadConfig({ SORTIE_MANAGER_HISTORY: join(dir, "ok.db") }).history?.file).toBe(join(dir, "ok.db"));
    for (const params of [{ metric: "cpu FROM elsewhere" }, { range: "constructor" }, { ids: "invalid" }, { workload: "worker" }]) {
      expect(parseHistoryQuery(new URLSearchParams({ ids: a, ...params }))).toBeNull();
    }
    // A lone surrogate in the lookup term becomes the U+FFFD that `label()` stored.
    const loneWorkload = (workload: string) => defined(parseHistoryQuery(new URLSearchParams({ ids: a, metric: "workloadCpu", workload }))).workload;
    expect(loneWorkload("a\ud800b")).toBe("a\uFFFDb");
    expect(loneWorkload("a\ud800b")).toBe(loneWorkload("a\uFFFDb"));
    // A comm or mount with U+0085 (NEL) is stored without it, and the lookup drops
    // C1 controls too, as `launch.ts` does in names.
    expect(loneWorkload("a\u0085b\u009fc")).toBe("abc");
    writeFileSync(file, "", { mode: 0o600 });
    symlinkSync(file, `${file}.link`);
    // A symlink is refused as "not a regular file" and never opened as the
    // database.
    let linked: unknown;
    try { new MetricHistory({ ...defined(load({}).history), file: `${file}.link` }, () => {}); } catch (e) { linked = e; }
    expect((linked as { code?: string }).code).toBe("ELOOP");
    chmodSync(file, 0o644);
    expect(() => new MetricHistory(defined(load({}).history), () => {})).toThrow(/private/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("history API requires the cockpit cookie and records configured sessions without subscribers", async () => {
  const dir = mkdtempSync(join(tmpdir(), "manager-history-api-"));
  const cfg = { port: 0, sortie: join(import.meta.dir, "fixtures", "fake-sortie"), intervalS: 2, profilesDir: dir };
  const schema = await sortieJSON(cfg, ["schema"]);
  if (!schema.ok) throw new Error(schema.message);
  const fake = join(dir, "sortie");
  writeFileSync(fake, `#!/bin/sh
printf '%s\n' '@@uptime' '30 30' '@@loadavg' '0 0 0 1/1' '@@gpu' '18, 100, 200, 60' '@@end'
exit 1
`, { mode: 0o700 });
  const server = startServer({ ...cfg, sortie: fake, history: defined(historyConfig(join(dir, "metrics.db"), a, "history")) }, parseSchema(schema.data), "fixture");
  try {
    const url = `http://127.0.0.1:${server.port}/api/history`;
    expect((await fetch(url)).status).toBe(401);
    const headers = { cookie: "sortie_manager=fixture" };
    expect((await fetch(`${url}?metric=unknown`, { headers })).status).toBe(400);
    const meta = await (await fetch(url.replace("/history", "/meta"), { headers })).json();
    expect(meta).toMatchObject({ metricHistory: true });
    let data: HistoryResult | undefined;
    await until(async () => {
      const response = await fetch(`${url}?alerts=1&metric=gpuMemory&ids=${a}`, { headers });
      expect(response.status).toBe(200);
      data = await response.json() as HistoryResult;
      return data.events.length > 0;
    });
    expect(data?.events[0]?.kind).toBe("disconnect");
    expect(data?.points).toMatchObject([{ id: a, value: 50 }]);
  } finally { server.stopAll(); rmSync(dir, { recursive: true, force: true }); }
});

test("storing a reading and dropping old ones look workloads up by time, not through a session's whole history", () => {
  const dir = mkdtempSync(join(tmpdir(), "manager-history-plan-"));
  const store = new MetricHistory(defined(historyConfig(join(dir, "metrics.db"), undefined, undefined)), () => {});
  try {
    const { db } = store as unknown as { db: Database };
    // The cleanup runs on the event loop: with one scan per dropped reading it held it for 11 s of CPU, for one machine
    // and seven days.
    const steps = Object.values(store).filter((v) => v instanceof Statement).flatMap((s) => {
      using plan = db.prepare<{ detail: string }, []>(`EXPLAIN QUERY PLAN ${s.toString()}`);
      return plan.all().map((r) => r.detail);
    }).filter((d) => d.includes("history_workload"));
    expect(steps.length).toBeGreaterThan(0);
    expect(steps.filter((d) => !/\bat[=<]/.test(d))).toEqual([]);
    store.sample(a, t, metrics());
    store.sample(b, t, metrics());
    store.sample(a, t + 8 * 86_400_000, metrics());
    expect(db.query("SELECT session, at FROM history_workload").all()).toEqual([{ session: a, at: t + 8 * 86_400_000 }]);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("a full database drops its oldest readings for new ones and their alerts", () => {
  const dir = mkdtempSync(join(tmpdir(), "manager-history-full-"));
  const logged: string[] = [];
  const store = new MetricHistory(defined(historyConfig(join(dir, "metrics.db"), undefined, "history,log")), (id, kind) => logged.push(`${id}:${kind}`));
  try {
    // Stand in for the 256 MiB cap: no page past the ones already used.
    const { db } = store as unknown as { db: import("bun:sqlite").Database };
    db.exec("PRAGMA synchronous = OFF"); // 600 commits, no durability under test
    const quiet = { ...metrics(), fs: [] };
    for (let i = 0; i < 300; i++) store.sample(a, t + i * 15_000, quiet);
    db.exec(`PRAGMA max_page_count = ${defined(db.query<{ page_count: number }, []>("PRAGMA page_count").get()).page_count}`);
    for (let i = 300; i < 600; i++) store.sample(a, t + i * 15_000, quiet);
    const last = t + 600 * 15_000;
    store.sample(a, last, metrics());
    store.disconnect(a, last + 1000);
    expect(logged).toEqual([`${a}:disk-full`, `${a}:disconnect`]);
    expect(store.read(query({ alerts: "1" }), last + 2000).events).toHaveLength(2);
    const stored = defined(db.query<{ first: number; last: number; n: number }, []>("SELECT MIN(at) AS first, MAX(at) AS last, COUNT(*) AS n FROM history_host").get());
    expect(stored.last).toBe(last);
    expect(stored.first).toBeGreaterThan(t); // only the oldest went, with no gap after it
    expect(stored.n).toBe((last - stored.first) / 15_000 + 1);
    const later = last + 8 * 86_400_000;
    store.sample(a, later, quiet);
    expect(db.query("SELECT COUNT(*) AS n, MIN(at) AS at FROM history_host").get()).toEqual({ n: 1, at: later });
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("a disconnect after a restart alerts when stored readings show the last one ended", () => {
  const dir = mkdtempSync(join(tmpdir(), "manager-alerts-recovered-"));
  const cfg = defined(historyConfig(join(dir, "metrics.db"), undefined, "log,history"));
  const logged: string[] = [];
  const open = () => new MetricHistory(cfg, (id, kind) => logged.push(`${id}:${kind}`));
  let store = open();
  try {
    for (const id of [a, b]) {
      store.sample(id, t, { ...metrics(), fs: [] });
      store.disconnect(id, t + 1000);
    }
    store.sample(a, t + 60_000, { ...metrics(), fs: [] }); // a came back, b did not
    store.close();
    logged.length = 0;
    store = open();
    store.disconnect(a, t + 3_600_000);
    store.disconnect(b, t + 3_600_000);
    expect(logged).toEqual([`${a}:disconnect`]);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("the log route alone starts empty: alerts stored under an earlier history route silence nothing", () => {
  const dir = mkdtempSync(join(tmpdir(), "manager-alerts-log-only-"));
  const file = join(dir, "metrics.db");
  const logged: string[] = [];
  const open = (routes: string) => new MetricHistory(defined(historyConfig(file, undefined, routes)), (_id, kind) => logged.push(kind));
  const m = { ...metrics(), psi: { memory: 20 } };
  let store = open("history");
  try {
    store.sample(a, t, m);
    store.disconnect(b, t);
    store.close();
    store = open("log");
    store.sample(a, t + 60_000, m);
    store.disconnect(b, t + 60_000);
    expect(logged).toEqual(["disk-full", "memory-pressure", "disconnect"]);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("verifying the copy of a stopped database leaves nothing beside it; a live one still reads through its log", () => {
  const dir = mkdtempSync(join(tmpdir(), "manager-history-verify # ?%-"));
  const file = join(dir, "metrics.db");
  const cfg = defined(historyConfig(file, undefined, undefined));
  try {
    const store = new MetricHistory(cfg, () => {});
    store.sample(a, t, metrics());
    expect(existsSync(`${file}-wal`)).toBe(true);
    expect(() => verifyHistoryFile(file)).not.toThrow();
    store.close();
    expect(readdirSync(dir)).toEqual(["metrics.db"]);
    verifyHistoryFile(file);
    expect(readdirSync(dir)).toEqual(["metrics.db"]);
    // The checks still run on this path.
    const raw = new Database(file);
    raw.exec(`PRAGMA user_version = ${HISTORY_SCHEMA_VERSION + 1}`);
    raw.close();
    expect(() => verifyHistoryFile(file)).toThrow(/schema version/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("same-bucket writes skip no-op transactions while still storing cpu upgrades, alerts, and cached reads", () => {
  const dir = mkdtempSync(join(tmpdir(), "manager-history-skip-"));
  const file = join(dir, "metrics.db");
  const cfg = defined(historyConfig(file, undefined, "history"));
  const store = new MetricHistory(cfg, () => {});
  const ro = new Database(file, { readonly: true });
  try {
    const version = () => defined(ro.query<{ data_version: number }, []>("PRAGMA data_version").get()).data_version;
    const base = { ...metrics(), fs: [], psi: { memory: null }, oomKills: 0 };

    // First sample in bucket has null cpu: commits the row with NULL cpu and no workload.
    store.sample(a, t, { ...base, cpuPct: null, top: [{ pid: 1, started: 1, elapsedS: 10, comm: "worker", cpu: 10, mem: 100 }] });
    const vNull = version();
    // Second sample still null cpu with no alerts: provably no-op, transaction skipped.
    store.sample(a, t + 1000, { ...base, cpuPct: null, top: [{ pid: 1, started: 1, elapsedS: 11, comm: "worker", cpu: 20, mem: 200 }] });
    expect(version(), "repeated null-cpu sample skips write transaction").toBe(vNull);

    // Non-null cpu in the same bucket MUST commit and store workload rows.
    store.sample(a, t + 2000, { ...base, cpuPct: 42, top: [{ pid: 1, started: 1, elapsedS: 12, comm: "worker", cpu: 30, mem: 300 }] });
    const vUpgraded = version();
    expect(vUpgraded, "null-to-cpu upgrade commits").not.toBe(vNull);

    // Repeated non-null cpu in the same bucket with no alerts skips write transaction.
    store.sample(a, t + 4000, { ...base, cpuPct: 99, top: [{ pid: 1, started: 1, elapsedS: 14, comm: "worker", cpu: 99, mem: 999 }] });
    expect(version(), "repeated non-null-cpu sample skips write transaction").toBe(vUpgraded);

    // An alert raised in the same bucket MUST still commit.
    store.sample(a, t + 6000, { ...base, cpuPct: 50, psi: { memory: 50 } });
    expect(version(), "alert in same bucket commits").not.toBe(vUpgraded);

    // Cached prepared read statements work accurately across varying ids, fields, workloads, and alerts.
    store.sample(b, t, { ...base, cpuPct: 12, top: [{ pid: 2, started: 1, elapsedS: 10, comm: "worker", cpu: 12, mem: 120 }] });
    const q1 = parseHistoryQuery(new URLSearchParams(`ids=${a}&metric=cpu&alerts=1`));
    const q2 = parseHistoryQuery(new URLSearchParams(`ids=${a},${b}&metric=memory`));
    const q3 = parseHistoryQuery(new URLSearchParams(`ids=${a}&metric=workloadCpu&workload=worker`));
    const q4 = parseHistoryQuery(new URLSearchParams(`ids=${a}&metric=cpu&alerts=1`));
    expect(q1 && q2 && q3 && q4).toBeTruthy();
    const r1 = store.read(defined(q1), t + 10_000, 2);
    expect(r1.points).toHaveLength(1);
    expect(r1.points[0]?.value).toBe(42);
    expect(r1.events.map((e) => e.kind)).toEqual(["memory-pressure"]);
    expect(store.read(defined(q2), t + 10_000, 2).points).toHaveLength(2);
    expect(store.read(defined(q3), t + 10_000, 2).points[0]?.value).toBe(30);
    expect(store.read(defined(q4), t + 10_000, 2).events.map((e) => e.kind)).toEqual(["memory-pressure"]);
    store.close();
  } finally {
    try { ro.close(); } catch { /* ignore */ }
    try { store.close(); } catch { /* already closed */ }
    rmSync(dir, { recursive: true, force: true });
  }
});

