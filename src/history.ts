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
import { redact } from "./redact.ts";
import { replaceLoneSurrogates, truncateUtf8, utf8ByteLengthCapped } from "./text.ts";
import type { Metrics } from "./stats.ts";

const DAY_MS = 86400000;
const RETENTION_MS = 7 * DAY_MS;
/** SQLite schema pin (`PRAGMA user_version`): bumped only with a schema change below. Existing files with any other version refuse to open, so a future incompatible schema (or a snapshot from a different build) fails loudly at startup instead of being silently migrated, truncated, or misread; a fresh 0-byte file adopts the current version. One compat window: a version-0 file whose tables match this schema exactly (a 0.10.0-and-earlier live file or snapshot, which predate the pin) is adopted and restamped instead of refused, so an upgrade needs no manual migration; any other version-0 shape still refuses. See `docs/recovery.md`. */
export const HISTORY_SCHEMA_VERSION = 1;
/** Tables a pre-pin (version-0) file must already have, exactly, to be adopted: the 0.10.0 schema, which this build creates unchanged below (`CREATE TABLE IF NOT EXISTS`). A version-0 file missing one, or carrying any other table, is not a 0.10.0 database and refuses like any wrong version. */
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
    // An explicitly empty routes/watch value is still a configured dependent:
    // loadConfig passes a present-but-blank watch/routes through as "" (its
    // trim would otherwise collapse it to unset), and "" here must refuse
    // like a named value without HISTORY, not read as unset.
    if (watch !== undefined || routes !== undefined) throw new Error("SORTIE_MANAGER_HISTORY must be set to configure history collection or alert routes");
    return undefined;
  }
  // Present-but-empty watch ("" from loadConfig's blank pass-through, or a
  // separators-only list) names no session to collect: refuse like the
  // alert-routes twin below instead of silently collecting nothing with
  // history on. Absent (undefined) keeps the documented no-watch default.
  if (watch?.split(",").map((id) => id.trim()).every((id) => id === "")) {
    throw new Error("SORTIE_MANAGER_HISTORY_WATCH must list up to 16 valid session IDs");
  }
  if (!isAbsolute(file) || file.includes("\0")) throw new Error("SORTIE_MANAGER_HISTORY must be an absolute database path");
  // An invisible in the path names a byte-distinct file from the documented spelling
  // (loadConfig refuses the same in its other path values); fail here naming the variable.
  if (hasInvisible(file)) throw new Error("SORTIE_MANAGER_HISTORY contains control or invisible characters");
  // Fail here, at loadConfig, naming the variable: a path naming a directory or
  // whose parent does not exist otherwise passes validation, binds, and fails
  // only when MetricHistory opens it — raw EISDIR/ENOENT with no variable named,
  // after the listener is already up. An existing regular file is left to the
  // 0600/owner/nlink gate in privateDatabase (it runs at first open either way).
  let st: ReturnType<typeof statSync> | undefined;
  try {
    st = statSync(file);
  } catch (e) {
    if (errnoCode(e) !== "ENOENT") throw new Error(`SORTIE_MANAGER_HISTORY is not a usable database path (${errnoCode(e) ?? "error"})`, { cause: e });
    try {
      if (!statSync(dirname(file)).isDirectory()) throw new Error("SORTIE_MANAGER_HISTORY parent is not a directory", { cause: e });
    } catch (parentErr) {
      // Name the inner cause when it is not our own "not a directory" verdict:
      // a permission or loop failure reads differently from a missing parent.
      const inner = parentErr instanceof Error && parentErr.message !== "SORTIE_MANAGER_HISTORY parent is not a directory" ? parentErr.message : null;
      throw new Error(inner ? `SORTIE_MANAGER_HISTORY parent directory does not exist (${inner})` : "SORTIE_MANAGER_HISTORY parent directory does not exist", { cause: parentErr });
    }
  }
  // A symlink names its target's file to `statSync` but `MetricHistory` opens
  // with `O_NOFOLLOW` and refuses it ELOOP only after `Bun.serve` has bound:
  // refuse it here, at loadConfig naming the variable, like the directory
  // case below — `lstatSync` never follows, so the link itself is refused
  // even when its target is a private regular file or does not exist.
  if (lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error("SORTIE_MANAGER_HISTORY must name a regular file, not a symlink");
  if (st !== undefined && !st.isFile()) {
    throw new Error("SORTIE_MANAGER_HISTORY must name a regular file, not a directory");
  }
  // Drop empty segments before validating and capping, like the trimmed
  // whole value above: a trailing comma or a blank segment beside a real id
  // is not a session id, and a duplicated id must not spend a slot of the
  // 16-id cap (the cap is on distinct sessions collected, the deduped watch
  // list is what runs). A present list of only empty segments refused
  // above; absent (undefined) keeps the documented no-watch default.
  const ids = [...new Set((watch?.split(",").map((id) => id.trim()).filter((id) => id !== "") ?? []))];
  if (ids.length > 16 || ids.some((id) => !SESSION_ID.test(id))) throw new Error("SORTIE_MANAGER_HISTORY_WATCH must list up to 16 valid session IDs");
  const destinations = new Set<"history" | "log">();
  for (const route of (routes ?? "history").split(",").map((part) => part.trim()).filter((part) => part !== "")) {
    if (route !== "history" && route !== "log") throw new Error("SORTIE_MANAGER_ALERT_ROUTES accepts history and log");
    destinations.add(route);
  }
  // A routes value present but selecting nothing (empty, whitespace-only, or
  // separators-only) is not the default: name it instead of silently
  // recording alerts nowhere — or, symmetrically, at the default destination.
  // Absent (undefined) keeps the documented `history` default.
  if (routes !== undefined && destinations.size === 0) throw new Error("SORTIE_MANAGER_ALERT_ROUTES accepts history and log");
  return { file, watch: ids, routes: destinations };
}

