import { defined } from "../defined.ts";
import { ageOf } from "./clock.ts";
import { Database, constants as sqlite, type Statement } from "bun:sqlite";
import { constants, closeSync, existsSync, fsyncSync, fstatSync, lstatSync, openSync, statSync, unlinkSync, writeFileSync, type Stats } from "node:fs";
import { dirname, isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
import { errnoCode } from "./errno.ts";
import { errFields, logLine } from "./log.ts";
import { SESSION_ID } from "./session.ts";
import { hasInvisible } from "../invisible.ts";
import { DISK_FULL_PCT, MEMORY_PRESSURE_PCT } from "../pct.ts";
import { redact } from "./redact.ts";
import { replaceLoneSurrogates, truncateUtf8, utf8ByteLengthCapped } from "./text.ts";
import type { Metrics } from "./stats.ts";

const DAY_MS = 86400000;
const RETENTION_MS = 7 * DAY_MS;
/** SQLite schema pin (`PRAGMA user_version`): bumped only with a schema change below. An existing file with any other version is refused, so an incompatible file or snapshot fails at startup instead of being misread; a fresh 0-byte file gets the current version. One exception: files from 0.10.0 and earlier predate the pin and have version 0. One whose tables are exactly `PRE_PIN_TABLES` is adopted and restamped, so an upgrade needs no manual migration. See `docs/recovery.md`. */
export const HISTORY_SCHEMA_VERSION = 1;
/** The tables of 0.10.0, which this build creates unchanged below. A version-0 file that lacks one, or has another, is not such a database and is refused. */
const PRE_PIN_TABLES = ["history_alert", "history_host", "history_workload"] as const;
const SAMPLE_MS = 15000;
const ORPHAN_WINDOW_MS = 600000;
const RANGE_MS = { "1h": 3600000, "24h": DAY_MS, "7d": RETENTION_MS };
const HOST_FIELDS = {
  cpu: "cpu", memory: "memory", diskRead: "disk_read", diskWrite: "disk_write",
  networkIn: "net_rx", networkOut: "net_tx", gpu: "gpu", gpuMemory: "gpu_mem", gpuTemperature: "gpu_temp",
};
const WORK_FIELDS = { workloadCpu: "cpu", workloadMemory: "memory" };

export type HistoryConfig = { file: string; watch: string[]; routes: Set<"history" | "log"> };
/** Disks per sample that can raise an alert, and alerts of unlisted ones that are kept. */
const MAX_DISKS = 32;
type AlertKind = "disk-full" | "memory-pressure" | "oom" | "disconnect";

export function historyConfig(file: string | undefined, watch: string | undefined, routes: string | undefined): HistoryConfig | undefined {
  if (!file) {
    // `loadConfig` passes a variable that is set but blank as "": that is refused too.
    if (watch !== undefined || routes !== undefined) throw new Error("SORTIE_MANAGER_HISTORY must be set to configure history collection or alert routes");
    return undefined;
  }
  // A watch list that is set but names no session ("" or only separators) would silently collect
  // nothing with history on. Unset means no watch list, the documented default.
  if (watch?.split(",").map((id) => id.trim()).every((id) => id === "")) {
    throw new Error("SORTIE_MANAGER_HISTORY_WATCH must list up to 16 valid session IDs");
  }
  if (!isAbsolute(file) || file.includes("\0")) throw new Error("SORTIE_MANAGER_HISTORY must be an absolute database path");
  // An invisible character in the path would name another file than the one the operator sees.
  if (hasInvisible(file)) throw new Error("SORTIE_MANAGER_HISTORY contains control or invisible characters");
  // Refuse a directory, a missing parent and a symlink here, with the variable's name:
  // `privateDatabase` opens the file only after the listener is up and would fail with a bare
  // EISDIR, ENOENT or ELOOP. It checks mode, owner and link count itself.
  let st: ReturnType<typeof statSync> | undefined;
  try {
    st = statSync(file);
  } catch (e) {
    if (errnoCode(e) !== "ENOENT") throw new Error(`SORTIE_MANAGER_HISTORY is not a usable database path (${errnoCode(e) ?? "error"})`, { cause: e });
    try {
      if (!statSync(dirname(file)).isDirectory()) throw new Error("SORTIE_MANAGER_HISTORY parent is not a directory", { cause: e });
    } catch (parentErr) {
      // Name the cause unless it is the error thrown just above: a permission or loop failure is
      // not a missing parent.
      const inner = parentErr instanceof Error && parentErr.message !== "SORTIE_MANAGER_HISTORY parent is not a directory" ? parentErr.message : null;
      throw new Error(inner ? `SORTIE_MANAGER_HISTORY parent directory does not exist (${inner})` : "SORTIE_MANAGER_HISTORY parent directory does not exist", { cause: parentErr });
    }
  }
  // `statSync` above follows a symlink, `lstatSync` does not: a link is refused whatever its target.
  if (lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error("SORTIE_MANAGER_HISTORY must name a regular file, not a symlink");
  if (st !== undefined && !st.isFile()) {
    throw new Error("SORTIE_MANAGER_HISTORY must name a regular file, not a directory");
  }
  // Empty segments (a trailing comma) are dropped, and the cap of 16 counts distinct ids.
  const ids = [...new Set((watch?.split(",").map((id) => id.trim()).filter((id) => id !== "") ?? []))];
  if (ids.length > 16 || ids.some((id) => !SESSION_ID.test(id))) throw new Error("SORTIE_MANAGER_HISTORY_WATCH must list up to 16 valid session IDs");
  const destinations = new Set<"history" | "log">();
  for (const route of (routes ?? "history").split(",").map((part) => part.trim()).filter((part) => part !== "")) {
    if (route !== "history" && route !== "log") throw new Error("SORTIE_MANAGER_ALERT_ROUTES accepts history and log");
    destinations.add(route);
  }
  // A value that is set but selects no route is refused, neither read as "nowhere" nor as the
  // default. Unset means `history`, the documented default.
  if (routes !== undefined && destinations.size === 0) throw new Error("SORTIE_MANAGER_ALERT_ROUTES accepts history and log");
  return { file, watch: ids, routes: destinations };
}

/**
 * Prove that `privateDatabase` would accept a history file, for `--verify-history`
 * (`docs/recovery.md`). It makes the same checks: the file is regular, single-link, user-owned
 * and closed to group and others, and `quick_check`, `foreign_key_check` and the schema pin pass.
 * A version-0 file with exactly `PRE_PIN_TABLES` passes, since the next real open restamps it.
 * The open is readonly, so a live file is never restamped or checkpointed under a running
 * manager, and nothing is created beside a file that has no `-wal`. Throws the first failure.
 */
export function verifyHistoryFile(path: string): void {
  if (!isAbsolute(path) || path.includes("\0")) throw new Error("history verify source must be an absolute path");
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) {
      throw new Error("SORTIE_MANAGER_HISTORY needs a private, user-owned database file");
    }
    if ((stat.mode & 0o600) !== 0o600) throw new Error("history verify source is read-only: a restore needs mode 0600");
    if (stat.size === 0) throw new Error("history verify source is empty");
  } finally { closeSync(fd); }
  // A stopped database keeps its WAL header, and a plain readonly open of one creates `-wal` and `-shm`
  // beside it, or fails where it cannot (macOS, see `backup`). With no `-wal` there is no log to read
  // and `immutable` skips both; a live file has one and opens normally.
  const db = existsSync(`${path}-wal`) ? new Database(path, { readonly: true })
    : new Database(`${pathToFileURL(path).href}?immutable=1`, sqlite.SQLITE_OPEN_READONLY | sqlite.SQLITE_OPEN_URI);
  try {
    const bad = db.query<(string | number), []>("PRAGMA quick_check").all()
      .map((r) => Object.values(r)[0])
      .filter((v) => v !== "ok");
    if (bad.length) throw new Error(`history verify failed integrity check: ${String(bad[0])}`);
    const fk = db.query("PRAGMA foreign_key_check").get();
    if (fk) throw new Error(`history verify failed foreign key check: ${String(Object.values(fk)[0])}`);
    const version = db.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version;
    const prePin = version === 0
      && db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()
        .map((row) => row.name).join(",") === PRE_PIN_TABLES.join(",");
    if (version !== HISTORY_SCHEMA_VERSION && !prePin) {
      throw new Error(`history verify schema version ${version ?? "unreadable"} does not match expected ${HISTORY_SCHEMA_VERSION}; restore a snapshot written by this build`);
    }
  } finally { db.close(); }
}

