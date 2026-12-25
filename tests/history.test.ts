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
    // 80+40 for the one `worker` name in the bucket's frame: the t+3000
    // same-bucket sample replaces the t+2000 frame, never adds to it.
    expect(defined(store.read(query({ metric: "workloadCpu", workload: "worker" }), t + 40_000).points[0]).value).toBe(120);
    expect(defined(store.read(query({ metric: "workloadMemory", workload: "worker" }), t + 40_000).points[0]).value).toBe(10);
    // Replaying the identical frame in the same bucket is a no-op for the
    // stored row (idempotent re-delivery), not a second accumulation.
    store.sample(a, t + 3000, { ...m, cpuPct: 99 });
    expect(defined(store.read(query({ metric: "workloadCpu", workload: "worker" }), t + 40_000).points[0]).value).toBe(120);
    // Stored names are NFC (`label()`); an NFD lookup term folds to the same NFC row.
    store.sample(a, t + 60_000, { ...m, top: [{ pid: 4, started: 1, comm: "café", cpu: 7, mem: 1, elapsedS: 1 }] });
    expect(defined(store.read(query({ metric: "workloadCpu", workload: "cafe\u0301" }), t + 90_000).points[0]).value).toBe(7);
    // The sessions list merges each session's newest host/alert stamp within retention,
    // newest first: `a` was last sampled at t+60_000 (the café sample above), `b` only at t.
    expect(store.read(query({ range: "7d", alerts: "1" }), t + 90_000).sessions).toEqual([
      { id: a, at: t + 60_000 },
      { id: b, at: t },
    ]);
    expect(store.read(query({ range: "7d", alerts: "1" }), t + 8 * 86400000)).toMatchObject({ sessions: [], events: [], points: [] });
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("history retention resumes promptly after a wall-clock step back, instead of freezing until real time repasses the stepped future", () => {
  const dir = mkdtempSync(join(tmpdir(), "manager-history-step-"));
  const cfg = defined(historyConfig(join(dir, "metrics.db"), undefined, undefined));
  const store = new MetricHistory(cfg, () => {});
  try {
    const m = metrics();
    const stepped = t + 30 * 86400000;
    store.sample(a, t, m);
    // A forward step (bad NTP, a future-dated snapshot) reads as elapsed time to
    // the wall-clock retention: rows past the window expire on the stepped reading.
    store.sample(a, stepped, m);
    expect(store.read(query({ range: "7d" }), stepped + 40_000).points.map(({ id, value }) => [id, value])).toEqual([[a, 40]]);
    // Stepped back: the next sweep schedules from the current reading, not from
    // stepped-future + 1 h, so a sample an hour later (and its read) already
    // reaps at the stepped-back now instead of waiting out the old pin.
    store.sample(a, t + 3600000, m);
    store.sample(b, t + 8 * 86400000, m);
    const read = store.read(query({ range: "7d" }), t + 8 * 86400000 + 40_000);
    expect(read.points.map(({ id, value }) => [id, value])).toEqual([[b, 40]]);
    // `a`'s stepped-future stamp is still inside its retention window, so the
    // session lists (at its future stamp) with no points in range yet.
    expect(read.sessions).toEqual([{ id: a, at: stepped }, { id: b, at: t + 8 * 86400000 }]);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("history stores a non-finite memory or GPU-memory ratio as missing, never an infinite REAL", () => {
  const dir = mkdtempSync(join(tmpdir(), "manager-history-finite-"));
  const cfg = defined(historyConfig(join(dir, "metrics.db"), undefined, undefined));
  const store = new MetricHistory(cfg, () => {});
  try {
    const m = metrics();
    // `percent()` is the one `sample()` input not routed through `finiteOrNull`: NaN bound as
    // NULL (silently defeating the conflict guard) and Infinity as an infinite REAL that read
    // back as a non-finite point, in-process and past the JSON boundary.
    store.sample(a, t, { ...m, memUsedKiB: Number.NaN, memTotalKiB: 100, gpuMemoryUsedMiB: Number.POSITIVE_INFINITY, gpuMemoryTotalMiB: 100 });
    store.sample(b, t, { ...m, memUsedKiB: 50, memTotalKiB: Number.POSITIVE_INFINITY, gpuMemoryUsedMiB: 8, gpuMemoryTotalMiB: Number.NaN });
    expect(store.read(query({ metric: "memory" }), t + 40_000).points.map(({ id, value }) => [id, value])).toEqual([[a, null], [b, null]]);
    expect(store.read(query({ metric: "gpuMemory" }), t + 40_000).points.map(({ id, value }) => [id, value])).toEqual([[a, null], [b, null]]);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("history stores a negative used counter as missing, never a clamped 0%", () => {
  const dir = mkdtempSync(join(tmpdir(), "manager-history-neg-"));
  const cfg = defined(historyConfig(join(dir, "metrics.db"), undefined, undefined));
  const store = new MetricHistory(cfg, () => {});
  try {
    const m = metrics();
    // Clamping a negative used counter to 0 persisted a false "0% used" (and a 0 in
    // AVG buckets); missing telemetry is null end to end. Over-full still clamps to 100.
    store.sample(a, t, { ...m, memUsedKiB: -50, memTotalKiB: 100, gpuMemoryUsedMiB: -8, gpuMemoryTotalMiB: 16, fs: [{ mount: "/", type: "ext4", usedKiB: -1, sizeKiB: 100 }] });
    store.sample(b, t, { ...m, memUsedKiB: 150, memTotalKiB: 100 });
    expect(store.read(query({ metric: "memory" }), t + 40_000).points.map(({ id, value }) => [id, value])).toEqual([[a, null], [b, 100]]);
    expect(store.read(query({ metric: "gpuMemory" }), t + 40_000).points.map(({ id, value }) => [id, value])).toEqual([[a, null], [b, 50]]);
    // Disk fill is alert-only in history (no stored disk column); its percent()
    // gate is pinned by the memory/gpuMemory assertions above.
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("history backup() snapshots a restorable copy and refuses to clobber", () => {
  const dir = mkdtempSync(join(tmpdir(), "manager-history-backup-"));
  const file = join(dir, "metrics.db");
  const cfg = defined(historyConfig(file, undefined, undefined));
  const store = new MetricHistory(cfg, () => {});
  try {
    store.sample(a, t, metrics());
    const copy = join(dir, "metrics-backup.db");
    store.backup(copy);
    expect(statSync(copy).mode & 0o777).toBe(0o600);
    // wx: never clobber an existing snapshot. The refusal must surface the verbatim
    // EEXIST (not an ENOENT-style failure) so a scheduler can tell "already taken"
    // apart; the bare toThrow() it replaces passed for any error at all.
    let clobber: unknown;
    try { store.backup(copy); } catch (e) { clobber = e; }
    expect((clobber as { code?: string }).code).toBe("EEXIST");
    expect(() => store.backup("relative.db")).toThrow(/absolute/);
    // Restore proof: the snapshot alone opens and answers, with no -wal beside it.
    const restored = new MetricHistory({ ...cfg, file: copy }, () => {});
    try {
      const points = restored.read(query(), t + 40_000).points;
      expect(points.map(({ id, value }) => [id, value])).toEqual([[a, 40]]);
    } finally { restored.close(); }
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("history backup() leaves no partial destination on failure, and a corrupted snapshot fails to open", () => {
  const dir = mkdtempSync(join(tmpdir(), "manager-history-backupfail-"));
  const file = join(dir, "metrics.db");
  const cfg = defined(historyConfig(file, undefined, undefined));
  const store = new MetricHistory(cfg, () => {});
  try {
    store.sample(a, t, metrics());
    // A destination whose parent does not exist never creates a file: no
    // torn snapshot can masquerade as a good backup to an age/size check.
    const missing = join(dir, "nope", "snap.db");
    // ENOENT, not a blanket refusal: the directory does not exist, so this
    // failure cannot be the clobber path above wearing a different cause.
    let gone: unknown;
    try { store.backup(missing); } catch (e) { gone = e; }
    expect((gone as { code?: string }).code).toBe("ENOENT");
    expect(existsSync(missing)).toBe(false);
    // A corrupted snapshot is refused at open, not silently appended to.
    const copy = join(dir, "corrupt.db");
    store.backup(copy);
    const bytes = Buffer.from(readFileSync(copy));
    const at = 100;
    bytes[at] = defined(bytes[at]) ^ 0xff;
    writeFileSync(copy, bytes, { mode: 0o600 });
    expect(() => new MetricHistory({ ...cfg, file: copy }, () => {})).toThrow(/integrity check|malformed/);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("history verification: foreign-key orphans refuse at open, backup, and verify — and verify never opens for write", () => {
  const dir = mkdtempSync(join(tmpdir(), "manager-history-fk-"));
  const file = join(dir, "metrics.db");
  const cfg = defined(historyConfig(file, undefined, undefined));
  try {
    const store = new MetricHistory(cfg, () => {});
    store.sample(a, t, metrics());
    // An orphan workload row (FKs off, as a partial restore or a stray
    // writer would leave) passes quick_check but must refuse everywhere:
    // at open, inside backup()'s snapshot verification (unlinking the
    // partial destination), and in the read-only verify path. Insert it
    // through a second connection while the healthy store stays open:
    // backup() serializes the live DB, orphan included, so its verify
    // leg — not the open leg — is what must refuse, and the partial
    // destination must be gone afterwards.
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
    // Wrong schema pin still refuses in verify mode, naming the versions.
    const wrong = join(dir, "wrong.db");
    const w = new MetricHistory({ ...cfg, file: wrong }, () => {});
    w.close();
    const wdb = new Sqlite(wrong);
    wdb.exec(`PRAGMA user_version = ${HISTORY_SCHEMA_VERSION + 1}`);
    wdb.close();
    expect(() => verifyHistoryFile(wrong)).toThrow(/schema version/);
    // Verify is read-only in effect: a passing file's bytes are unchanged
    // and a missing path is refused without being created.
    const before = readFileSync(snap);
    verifyHistoryFile(snap);
    expect(readFileSync(snap).equals(before)).toBe(true);
    const absent = join(dir, "absent.db");
    expect(() => verifyHistoryFile(absent)).toThrow(/ENOENT/);
    // A real open writes.
    chmodSync(snap, 0o400);
    expect(() => verifyHistoryFile(snap)).toThrow(/read-only/);
    chmodSync(snap, 0o600);
    expect(existsSync(absent)).toBe(false);
    expect(() => verifyHistoryFile("relative.db")).toThrow(/absolute/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("history schema pin: a wrong-version file refuses to open, and a fresh file adopts the pin", () => {
  const dir = mkdtempSync(join(tmpdir(), "manager-history-schema-"));
  const file = join(dir, "metrics.db");
  const cfg = defined(historyConfig(file, undefined, undefined));
  try {
    // A fresh database adopts the current schema version and reopens cleanly.
    const store = new MetricHistory(cfg, () => {});
    store.sample(a, t, metrics());
    store.close();
    new MetricHistory(cfg, () => {}).close();
    // Simulate a file from another build (future/incompatible schema):
    // restamp the version and confirm the open refuses loudly, naming the pin.
    const { Database } = require("bun:sqlite");
    const db = new Database(file);
    db.exec(`PRAGMA user_version = ${HISTORY_SCHEMA_VERSION + 1}`);
    db.close();
    expect(() => new MetricHistory(cfg, () => {})).toThrow(new RegExp(`schema version ${HISTORY_SCHEMA_VERSION + 1} does not match expected ${HISTORY_SCHEMA_VERSION}`));
    // Compat window: a pre-pin 0.10.0 file (user_version 0, this build's
    // exact tables) is adopted and restamped instead of refused, so a
    // routine upgrade needs no manual migration; restamping to 0 with an
    // extra table is not a 0.10.0 shape and still refuses.
    const db2 = new Database(file);
    db2.exec(`PRAGMA user_version = 0; CREATE TABLE stray (x TEXT)`);
    db2.close();
    expect(() => new MetricHistory(cfg, () => {})).toThrow(/schema version 0 does not match/);
    const db3 = new Database(file);
    db3.exec(`DROP TABLE stray; PRAGMA user_version = 0`);
    db3.close();
    // The adoption line stamps the injected wall clock, not the real one, so a seeded run replays byte-for-byte.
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

test("history grid anchors at the range start, so a stepped clock cannot push a bucket past the end", () => {
  const dir = mkdtempSync(join(tmpdir(), "manager-history-step-"));
  const cfg = defined(historyConfig(join(dir, "metrics.db"), undefined, undefined));
  const store = new MetricHistory(cfg, () => {});
  try {
    const m = metrics();
    // Fall-back 01:30 EDT and 01:30 EST are one hour apart in epoch ms: distinct buckets.
    const first = Date.parse("2026-11-01T05:30:00Z");
    const second = Date.parse("2026-11-01T06:30:00Z");
    store.sample(a, first, { ...m, cpuPct: 40 });
    store.sample(a, second, { ...m, cpuPct: 80 });
    // A wall-clock step back writes an earlier stamp; it must land inside the grid.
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
    // A missing PSI read (null) between pressured samples is unknown, not a
    // clear: the incident does not re-alert when pressure is measured again.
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
  // Without it, an older SQLite that opened and closed the file deleted the live write-ahead log: the readings after that were in no file.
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

test("malformed incident readings are missing telemetry, never a cleared guard or a reboot", () => {
  const dir = mkdtempSync(join(tmpdir(), "manager-alerts-malformed-"));
  const logged: string[] = [];
  const cfg = defined(historyConfig(join(dir, "metrics.db"), undefined, "log,history"));
  const store = new MetricHistory(cfg, (_id, kind) => logged.push(kind));
  try {
    const m = { ...metrics(), psi: { memory: 20 }, oomKills: 0 };
    store.sample(a, t, m);
    expect(logged).toEqual(["disk-full", "memory-pressure"]);
    logged.length = 0;
    // Every malformed spelling of the three incident inputs (`parseSample`
    // never emits these, a crafted `Metrics` can): NaN/negative PSI read as
    // below-threshold cleared, Infinity as pressured, a fractional OOM count
    // as an increase, and a negative/NaN/Infinity uptime as a reboot or a
    // poisoned reboot baseline. None may alert, clear, or re-baseline: the
    // next well-formed pressured sample still dedups as the same incident.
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
    // A genuine reboot (a well-formed smaller uptime) still resets the guards.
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
    // One incident of every kind, all still active at the last sample.
    store.sample(a, t, m);
    store.sample(a, t + 1000, { ...m, psi: { memory: 20 }, oomKills: 1 });
    store.disconnect(a, t + 2000);
    expect(logged).toEqual([
      "disk-full:/ is 91% full",
      "memory-pressure:Memory pressure reached 10%",
      "oom:Kernel OOM kills increased to 1",
      "disconnect:Telemetry disconnected",
    ]);
    // Crash-restart: a fresh store on the same file replays the same active
    // conditions. The stored ledger primes the incident guards, so nothing
    // re-notifies and no duplicate alert row lands.
    store.close();
    logged = [];
    store = new MetricHistory(cfg, (_id, kind, detail) => logged.push(`${kind}:${detail}`));
    // A disconnect replayed before any fresh sample finds the primed `down`.
    store.disconnect(a, t + 3000);
    expect(logged).toEqual([]);
    store.sample(a, t + 4000, { ...m, psi: { memory: 20 }, oomKills: 1 });
    expect(logged).toEqual([]);
    expect(store.read(query({ alerts: "1" }), t + 5000).events).toHaveLength(4);
    // A genuinely new incident after the primed one clears still fires: the
    // clear sample (disk emptied, pressure gone) resets the guards. One without
    // any disk is no reading, and clears nothing.
    store.sample(a, t + 50_000, { ...m, psi: { memory: 20 }, fs: [] });
    store.sample(a, t + 51_000, { ...m, psi: { memory: 20 } });
    expect(logged).toEqual([]);
    store.sample(a, t + 60_000, { ...m, psi: { memory: 0 }, fs: m.fs.map((disk) => ({ ...disk, usedKiB: 0 })) });
    store.sample(a, t + 61_000, { ...m, psi: { memory: 20 } });
    expect(logged).toEqual(["disk-full:/ is 91% full", "memory-pressure:Memory pressure reached 10%"]);
    // Replaying the primed-then-cleared incident frames again (at-least-once
    // redelivery) re-fires nothing further: the in-process guard holds the
    // new incident active.
    store.sample(a, t + 63_000, { ...m, psi: { memory: 20 } });
    store.sample(a, t + 64_000, { ...m, psi: { memory: 20 } });
    expect(logged).toEqual(["disk-full:/ is 91% full", "memory-pressure:Memory pressure reached 10%"]);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("a failed history write neither notifies nor suppresses the alert on redelivery", () => {
  // Ledger-first ordering: a write failure (here a closed DB standing in for
  // SQLITE_FULL) must leave no notification and no advanced dedup guard, so
  // the redelivered frame after restart notifies exactly once. Emitting
  // before the insert duplicated the notification; advancing the guard
  // before the insert would lose it.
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
    // Redelivery stays silent while the committed ledger guards the incident:
    // the sample replay derives no new alert, and the disconnect replay finds
    // `down` already set. (A sample after the disconnect would legitimately
    // clear `down` — a flap, not a duplicate.)
    store.disconnect(a, t + 1000);
    expect(logged).toHaveLength(2);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("an OOM baseline replayed after restart seeds from the newest alert, not scan order", () => {
  // The priming query returns the newest row per (session, kind, detail); the
  // OOM baseline is last-write-wins over those rows, so without ORDER BY seq
  // the baseline is whichever count the unordered scan reaches last. Counts
  // 9 -> 10 -> 100 spell in that scan order as 10, 100, 9, seeding 9: a
  // replayed frame at the true latest count (100) then reads as a fresh
  // increase and re-notifies a duplicate OOM alert after every restart.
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
    // Replaying the latest frame after restart runs the operation a second
    // time: it must end in the one-run state — no new emit, no new row.
    store.sample(a, t + 60000, { ...m, fs: [], oomKills: 100 });
    expect(logged).toEqual([]);
    expect(store.read(query({ alerts: "1" }), t + 75000).events.filter((e) => e.kind === "oom")).toHaveLength(3);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("a disk-full guard replayed after restart matches a mount whose path contains the text ' is '", () => {
  // The stored detail is `${mount} is ${pct}% full`: restoring the guard key by
  // splitting at the FIRST " is " truncated a mount like "/media/My is Disk" to
  // "/media/My", so the primed key never matched the live key and the alert
  // re-fired after every restart. The mount is taken at the last " is " instead.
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

test("a forward wall-clock step does not evict a live incident guard; real elapsed time still orphans it", () => {
  const dir = mkdtempSync(join(tmpdir(), "manager-history-step-"));
  const logged: string[] = [];
  const cfg = defined(historyConfig(join(dir, "metrics.db"), undefined, "log,history"));
  let mono = 0;
  const store = new MetricHistory(cfg, (_id, kind) => logged.push(kind), undefined, () => mono);
  try {
    const m = metrics();
    store.sample(a, t, m);
    expect(logged).toEqual(["disk-full"]);
    // NTP steps the wall clock forward 2 h one real second later: the DB
    // retention prune runs (its gate reads the absolute wall gap), but the
    // in-memory orphan sweep measures monotonic elapsed time, so the active
    // guard survives and the condition does not re-alert.
    const stepped = t + 2 * 3600000;
    mono += 1000;
    store.read(query({}), stepped);
    store.sample(a, stepped + 1000, m);
    expect(logged).toEqual(["disk-full"]);
    // Ten real minutes later the guard does orphan (read at a wall reading an
    // hour past the stepped one, so the prune gate opens again) and the
    // still-active condition alerts afresh.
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
    // 600 one-shot sessions flood past the incident cap while `a` keeps sampling:
    // eviction must drop the least-recently-seen one-shot, never the live guard.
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
    // Empty segments (trailing/doubled commas, blank entries) are unset
    // segments, not invalid ids, and duplicates are deduped before the
    // 16-id cap: 16 distinct ids plus one repeat of the first still loads,
    // while a routes list of only separators selects no destination and
    // fails instead of silently recording alerts nowhere.
    expect(load({ SORTIE_MANAGER_HISTORY_WATCH: `${a},,${b},` }).history?.watch).toEqual([a, b]);
    // A present watch list naming no session (empty, whitespace-only, or
    // separators-only) refuses naming the variable like the alert-routes
    // twin below: a blanked `.env` line used to collect nothing with
    // history still on. Absent keeps the documented no-watch default.
    expect(() => load({ SORTIE_MANAGER_HISTORY_WATCH: "," })).toThrow(/HISTORY_WATCH must list/);
    expect(() => load({ SORTIE_MANAGER_HISTORY_WATCH: "" })).toThrow(/HISTORY_WATCH must list/);
    expect(() => load({ SORTIE_MANAGER_HISTORY_WATCH: "   " })).toThrow(/HISTORY_WATCH must list/);
    expect(load({}).history?.watch).toEqual([]);
    expect(() => historyConfig(undefined, "", undefined)).toThrow(/SORTIE_MANAGER_HISTORY must be set/);
    const sixteen = Array.from({ length: 16 }, (_, i) => `20261211-1221${String(i).padStart(2, "0")}`);
    expect(load({ SORTIE_MANAGER_HISTORY_WATCH: [...sixteen, sixteen[0] as string].join(",") }).history?.watch).toEqual(sixteen);
    expect(load({ SORTIE_MANAGER_ALERT_ROUTES: "log,,history," }).history?.routes).toEqual(new Set(["history", "log"]));
    expect(() => load({ SORTIE_MANAGER_ALERT_ROUTES: "," })).toThrow(/history and log/);
    // An explicitly present but empty/whitespace-only routes value selects no
    // destination either: it must refuse like `,`, not silently default to
    // `history` through loadConfig's trim seam. Absent still defaults.
    expect(() => load({ SORTIE_MANAGER_ALERT_ROUTES: "   " })).toThrow(/history and log/);
    expect(() => load({ SORTIE_MANAGER_ALERT_ROUTES: "" })).toThrow(/history and log/);
    expect(load({}).history?.routes).toEqual(new Set(["history"]));
    expect(() => historyConfig(file, undefined, "")).toThrow(/history and log/);
    expect(() => historyConfig(undefined, undefined, "")).toThrow(/SORTIE_MANAGER_HISTORY must be set/);
    expect(() => load({ SORTIE_MANAGER_HISTORY: "relative.db" })).toThrow(/absolute/);
    expect(() => load({ SORTIE_MANAGER_HISTORY_WATCH: "not-an-id" })).toThrow(/session IDs/);
    expect(() => load({ SORTIE_MANAGER_ALERT_ROUTES: "remote" })).toThrow(/history and log/);
    // A directory path or a missing parent directory fails at loadConfig naming
    // the variable, not later as raw EISDIR/ENOENT when the DB opens after bind.
    expect(() => loadConfig({ SORTIE_MANAGER_HISTORY: dir })).toThrow(/SORTIE_MANAGER_HISTORY must name a regular file/);
    expect(() => loadConfig({ SORTIE_MANAGER_HISTORY: join(dir, "nope", "metrics.db") })).toThrow(/SORTIE_MANAGER_HISTORY parent directory does not exist/);
    // A symlink to a private regular file is refused at loadConfig naming the
    // variable: `statSync` follows it to the target's file, but the
    // `O_NOFOLLOW` open would refuse it ELOOP only after `Bun.serve` bound.
    const linkTarget = join(dir, "linked-target.db");
    writeFileSync(linkTarget, "", { mode: 0o600 });
    symlinkSync(linkTarget, join(dir, "linked.db"));
    expect(() => loadConfig({ SORTIE_MANAGER_HISTORY: join(dir, "linked.db") })).toThrow(/SORTIE_MANAGER_HISTORY must name a regular file, not a symlink/);
    // A dangling link too: its target is absent to `statSync`, but the open refuses it ELOOP all the same.
    symlinkSync(join(dir, "absent.db"), join(dir, "dangling.db"));
    expect(() => loadConfig({ SORTIE_MANAGER_HISTORY: join(dir, "dangling.db") })).toThrow(/SORTIE_MANAGER_HISTORY must name a regular file, not a symlink/);
    expect(loadConfig({ SORTIE_MANAGER_HISTORY: join(dir, "ok.db") }).history?.file).toBe(join(dir, "ok.db"));
    for (const params of [{ metric: "cpu FROM elsewhere" }, { range: "constructor" }, { ids: "invalid" }, { workload: "worker" }]) {
      expect(parseHistoryQuery(new URLSearchParams({ ids: a, ...params }))).toBeNull();
    }
    // The lookup term folds like the stored side (`label()`): a lone surrogate becomes the
    // U+FFFD the row was stored under, never a spelling no row can carry.
    const loneWorkload = (workload: string) => defined(parseHistoryQuery(new URLSearchParams({ ids: a, metric: "workloadCpu", workload }))).workload;
    expect(loneWorkload("a\ud800b")).toBe("a\uFFFDb");
    expect(loneWorkload("a\ud800b")).toBe(loneWorkload("a\uFFFDb"));
    // C1 controls strip like `launch.ts` names them: a remote comm/mount carrying
    // U+0085 (NEL) folds to the stored label with the control gone, never to itself.
    expect(loneWorkload("a\u0085b\u009fc")).toBe("abc");
    writeFileSync(file, "", { mode: 0o600 });
    symlinkSync(file, `${file}.link`);
    // ELOOP from the O_NOFOLLOW open: a symlink must refuse as not-a-regular-file,
    // not open through to the target as if it were the private DB itself.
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
    // The hourly cleanup runs on the event loop: a scan per dropped reading held it for 11 s of CPU with one machine and seven days.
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