/**
 * Prove a history file restorable without opening it for write.
 * `quick_check`, `foreign_key_check`, and the schema pin (`PRAGMA
 * user_version` vs `HISTORY_SCHEMA_VERSION`, with the same pre-pin
 * adoption window as `privateDatabase`: version 0 carrying exactly the
 * current tables counts restorable, since the next real open restamps
 * it) must all pass. The file must also pass the privacy gate (regular,
 * single-link, user-owned, 0600-masked), so a snapshot copied loose-mode,
 * hardlinked, or elsewhere-owned fails here, at verify time, instead of
 * at restore. The open is readonly, so a live file verified while the
 * manager runs is never restamped or checkpointed under it, and nothing is
 * created beside a file that has no `-wal`. Throws naming the first
 * failure; returns void. This is the recurring restore-proof primitive
 * behind `--verify-history` (`docs/recovery.md`): the scheduled job
 * checks exactly what the restore open (`privateDatabase`) checks,
 * minus the restamp/migrate writes a verify must never make.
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

/** `ts` stamps the open-path adoption line (the server passes its wall clock, so a seeded run replays it byte-for-byte); omitted, `logLine` falls back to the real wall clock. */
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
    // A restored snapshot (or a torn live file) must prove itself before
    // any write lands on it: `CREATE TABLE IF NOT EXISTS` on a corrupt
    // page can succeed while later reads fail mid-traffic, and silently
    // appending to a damaged file turns a recoverable restore into
    // unrecoverable mix. `quick_check` verifies the b-tree structure
    // (not every index row); run only when the file already had bytes,
    // since a fresh 0-byte file has no pages to verify.
    if (stat.size > 0) {
      const bad = db.query<(string | number), []>("PRAGMA quick_check").all()
        .map((r) => Object.values(r)[0])
        .filter((v) => v !== "ok");
      if (bad.length) throw new Error(`SORTIE_MANAGER_HISTORY database failed integrity check: ${String(bad[0])}`);
      // `quick_check` proves pages/indexes, not referential integrity: an
      // orphan `history_workload` row (a partial restore, or another
      // tool's delete) passes it while mis-joining later. Refuse it at
      // open here, and at `backup()` below — a snapshot is only
      // restorable if this open would accept it.
      const fk = db.query("PRAGMA foreign_key_check").get();
      if (fk) throw new Error(`SORTIE_MANAGER_HISTORY database failed foreign key check: ${String(Object.values(fk)[0])}`);
      // Schema-version pin: a file from another build (or a future
      // incompatible schema) must not be silently adopted by the
      // `CREATE TABLE IF NOT EXISTS` below and read as this build's
      // shape. One compat window: 0.10.0-and-earlier files predate the
      // pin (`user_version` 0) but carry this build's exact tables, so
      // adopt and restamp them rather than stranding a routine upgrade
      // at startup; a version-0 file with any other table set is not a
      // 0.10.0 database (another tool, a partial restore) and refuses.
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
    // `db.close()` must not mask the open failure: a close throw here would
    // replace the schema/integrity cause the operator needs. Close best-effort
    // and name a secondary failure beside the primary.
    try { db.close(); } catch (closeErr) {
      logLine("warn", "history database close failed after open failure", { file: path, ...errFields(closeErr), cause: errFields(error).error }, undefined, ts);
    }
    throw error;
  }
}