/** `ts` stamps log lines with the server's wall clock. */
function privateDatabase(path: string, ts?: () => number): Database {
  const fd = openSync(path, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  let stat: Stats;
  // Closed before SQLite opens the file: closing any descriptor of a file drops every POSIX lock the process holds on it. Without
  // SQLite's lock, another program that opens and closes the database takes the live `-wal` away, and the readings written after that.
  try { stat = fstatSync(fd); } finally { closeSync(fd); }
  if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) {
    throw new Error("SORTIE_MANAGER_HISTORY needs a private, user-owned database file");
  }
  const db = new Database(path);
  try {
    // Apple's SQLite keeps `-wal` and `-shm` after the last close unless told not to: a stopped database is one file.
    db.fileControl(sqlite.SQLITE_FCNTL_PERSIST_WAL, 0);
    // Check an existing file before any write: `CREATE TABLE IF NOT EXISTS` can succeed on a
    // corrupt file whose reads fail later, and new rows in a damaged file make it harder to
    // recover. `quick_check` verifies the b-tree structure, not every index row.
    if (stat.size > 0) {
      const bad = db.query<(string | number), []>("PRAGMA quick_check").all()
        .map((r) => Object.values(r)[0])
        .filter((v) => v !== "ok");
      if (bad.length) throw new Error(`SORTIE_MANAGER_HISTORY database failed integrity check: ${String(bad[0])}`);
      // An orphan `history_workload` row (a partial restore, or another tool's delete) passes
      // `quick_check`.
      const fk = db.query("PRAGMA foreign_key_check").get();
      if (fk) throw new Error(`SORTIE_MANAGER_HISTORY database failed foreign key check: ${String(Object.values(fk)[0])}`);
      // The schema pin: see HISTORY_SCHEMA_VERSION.
      const version = db.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version;
      if (version !== HISTORY_SCHEMA_VERSION) {
        const prePin = version === 0
          && db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()
            .map((row) => row.name).join(",") === PRE_PIN_TABLES.join(",");
        if (!prePin) {
          throw new Error(`SORTIE_MANAGER_HISTORY schema version ${version ?? "unreadable"} does not match expected ${HISTORY_SCHEMA_VERSION}; restore a snapshot written by this build`);
        }
        db.exec(`PRAGMA user_version = ${HISTORY_SCHEMA_VERSION}`);
        logLine("warn", "history database adopted: pre-pin schema restamped", { file: path, fromVersion: 0, toVersion: HISTORY_SCHEMA_VERSION }, undefined, ts);
      }
    } else {
      db.exec(`PRAGMA user_version = ${HISTORY_SCHEMA_VERSION}`);
    }
    // Foreign keys stay off: for each deleted reading the cascade walks every workload row of its session (see `discard`).
    db.exec(`
      PRAGMA busy_timeout = 100;
      PRAGMA max_page_count = 65536;
      PRAGMA foreign_keys = OFF;
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      BEGIN;
      CREATE TABLE IF NOT EXISTS history_host (
        session TEXT NOT NULL, at INTEGER NOT NULL, cpu REAL, memory REAL,
        disk_read REAL, disk_write REAL, net_rx REAL, net_tx REAL, gpu REAL, gpu_mem REAL, gpu_temp REAL,
        PRIMARY KEY (session, at)
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS history_host_at ON history_host(at);
      CREATE TABLE IF NOT EXISTS history_workload (
        session TEXT NOT NULL, at INTEGER NOT NULL, name TEXT NOT NULL, cpu REAL NOT NULL, memory REAL,
        PRIMARY KEY (session, name, at),
        FOREIGN KEY (session, at) REFERENCES history_host(session, at) ON DELETE CASCADE
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS history_workload_host ON history_workload(session, at);
      CREATE TABLE IF NOT EXISTS history_alert (
        seq INTEGER PRIMARY KEY, at INTEGER NOT NULL, session TEXT NOT NULL, kind TEXT NOT NULL, detail TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS history_alert_at ON history_alert(at);
      COMMIT;
    `);
    return db;
  } catch (error) {
    // A failing close must not replace the error the operator needs.
    try { db.close(); } catch (closeErr) {
      logLine("warn", "history database close failed after open failure", { file: path, ...errFields(closeErr), cause: errFields(error).error }, undefined, ts);
    }
    throw error;
  }
}

// A negative `used` is malformed and reads as missing; clamped, it would be stored as a real 0%.
const percent = (used: number | null, total: number | null) =>
  used !== null && total !== null && Number.isFinite(used) && Number.isFinite(total) && used >= 0 && total > 0 ? Math.min(100, (used / total) * 100) : null;
// A non-finite reading is missing. SQLite binds NaN as NULL but stores Infinity as an infinite REAL.
const finiteOrNull = (v: number | null): number | null => (v !== null && Number.isFinite(v) ? v : null);
// C1 controls (U+0080 to U+009F) too: nobody could type a label that holds U+0085 into a query.
// eslint-disable-next-line no-control-regex -- match control bytes explicitly at the input boundary
const stripControls = (value: string) => value.replace(/[\x00-\x1f\x7f-\x9f]/g, "");
// How a name is stored, less the cut in `label`; a lookup folds its term the same way.
const foldedLabel = (value: string) => redact(replaceLoneSurrogates(stripControls(value)).normalize("NFC"));
const label = (value: string) => truncateUtf8(foldedLabel(value), 80);

type HistoryQuery = { ids: string[]; range: number; field: string; workload: string | null; alerts: boolean };

export function parseHistoryQuery(q: URLSearchParams): HistoryQuery | null {
  const ids = [...new Set(q.get("ids")?.split(",") ?? [])];
  // `Object.hasOwn`, since `RANGE_MS["constructor"]` would find the prototype's.
  const rangeKey = q.get("range") ?? "1h";
  const range = Object.hasOwn(RANGE_MS, rangeKey) ? RANGE_MS[rangeKey as keyof typeof RANGE_MS] : null;
  const metric = q.get("metric") ?? "cpu";
  // Fold the term as the stored name was, so an NFD spelling ("Cafe\u0301") finds the NFC row
  // ("Café"). A term longer than a stored name can be is refused below.
  const rawWorkload = q.get("workload") || null;
  const workload = rawWorkload ? foldedLabel(rawWorkload) || null : null;
  const fields = workload ? WORK_FIELDS : HOST_FIELDS;
  if (range === null || !Object.hasOwn(fields, metric) ||
      ids.length > 8 || ids.some((id) => !SESSION_ID.test(id)) || (workload && utf8ByteLengthCapped(workload, 80) > 80)) return null;
  const field = fields[metric as keyof typeof fields];
  return { ids, range, field, workload, alerts: q.get("alerts") === "1" };
}