// A negative used counter is malformed, not a real 0% (clamping it stored a false zero
// in the history DB): missing reads null end to end, like the resources panel. Over-full
// still clamps to 100.
const percent = (used: number | null, total: number | null) =>
  used !== null && total !== null && Number.isFinite(used) && Number.isFinite(total) && used >= 0 && total > 0 ? Math.min(100, (used / total) * 100) : null;
// A non-finite reading is missing telemetry, never a stored value: SQLite binds
// NaN as NULL but Infinity as an infinite REAL, which then reads back into
// JSON/alert math as a non-finite point. `sample()` takes remote-derived
// metrics, so every number it stores passes here first.
const finiteOrNull = (v: number | null): number | null => (v !== null && Number.isFinite(v) ? v : null);
// C1 (U+0080-U+009F) too, like the control checks in `launch.ts`: a remote comm or
// mount carrying U+0085 (NEL) must not store a label no other path can spell back.
// eslint-disable-next-line no-control-regex -- match control bytes explicitly at the input boundary
const stripControls = (value: string) => value.replace(/[\x00-\x1f\x7f-\x9f]/g, "");
// Clean lone surrogates before folding, like the stored side (`label()` cuts via
// `truncateUtf8`, which replaces them): a lookup term still carrying one must fold to the
// U+FFFD spelling the row was stored under, not to itself.
const foldedLabel = (value: string) => redact(replaceLoneSurrogates(stripControls(value)).normalize("NFC"));
const label = (value: string) => truncateUtf8(foldedLabel(value), 80);

type HistoryQuery = { ids: string[]; range: number; field: string; workload: string | null; alerts: boolean };