export type HistoryResult = {
  sessions: { id: string; at: number }[];
  workloads: { name: string }[];
  /** `count` readings make up `value`, their average. */
  points: { id: string; bucket: number; count: number; value: number | null; peak: number | null }[];
  events: { at: number; id: string; kind: AlertKind; detail: string }[];
  start: number;
  step: number;
  buckets: number;
};

type Incident = { uptime: number; oom: number | null; active: Set<string>; down: boolean; seenMono: number; seenWall: number; savedAt: number | null; savedHasCpu: boolean };

export class MetricHistory {
  private readonly db: Database;
  private readonly incidents = new Map<string, Incident>();
  private readonly emit: (session: string, kind: AlertKind, detail: string) => void;
  private readonly ts: (() => number) | undefined;
  private readonly mono: () => number;
  private readonly routes: HistoryConfig["routes"];
  // Prepared once, since `sample()` runs for every telemetry frame of every watched machine.
  private readonly insertAlert: Statement;
  private readonly insertHost: Statement;
  private readonly deleteWorkload: Statement;
  private readonly insertWorkload: Statement;
  private readonly pruneWorkload: Statement;
  private readonly pruneHost: Statement;
  private readonly pruneAlert: Statement;
  private readonly oldestHost: Statement<{ at: number | null }, []>;
  private readonly selectSessions: Statement<HistoryResult["sessions"][number], [number, number]>;
  private readonly workloadsStmts = new Map<number, Statement<HistoryResult["workloads"][number], (string | number)[]>>();
  private readonly pointsStmts = new Map<string, Statement<HistoryResult["points"][number], (string | number)[]>>();
  private readonly eventsStmts = new Map<number, Statement<HistoryResult["events"][number], (string | number)[]>>();
  private readonly discardTx: (before: number) => void;
  private readonly sampleTx: (
    session: string,
    now: number,
    at: number,
    pending: { kind: AlertKind; detail: string }[],
    m: Metrics,
    cpuVal: number | null,
  ) => void;
  private lastPrune: number | null = null;

  constructor(config: HistoryConfig, emit: (session: string, kind: AlertKind, detail: string) => void, ts?: () => number, mono: () => number = () => performance.now()) {
    this.ts = ts;
    this.mono = mono;
    this.db = privateDatabase(config.file, ts);
    this.routes = config.routes;
    this.emit = emit;
    this.insertAlert = this.db.query("INSERT INTO history_alert(at,session,kind,detail) VALUES (?,?,?,?)");
    this.insertHost = this.db.query(`INSERT INTO history_host VALUES (?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(session, at) DO UPDATE SET
          cpu=excluded.cpu, memory=excluded.memory, disk_read=excluded.disk_read, disk_write=excluded.disk_write,
          net_rx=excluded.net_rx, net_tx=excluded.net_tx, gpu=excluded.gpu, gpu_mem=excluded.gpu_mem, gpu_temp=excluded.gpu_temp
        WHERE history_host.cpu IS NULL AND excluded.cpu IS NOT NULL`);
    // `INDEXED BY`: with no table statistics SQLite picks the primary key, which narrows by session alone.
    this.deleteWorkload = this.db.query("DELETE FROM history_workload INDEXED BY history_workload_host WHERE session = ? AND at = ?");
    this.insertWorkload = this.db.query(`INSERT INTO history_workload VALUES (?,?,?,?,?) ON CONFLICT DO UPDATE SET
          cpu = excluded.cpu, memory = excluded.memory`);
    this.pruneWorkload = this.db.query(`DELETE FROM history_workload INDEXED BY history_workload_host
        WHERE session IN (SELECT DISTINCT session FROM history_host WHERE at < ?1) AND at < ?1`);
    this.pruneHost = this.db.query("DELETE FROM history_host WHERE at < ?");
    this.pruneAlert = this.db.query("DELETE FROM history_alert WHERE at < ?");
    this.oldestHost = this.db.query("SELECT MIN(at) AS at FROM history_host");
    // The recursive query finds the distinct sessions by seeks on the primary key: a GROUP BY scans
    // every host row (52 ms for 16 sessions over 7 days, against 0.05 ms). Alerts are few, and
    // `history_alert_at` covers their range.
    this.selectSessions = this.db.query<HistoryResult["sessions"][number], [number, number]>(`
      SELECT id, MAX(at) AS at FROM (
        WITH RECURSIVE s(session) AS (
          SELECT MIN(session) FROM history_host
          UNION ALL
          SELECT (SELECT MIN(session) FROM history_host WHERE session > s.session) FROM s WHERE s.session IS NOT NULL
        )
        SELECT s.session AS id, (SELECT MAX(at) FROM history_host h WHERE h.session = s.session AND h.at >= ?) AS at FROM s WHERE s.session IS NOT NULL AND at IS NOT NULL
        UNION ALL SELECT session AS id, MAX(at) AS at FROM history_alert WHERE at >= ? GROUP BY session
      ) GROUP BY id ORDER BY at DESC, id LIMIT 100`);
    this.discardTx = this.db.transaction((before: number) => {
      this.pruneWorkload.run(before);
      this.pruneHost.run(before);
      this.pruneAlert.run(before);
    });
    this.sampleTx = this.db.transaction((
      session: string,
      now: number,
      at: number,
      pending: { kind: AlertKind; detail: string }[],
      m: Metrics,
      cpuVal: number | null,
    ) => {
      if (this.routes.has("history")) for (const p of pending) this.insertAlert.run(now, session, p.kind, p.detail);
      const saved = this.insertHost.run(
        session, at, cpuVal, percent(m.memUsedKiB, m.memTotalKiB), finiteOrNull(m.diskReadBps), finiteOrNull(m.diskWriteBps),
        finiteOrNull(m.netRxBps), finiteOrNull(m.netTxBps), finiteOrNull(m.gpuPct), percent(m.gpuMemoryUsedMiB, m.gpuMemoryTotalMiB), finiteOrNull(m.gpuTemperatureC),
      );
      if (!saved.changes) return;
      this.deleteWorkload.run(session, at);
      // One reading per workload name: two `worker` pids at 80 and 40 are stored as 120. The rows of
      // this bucket were deleted above, so a repeated frame replaces them and adds nothing.
      const workload = new Map<string, { cpu: number; mem: number | null }>();
      for (const p of m.top) {
        const name = label(p.comm);
        if (!name) continue;
        // `history_workload.cpu` is NOT NULL: storing a missing reading would fail the whole sample.
        const cpu = finiteOrNull(p.cpu);
        if (cpu === null) continue;
        const mem = finiteOrNull(p.mem);
        const held = workload.get(name);
        if (!held) workload.set(name, { cpu, mem });
        else {
          held.cpu = Number.isFinite(held.cpu + cpu) && Math.abs(held.cpu + cpu) < 1e308 ? held.cpu + cpu : held.cpu;
          held.mem = held.mem === null || mem === null ? null : Math.abs(held.mem + mem) < 1e308 ? held.mem + mem : held.mem;
        }
      }
      for (const [name, held] of workload) this.insertWorkload.run(session, at, name, held.cpu, held.mem);
    });
    // Without the history route no alert is stored, so any in the file are from an earlier setting.
    if (!this.routes.has("history")) return;
    // Restore each session's incident from its stored alerts, or a restart would alert again on a
    // condition that is still active. The first fresh sample without the condition clears it.
    // `ORDER BY seq`: for `oom` the last row sets the baseline, so it must be the newest one, or a
    // frame with the latest count would alert again.
    // A stored reading newer than the disconnect proves that outage ended, so the next one must alert.
    const recovered = this.db.query<unknown, [string, number]>("SELECT 1 FROM history_host WHERE session = ? AND at > ? LIMIT 1");
    for (const row of this.db.query<{ session: string; kind: AlertKind; detail: string; at: number }, []>(
      "SELECT session, kind, detail, at FROM history_alert WHERE seq IN (SELECT MAX(seq) FROM history_alert GROUP BY session, kind, detail) ORDER BY seq",
    ).all()) {
      const state = this.incident(row.session, row.at);
      if (row.kind === "disconnect") state.down = recovered.get(row.session, row.at) === null;
      else if (row.kind === "memory-pressure") state.active.add("memory");
      // The detail is `${mount} is ${pct}% full`. Split at the LAST " is ": a mount may contain one
      // ("/media/My is Disk").
      else if (row.kind === "disk-full") state.active.add(`disk:${row.detail.slice(0, row.detail.lastIndexOf(" is "))}`);
      else if (row.kind === "oom") {
        const count = Number(row.detail.slice("Kernel OOM kills increased to ".length));
        if (Number.isSafeInteger(count) && count >= 0) state.oom = count;
      }
      state.seenWall = Math.max(state.seenWall, row.at);
    }
  }