export function parseHistoryQuery(q: URLSearchParams): HistoryQuery | null {
  const ids = [...new Set(q.get("ids")?.split(",") ?? [])];
  // Own-key membership via `Object.hasOwn` first: a bare `RANGE_MS[range]`
  // read resolves `toString`/`constructor`/`__proto__` through the prototype
  // to a function/object, naming a range no caller chose instead of refusing.
  const rangeKey = q.get("range") ?? "1h";
  const range = Object.hasOwn(RANGE_MS, rangeKey) ? RANGE_MS[rangeKey as keyof typeof RANGE_MS] : null;
  const metric = q.get("metric") ?? "cpu";
  // Stored names are `label()` output: NFC, controls stripped, redacted, cut to 80 UTF-8 bytes.
  // Fold the lookup term the same way (minus the cut, kept as the length gate below) so an NFD
  // spelling ("Cafe\u0301") hits the NFC row ("Café") instead of missing the exact `name = ?`.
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

type Incident = { uptime: number; oom: number | null; active: Set<string>; down: boolean; seenMono: number; seenWall: number };

export class MetricHistory {
  private readonly db: Database;
  private readonly incidents = new Map<string, Incident>();
  private readonly emit: (session: string, kind: AlertKind, detail: string) => void;
  private readonly ts: (() => number) | undefined;
  private readonly mono: () => number;
  private readonly routes: HistoryConfig["routes"];
  // Fixed SQL prepared once per instance: `sample()` runs per telemetry frame per
  // watched machine, so re-preparing its transaction's statements every call was
  // per-sample string-keyed lookups in the write loop. The query-shaped statements
  // in `read()` vary by id count/field, so they stay per-call (one prepare each).
  private readonly insertAlert: Statement;
  private readonly insertHost: Statement;
  private readonly deleteWorkload: Statement;
  private readonly insertWorkload: Statement;
  private readonly pruneWorkload: Statement;
  private readonly pruneHost: Statement;
  private readonly pruneAlert: Statement;
  private readonly oldestHost: Statement<{ at: number | null }, []>;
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
    // Plain upsert, not an accumulation: `sample()` deletes the bucket's rows
    // before inserting, so a repeat of the same bucket replaces, never adds.
    this.insertWorkload = this.db.query(`INSERT INTO history_workload VALUES (?,?,?,?,?) ON CONFLICT DO UPDATE SET
          cpu = excluded.cpu, memory = excluded.memory`);
    this.pruneWorkload = this.db.query(`DELETE FROM history_workload INDEXED BY history_workload_host
        WHERE session IN (SELECT DISTINCT session FROM history_host WHERE at < ?1) AND at < ?1`);
    this.pruneHost = this.db.query("DELETE FROM history_host WHERE at < ?");
    this.pruneAlert = this.db.query("DELETE FROM history_alert WHERE at < ?");
    this.oldestHost = this.db.query("SELECT MIN(at) AS at FROM history_host");
    // Without the history route no alert is stored, so any in the file are from an earlier setting.
    if (!this.routes.has("history")) return;
    // Re-running a sample after a crash-restart (or a long drop) must not
    // re-notify a condition the stored ledger says is already active: prime
    // each watched session's in-memory incident from its newest stored alert,
    // so the dedup guard in `sample()`/`disconnect()` sees the condition the
    // way a never-restarted process would. Seeded `down`/`active` are cleared
    // by the first fresh sample that shows the condition gone (zero `active`
    // keys also clear `oom` once a count reads back), so a pre-restart
    // incident that has genuinely cleared is not suppressed past that sample.
    // `seenMono` keeps the alert's monotonic reading so the 512-incident eviction and the
    // orphan prune order this entry by its last real evidence, not startup; `seenWall` keeps
    // the stored stamp (its only cross-restart meaning) until a fresh sample refreshes both.
    // `ORDER BY seq`: the OOM baseline below is last-write-wins over the
    // newest-per-detail rows, so iteration order must be alert order — an
    // unordered scan seeds whichever count the scan reaches last, and a
    // replayed frame at the true latest count re-alerts after restart.
    // A stored reading newer than the disconnect proves that outage ended, so the next one must alert.
    const recovered = this.db.query<unknown, [string, number]>("SELECT 1 FROM history_host WHERE session = ? AND at > ? LIMIT 1");
    for (const row of this.db.query<{ session: string; kind: AlertKind; detail: string; at: number }, []>(
      "SELECT session, kind, detail, at FROM history_alert WHERE seq IN (SELECT MAX(seq) FROM history_alert GROUP BY session, kind, detail) ORDER BY seq",
    ).all()) {
      const state = this.incident(row.session, row.at);
      if (row.kind === "disconnect") state.down = recovered.get(row.session, row.at) === null;
      else if (row.kind === "memory-pressure") state.active.add("memory");
      // The detail is `${mount} is ${pct}% full`: take the mount at the LAST " is " (the
      // separator before the digits), not the first: a mount path containing " is "
      // ("/media/My is Disk") split at its first occurrence restored a truncated mount,
      // so the primed guard never matched the live key and the alert re-fired on restart.
      else if (row.kind === "disk-full") state.active.add(`disk:${row.detail.slice(0, row.detail.lastIndexOf(" is "))}`);
      // An `oom` detail carries its count ("Kernel OOM kills increased to N"):
      // seed the baseline so a replayed count reads as unchanged, not an increase.
      else if (row.kind === "oom") {
        const count = Number(row.detail.slice("Kernel OOM kills increased to ".length));
        if (Number.isSafeInteger(count) && count >= 0) state.oom = count;
      }
      state.seenWall = Math.max(state.seenWall, row.at);
    }
  }

  close(): void { this.db.close(); }

  /** Consistent snapshot of the whole database at `dest` (mode `0600`, must not exist), safe to copy off-host while the manager runs; a plain file copy of the live DB/WAL pair is not. The snapshot is verified (`quick_check` on the written bytes) and fsynced — file always, parent directory where the filesystem allows it (a refusal logs a warn and the name's durability is the only thing lost, like `fsyncDir` in profiles.ts) — before returning, so a power loss after a successful backup cannot leave a torn or zero-length copy. A write that fails partway unlinks its partial destination: a torn file left behind would read as a valid snapshot to `ls`/age checks and only fail at restore. See `docs/recovery.md`. */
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
    // Refuse-overwrite is the contract (also the EEXIST case): the open
    // error surfaces verbatim, so a scheduler can tell "already taken"
    // from other failures.
    const fd0 = openSync(dest, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    let fd = fd0;
    try {
      writeFileSync(fd, bytes);
      fsyncSync(fd);
      closeSync(fd);
      fd = -1;
      // Verify the bytes actually written, not the in-memory source: a short
      // write or a bad page must fail the backup here, where the caller can
      // alert and retry, not at the next restore.
      const verify = new Database(dest, { readonly: true });
      try {
        const bad = verify.query<(string | number), []>("PRAGMA quick_check").all()
          .map((r) => Object.values(r)[0])
          .filter((v) => v !== "ok");
        if (bad.length) throw new Error(`history backup failed integrity check: ${String(bad[0])}`);
        // FK violations pass `quick_check` but refuse at `privateDatabase`
        // open, so a snapshot carrying one is unrestorable by construction:
        // fail the backup here instead (the catch below unlinks the
        // partial destination, so no good-looking copy survives).
        const fk = verify.query("PRAGMA foreign_key_check").get();
        if (fk) throw new Error(`history backup failed foreign key check: ${String(Object.values(fk)[0])}`);
        // Same schema pin as the open path: a snapshot whose version does
        // not match this build could not be restored by it, so the backup
        // must fail here (and unlink its partial destination below)
        // instead of landing as a good-looking copy that refuses at
        // restore time.
        const version = verify.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version;
        if (version !== HISTORY_SCHEMA_VERSION) throw new Error(`history backup schema version ${version ?? "unreadable"} does not match expected ${HISTORY_SCHEMA_VERSION}`);
      } finally {
        try { verify.close(); } catch (closeErr) {
          logLine("warn", "history backup verify close failed", { dest, ...errFields(closeErr) }, undefined, this.ts);
        }
      }
      // Fsync the parent directory so the new name itself survives power
      // loss (same guarantee profiles.ts gives a rename); best-effort on
      // filesystems that refuse directory fsync.
      try {
        const dfd = openSync(dirname(dest), constants.O_RDONLY);
        try { fsyncSync(dfd); } finally { closeSync(dfd); }
      } catch (e) {
        // Directory fsync unsupported (or failed): the file fsync above stands,
        // like profiles.ts fsyncDir. Name it: a silently skipped directory fsync
        // reads as a durable snapshot across power loss when the name may not be.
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
    if (!state) state = { uptime: 0, oom: null, active: new Set(), down: false, seenMono: monoNow, seenWall: now };
    // Re-insert so the cap eviction below drops the least-recently-seen session,
    // not the first inserted: an actively sampled machine must not lose its
    // dedup guard to a flood of one-shot ids and re-alert its live condition.
    this.incidents.delete(session);
    this.incidents.set(session, state);
    // `seenMono` is the orphan prune's elapsed clock: a wall-clock step (a forward
    // NTP step would read as hours of age and evict a live dedup guard, re-alerting
    // an active condition; a back step would pin it forever) must not move it. The
    // production caller passes the server's monotonic clock; the default above keeps
    // the test seam honest (a stepped test wall clock reads as no elapsed time here).
    state.seenMono = monoNow;
    state.seenWall = now;
    if (this.incidents.size > 512) this.incidents.delete(defined(this.incidents.keys().next().value));
    return state;
  }

  disconnect(session: string, now: number): void {
    const state = this.incident(session, now);
    if (state.down) return;
    this.prune(now);
    // Ledger first, notification second: the history row is the dedup proof a
    // restart seeds `down` from, so the log emit runs only once that row is
    // durable. Emitting first (the old order) notified, then failed the insert,
    // and a redelivery after restart — no row to seed from — notified again.
    // A failed insert leaves `down` false, so the redelivered disconnect
    // retries the pair exactly once.
    if (this.routes.has("history")) this.write(() => { this.insertAlert.run(now, session, "disconnect", "Telemetry disconnected"); });
    state.down = true;
    if (this.routes.has("log")) this.emit(session, "disconnect", "Telemetry disconnected");
  }

  sample(session: string, now: number, m: Metrics): void {
    const state = this.incident(session, now);
    // Before the write: a database at its page cap fails every insert, so a cleanup that waits for one never runs.
    this.prune(now);
    // Snapshot the dedup guard before this sample mutates it: alerts are queued
    // below and emitted only after the transaction commits (ledger-first, like
    // `disconnect`), so a failed write must restore the guard — otherwise the
    // advanced guard suppresses the alert on redelivery (lost notification),
    // while emitting before the write (the old order) duplicated it.
    const prior = { uptime: state.uptime, oom: state.oom, active: new Set(state.active), down: state.down };
    const pending: { kind: AlertKind; detail: string }[] = [];
    const active = new Set<string>();
    // A malformed uptime (negative or non-finite) is missing
    // telemetry like every stored column (`finiteOrNull`/`percent` below): it must not
    // read as a reboot (a negative stamp clears the incident guards and re-alerts the
    // same conditions this sample) nor poison the reboot baseline (NaN/Infinity made
    // every later `m.uptimeS < state.uptime` false forever, suppressing the genuine
    // next reboot). Only a finite non-negative reading moves the baseline.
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
      if (fill === null || fill < 90) continue;
      active.add(key);
      if (!state.active.has(key)) pending.push({ kind: "disk-full", detail: `${key.slice(5)} is ${Math.floor(fill)}% full` });
    }
    // A missing PSI read (null, or a malformed non-finite/negative/out-of-range reading
    // `parseSample` would never emit but a crafted `Metrics` can) is unknown, not
    // cleared: keep a live guard so the next pressured sample does not re-alert the
    // same incident (mirrors the OOM guard below, which a null count likewise leaves
    // untouched). Only a finite reading in the PSI percentage range below threshold
    // clears it, via the rebuilt `active` set; `>= 10` alone read NaN/negative as
    // below-threshold (cleared, then re-alerted) and Infinity as pressured.
    if (m.psi.memory !== null && m.psi.memory !== undefined && Number.isFinite(m.psi.memory) && m.psi.memory >= 0 && m.psi.memory <= 100) {
      if (m.psi.memory >= 10) {
        active.add("memory");
        if (!state.active.has("memory")) pending.push({ kind: "memory-pressure", detail: "Memory pressure reached 10%" });
      }
    } else if (state.active.has("memory")) active.add("memory");
    // A kill count is a whole non-negative number (the `parseSample` rule): a fractional,
    // negative or non-finite reading is missing, never an increase to alert on nor a
    // baseline to compare the next whole count against.
    if (m.oomKills !== null && Number.isSafeInteger(m.oomKills) && m.oomKills >= 0) {
      if (state.oom !== null && m.oomKills > state.oom) pending.push({ kind: "oom", detail: `Kernel OOM kills increased to ${m.oomKills}` });
      state.oom = m.oomKills;
    }
    state.active = active;

    // `now` is the wall clock (`ts()` in server.ts): the stamp must persist across restarts
    // and read back against later wall clocks, so a monotonic reading cannot be stored here.
    // A step back therefore reuses an earlier bucket; the ON CONFLICT guard below keeps a
    // valued row from being overwritten by the stepped-back sample.
    const at = Math.floor(now / SAMPLE_MS) * SAMPLE_MS;
    try {
    this.write(this.db.transaction(() => {
      // Alerts join the host transaction: either the ledger rows and the sample
      // land together, or neither does — the emit below then runs only for a
      // committed incident, and a failed write restores the guard snapshot so
      // the redelivered frame re-derives the same pending alerts once.
      if (this.routes.has("history")) for (const p of pending) this.insertAlert.run(now, session, p.kind, p.detail);
      const saved = this.insertHost.run(
        session, at, finiteOrNull(m.cpuPct), percent(m.memUsedKiB, m.memTotalKiB), finiteOrNull(m.diskReadBps), finiteOrNull(m.diskWriteBps),
        finiteOrNull(m.netRxBps), finiteOrNull(m.netTxBps), finiteOrNull(m.gpuPct), percent(m.gpuMemoryUsedMiB, m.gpuMemoryTotalMiB), finiteOrNull(m.gpuTemperatureC),
      );
      if (!saved.changes) return;
      this.deleteWorkload.run(session, at);
      // Aggregate one frame's pids by workload name first (two `worker` pids
      // are one workload reading, 80+40), then store that sum once: a repeat
      // of the same frame in this bucket replaces the row instead of adding
      // to it again.
      const workload = new Map<string, { cpu: number; mem: number | null }>();
      for (const p of m.top) {
        const name = label(p.comm);
        if (!name) continue;
        // `history_workload.cpu` is NOT NULL: a non-finite workload cpu is a
        // missing reading, so the row is skipped whole instead of throwing
        // the sample's transaction (NaN binds as NULL and failed the
        // constraint; the server's try/catch then dropped every sample).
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
    }));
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
    // Retention runs on the wall clock, which persists across restarts in the stored
    // stamps (see `sample`), so a forward step (bad NTP, a future-dated snapshot)
    // prunes exactly as that much elapsed time would — the two are indistinguishable
    // here. A step back must not pin the sweep, though: scheduling the next prune at
    // stepped-future + 1 h would freeze retention (and the orphan sweep below) until
    // real time repassed the stepped reading, however long the step was. Trigger on
    // the absolute gap since the last sweep instead: either direction re-prunes
    // promptly at the current reading, hourly in honest time.
    if (!Number.isFinite(now)) return;
    if (this.lastPrune !== null && Math.abs(now - this.lastPrune) < 3600000) return;
    this.lastPrune = now;
    this.discard(now - RETENTION_MS);
    // DB retention stays wall-clock (stored stamps persist across restarts, above), but the
    // in-memory orphan sweep measures elapsed time and so reads the monotonic stamp: a
    // forward wall step evicted live guards (re-alerting active conditions) and a back
    // step pinned them, either way for the step's size. `ageOf` floors a backwards
    // monotonic reading (an injected test clock) at no age.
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
    this.db.transaction(() => {
      this.pruneWorkload.run(before);
      this.pruneHost.run(before);
      this.pruneAlert.run(before);
    })();
  }

  /** `intervalS`: the telemetry interval. A bucket that is shorter than the way from one stored reading to the next stays empty, and the line breaks there. */
  read(query: HistoryQuery, now: number, intervalS = 0): HistoryResult {
    this.prune(now);
    const { ids, range, workload, alerts } = query;
    const since = now - range;
    const step = Math.max((Math.floor(intervalS * 1000 / SAMPLE_MS) + 1) * SAMPLE_MS, range / 120);
    // Anchor the grid at `since`, not at the host epoch: an epoch-aligned `start` can run
    // almost a whole step past `since` (same-time-yesterday splits across a fall-back, or a
    // mid-step wall-clock step back), leaving the first bucket empty while `since` itself is
    // already outside it; `buckets` is then up to one short of the range. Anchoring also
    // keeps a stepped clock's rows from landing one bucket past the end below.
    const start = since;
    const columns = workload ? Object.values(WORK_FIELDS) : Object.values(HOST_FIELDS);
    if (!columns.includes(query.field)) throw new Error("invalid history metric");
    const slots = ids.map(() => "?").join(",");
    const cutoff = now - RETENTION_MS;
    // The host leg walks distinct sessions by PK seeks (readings per session are
    // one PK row each): GROUP BY over the retention window SCANned every host
    // row per read (measured 52 ms over a full 16-session/7-day set, 0.05 ms
    // seeked). The alert leg keeps its `at >= ?` range search: alerts are sparse
    // and `history_alert_at` covers the range.
    const sessions = this.db.query<HistoryResult["sessions"][number], [number, number]>(`
      SELECT id, MAX(at) AS at FROM (
        WITH RECURSIVE s(session) AS (
          SELECT MIN(session) FROM history_host
          UNION ALL
          SELECT (SELECT MIN(session) FROM history_host WHERE session > s.session) FROM s WHERE s.session IS NOT NULL
        )
        SELECT s.session AS id, (SELECT MAX(at) FROM history_host h WHERE h.session = s.session AND h.at >= ?) AS at FROM s WHERE s.session IS NOT NULL AND at IS NOT NULL
        UNION ALL SELECT session AS id, MAX(at) AS at FROM history_alert WHERE at >= ? GROUP BY session
      ) GROUP BY id ORDER BY at DESC, id LIMIT 100`).all(cutoff, cutoff);
    const workloads = ids.length ? this.db.query<HistoryResult["workloads"][number], (string | number)[]>(`SELECT name FROM history_workload WHERE session IN (${slots}) AND at >= ? GROUP BY name ORDER BY COUNT(*) DESC, name LIMIT 50`).all(...ids, since) : [];
    const points = ids.length ? this.db.query<HistoryResult["points"][number], (string | number)[]>(`
      SELECT session AS id, CAST((at - ?) / ? AS INTEGER) AS bucket, COUNT(${query.field}) AS count, AVG(${query.field}) AS value, MAX(${query.field}) AS peak
      FROM ${workload ? "history_workload" : "history_host"}
      WHERE session IN (${slots}) AND at >= ? AND at <= ? ${workload ? "AND name = ?" : ""}
      GROUP BY session, bucket ORDER BY session, bucket
    `).all(start, step, ...ids, since, now, ...(workload ? [workload] : [])) : [];
    const events = alerts && ids.length ? this.db.query<HistoryResult["events"][number], (string | number)[]>(`
      SELECT at, session AS id, kind, detail FROM history_alert WHERE session IN (${slots}) AND at >= ? AND at <= ?
      ORDER BY at DESC, seq DESC LIMIT 100`).all(...ids, since, now) : [];
    return { sessions, workloads, points, events, start, step, buckets: Math.floor((now - start) / step) + 1 };
  }
}