  close(): void {
    const fin = (s: { finalize(): void }) => { try { s.finalize(); } catch { /* already finalized */ } };
    for (const s of [
      this.insertAlert, this.insertHost, this.deleteWorkload, this.insertWorkload,
      this.pruneWorkload, this.pruneHost, this.pruneAlert, this.oldestHost, this.selectSessions,
    ]) fin(s);
    for (const s of this.workloadsStmts.values()) fin(s);
    for (const s of this.pointsStmts.values()) fin(s);
    for (const s of this.eventsStmts.values()) fin(s);
    this.workloadsStmts.clear();
    this.pointsStmts.clear();
    this.eventsStmts.clear();
    this.db.close();
  }

  /** Consistent snapshot of the whole database at `dest` (mode `0600`, must not exist), safe to copy off-host while the manager runs; a plain file copy of the live DB and its WAL is not. Before it returns, the written bytes are verified with the checks of `privateDatabase` and fsynced, so a power loss cannot leave a torn copy. The parent directory is fsynced where the filesystem allows it; a refusal logs a warning, and then only the file's name may be lost. A failure unlinks `dest`: a torn file would pass for a snapshot until the restore. See `docs/recovery.md`. */
  backup(dest: string): void {
    if (!isAbsolute(dest) || dest.includes("\0")) throw new Error("history backup destination must be an absolute path");
    const bytes = this.db.serialize();
    // The live file is WAL, and so is the serialized header (bytes 18/19 = 2).
    // A readonly open of a WAL file with no `-shm` beside it fails with
    // SQLITE_CANTOPEN on macOS's system SQLite, so the verify below and
    // `verifyHistoryFile` could not read a fresh snapshot. Stamp it rollback
    // journal (1/1); `privateDatabase` switches a restored copy back to WAL.
    bytes[18] = 1;
    bytes[19] = 1;
    // Never overwrites: the caller gets the EEXIST as it is.
    const fd0 = openSync(dest, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    let fd = fd0;
    try {
      writeFileSync(fd, bytes);
      fsyncSync(fd);
      closeSync(fd);
      fd = -1;
      const verify = new Database(dest, { readonly: true });
      try {
        const bad = verify.query<(string | number), []>("PRAGMA quick_check").all()
          .map((r) => Object.values(r)[0])
          .filter((v) => v !== "ok");
        if (bad.length) throw new Error(`history backup failed integrity check: ${String(bad[0])}`);
        const fk = verify.query("PRAGMA foreign_key_check").get();
        if (fk) throw new Error(`history backup failed foreign key check: ${String(Object.values(fk)[0])}`);
        const version = verify.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version;
        if (version !== HISTORY_SCHEMA_VERSION) throw new Error(`history backup schema version ${version ?? "unreadable"} does not match expected ${HISTORY_SCHEMA_VERSION}`);
      } finally {
        try { verify.close(); } catch (closeErr) {
          logLine("warn", "history backup verify close failed", { dest, ...errFields(closeErr) }, undefined, this.ts);
        }
      }
      try {
        const dfd = openSync(dirname(dest), constants.O_RDONLY);
        try { fsyncSync(dfd); } finally { closeSync(dfd); }
      } catch (e) {
        logLine("warn", "history backup directory fsync failed; file fsync stands", { dest, ...errFields(e) }, undefined, this.ts);
      }
    } catch (e) {
      if (fd >= 0) { try { closeSync(fd); } catch { /* keep the original failure */ } }
      try { unlinkSync(dest); } catch { /* partial file may already be gone */ }
      throw e;
    }
  }

  private incident(session: string, now: number): Incident {
    let state = this.incidents.get(session);
    const monoNow = this.mono();
    if (!state) state = { uptime: 0, oom: null, active: new Set(), down: false, seenMono: monoNow, seenWall: now, savedAt: null, savedHasCpu: false };
    // Insert again, so the cap below drops the session seen longest ago: a machine that is still
    // sampled must not lose its state to a flood of ids and alert again.
    this.incidents.delete(session);
    this.incidents.set(session, state);
    // Age for the sweep in `prune` is measured on the monotonic clock: a forward step of the wall
    // clock would drop a live incident and alert again, a backward step would keep it for good.
    state.seenMono = monoNow;
    state.seenWall = now;
    if (this.incidents.size > 512) this.incidents.delete(defined(this.incidents.keys().next().value));
    return state;
  }

  disconnect(session: string, now: number): void {
    const state = this.incident(session, now);
    if (state.down) return;
    this.prune(now);
    // Store first, then notify: a restart restores `down` from the row, so a notification whose
    // insert failed would be sent again. A failed insert leaves `down` false, and the next
    // disconnect tries both again.
    if (this.routes.has("history")) this.write(() => { this.insertAlert.run(now, session, "disconnect", "Telemetry disconnected"); });
    state.down = true;
    if (this.routes.has("log")) this.emit(session, "disconnect", "Telemetry disconnected");
  }

  sample(session: string, now: number, m: Metrics): void {
    const state = this.incident(session, now);
    // Before the write: a database at its page cap fails every insert, so a cleanup that waits for one never runs.
    this.prune(now);
    // Alerts go out only after the transaction commits, as in `disconnect`. If the write fails, the
    // state must go back, or the next sample would not raise them.
    const prior = { uptime: state.uptime, oom: state.oom, active: new Set(state.active), down: state.down };
    const pending: { kind: AlertKind; detail: string }[] = [];
    const active = new Set<string>();
    // A malformed uptime is missing. A negative one would read as a reboot and alert again; NaN or
    // Infinity as the baseline would hide every later reboot.
    if (Number.isFinite(m.uptimeS) && m.uptimeS >= 0) {
      if (m.uptimeS < state.uptime) { state.active.clear(); state.oom = null; }
      state.uptime = m.uptimeS;
    }
    state.down = false;
    const disks = m.fs.slice(0, MAX_DISKS).map((disk) => ({ key: `disk:${label(disk.mount)}`, fill: percent(disk.usedKiB, disk.sizeKiB) }));
    const listed = new Set(disks.map((disk) => disk.key));
    // A disk that `df` left out this time is unknown, not emptied, so its guard stays (as for PSI below).
    for (const key of state.active) if (key.startsWith("disk:") && !listed.has(key) && active.size < MAX_DISKS) active.add(key);
    for (const { key, fill } of disks) {
      if (fill === null || fill < DISK_FULL_PCT) continue;
      active.add(key);
      if (!state.active.has(key)) pending.push({ kind: "disk-full", detail: `${key.slice(5)} is ${Math.floor(fill)}% full` });
    }
    // A missing or malformed PSI reading is unknown, not cleared: only a valid one below the
    // threshold ends the incident, or the next sample under pressure would alert again.
    if (m.psi.memory !== null && m.psi.memory !== undefined && Number.isFinite(m.psi.memory) && m.psi.memory >= 0 && m.psi.memory <= 100) {
      if (m.psi.memory >= MEMORY_PRESSURE_PCT) {
        active.add("memory");
        if (!state.active.has("memory")) pending.push({ kind: "memory-pressure", detail: `Memory pressure reached ${MEMORY_PRESSURE_PCT}%` });
      }
    } else if (state.active.has("memory")) active.add("memory");
    // The same for a kill count that is missing or not a whole number.
    if (m.oomKills !== null && Number.isSafeInteger(m.oomKills) && m.oomKills >= 0) {
      if (state.oom !== null && m.oomKills > state.oom) pending.push({ kind: "oom", detail: `Kernel OOM kills increased to ${m.oomKills}` });
      state.oom = m.oomKills;
    }
    state.active = active;

    // The wall clock, since stamps must outlive a restart. A clock that steps back reaches an earlier
    // bucket again: `insertHost` keeps a row that already has a CPU value.
    const at = Math.floor(now / SAMPLE_MS) * SAMPLE_MS;
    const cpuVal = finiteOrNull(m.cpuPct);
    // When this 15 s bucket is already committed with non-null CPU (or with null CPU and this
    // sample is also null) and no alerts are pending, `insertHost` makes zero changes and workload
    // rows are untouched. Skip the `synchronous = FULL` write transaction entirely.
    if (pending.length === 0 && state.savedAt === at && (state.savedHasCpu || cpuVal === null)) return;
    try {
      this.write(() => this.sampleTx(session, now, at, pending, m, cpuVal));
      state.savedAt = at;
      state.savedHasCpu = cpuVal !== null;
    } catch (e) {
      state.uptime = prior.uptime;
      state.oom = prior.oom;
      state.active = prior.active;
      state.down = prior.down;
      throw e;
    }
    if (this.routes.has("log")) for (const p of pending) this.emit(session, p.kind, p.detail);
  }

  private prune(now: number): void {
    // Retention follows the wall clock of the stored stamps, so a forward step prunes as that much
    // elapsed time would. Hourly, by the absolute gap since the last run: after a step back, a next
    // run scheduled ahead would not come until the clock had caught up.
    if (!Number.isFinite(now)) return;
    if (this.lastPrune !== null && Math.abs(now - this.lastPrune) < 3600000) return;
    this.lastPrune = now;
    this.discard(now - RETENTION_MS);
    const monoNow = this.mono();
    for (const [id, state] of this.incidents) if (ageOf(monoNow, state.seenMono) >= ORPHAN_WINDOW_MS) this.incidents.delete(id);
  }

  /** Runs one write. At the page limit the oldest ten minutes of readings and alerts make room: refusing the write would
   *  lose every new reading and `log` alert until the oldest rows expire, days later. Ten, so that little is lost and the
   *  delete, which blocks the event loop, stays short. */
  private write(run: () => void): void {
    for (;;) {
      try { run(); return; } catch (e) {
        const oldest = errnoCode(e) === "SQLITE_FULL" ? this.oldestHost.get()?.at ?? null : null;
        if (oldest === null) throw e;
        this.discard(oldest + 600000);
      }
    }
  }

  /** One cutoff and one commit for all tables: a workload row without its reading fails the check at the next open, and
   *  the constructor reads a disconnect with no later reading as an outage still open. */
  private discard(before: number): void {
    this.discardTx(before);
    for (const state of this.incidents.values()) {
      if (state.savedAt !== null && state.savedAt < before) {
        state.savedAt = null;
        state.savedHasCpu = false;
      }
    }
  }

  /** `intervalS`: the telemetry interval. A bucket that is shorter than the way from one stored reading to the next stays empty, and the line breaks there. */
  read(query: HistoryQuery, now: number, intervalS = 0): HistoryResult {
    this.prune(now);
    const { ids, range, workload, alerts } = query;
    const since = now - range;
    const step = Math.max((Math.floor(intervalS * 1000 / SAMPLE_MS) + 1) * SAMPLE_MS, range / 120);
    // The grid starts at `since`. Aligned to the epoch it could start almost a whole step later, and
    // `buckets` would be up to one short of the range.
    const start = since;
    const columns = workload ? Object.values(WORK_FIELDS) : Object.values(HOST_FIELDS);
    if (!columns.includes(query.field)) throw new Error("invalid history metric");
    const cutoff = now - RETENTION_MS;
    const sessions = this.selectSessions.all(cutoff, cutoff);
    const count = ids.length;
    let workloads: HistoryResult["workloads"] = [];
    let points: HistoryResult["points"] = [];
    let events: HistoryResult["events"] = [];
    if (count > 0) {
      let wStmt = this.workloadsStmts.get(count);
      if (!wStmt) {
        const slots = ids.map(() => "?").join(",");
        wStmt = this.db.query<HistoryResult["workloads"][number], (string | number)[]>(
          `SELECT name FROM history_workload WHERE session IN (${slots}) AND at >= ? GROUP BY name ORDER BY COUNT(*) DESC, name LIMIT 50`,
        );
        this.workloadsStmts.set(count, wStmt);
      }
      workloads = wStmt.all(...ids, since);

      const pKey = `${count}:${workload ? "w" : "h"}:${query.field}`;
      let pStmt = this.pointsStmts.get(pKey);
      if (!pStmt) {
        const slots = ids.map(() => "?").join(",");
        pStmt = this.db.query<HistoryResult["points"][number], (string | number)[]>(`
          SELECT session AS id, CAST((at - ?) / ? AS INTEGER) AS bucket, COUNT(${query.field}) AS count, AVG(${query.field}) AS value, MAX(${query.field}) AS peak
          FROM ${workload ? "history_workload" : "history_host"}
          WHERE session IN (${slots}) AND at >= ? AND at <= ? ${workload ? "AND name = ?" : ""}
          GROUP BY session, bucket ORDER BY session, bucket
        `);
        this.pointsStmts.set(pKey, pStmt);
      }
      points = pStmt.all(start, step, ...ids, since, now, ...(workload ? [workload] : []));

      if (alerts) {
        let eStmt = this.eventsStmts.get(count);
        if (!eStmt) {
          const slots = ids.map(() => "?").join(",");
          eStmt = this.db.query<HistoryResult["events"][number], (string | number)[]>(`
            SELECT at, session AS id, kind, detail FROM history_alert WHERE session IN (${slots}) AND at >= ? AND at <= ?
            ORDER BY at DESC, seq DESC LIMIT 100
          `);
          this.eventsStmts.set(count, eStmt);
        }
        events = eStmt.all(...ids, since, now);
      }
    }
    return { sessions, workloads, points, events, start, step, buckets: Math.floor((now - start) / step) + 1 };
  }
}
