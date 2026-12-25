# Persistent metric history

Set `SORTIE_MANAGER_HISTORY` to a SQLite file in a private directory you control. The directory must already exist. The manager creates the file with mode `0600` and accepts an existing regular file only when it is private and owned by the manager's user. Keep the whole directory private because SQLite creates WAL sidecars beside the database.

```sh
mkdir -p -m 700 "$HOME/.local/state/sortie-manager"
SORTIE_MANAGER_HISTORY="$HOME/.local/state/sortie-manager/metrics.sqlite" make run
```

History defaults to off. When enabled, it records sessions while their live stats streams run. To record with the browser closed, list up to 16 comma-separated session IDs in `SORTIE_MANAGER_HISTORY_WATCH`. Collectors share SSH streams with browser subscribers and retry unavailable configured sessions. Remove retired IDs before restarting the manager. Explicit release stops that session’s collection in the running manager.

The database saves one reading per session per 15-second slot. A fresh CPU reading can replace an initial gauge-only point in the same slot. Reads and recording trigger hourly cleanup of points and recorded alerts older than seven days. SQLite can reuse freed pages. The database is limited to 65,536 pages (256 MiB): about seven days of seven machines that show eight workloads each. At the limit the oldest readings and alerts make room for new ones. Storage failures are recorded in the local manager log. A write failure leaves live telemetry available. It runs in WAL mode with `synchronous = FULL` (`src/history.ts`), so a committed sample survives a crash, not only a clean shutdown: never back up the `.db` file alone while the manager runs (its `-wal` sidecar holds recent commits). Take a consistent snapshot with `MetricHistory.backup()` — or, offline from cron, `SORTIE_MANAGER_HISTORY=<db> bun src/server.ts --backup-history <dest>` (no sortie spawn; refuses to overwrite), prove an existing copy restorable read-only with `bun src/server.ts --verify-history <snapshot>` (exit 0 iff this build's restore open would accept it: privacy gate, `quick_check`, `foreign_key_check`, schema pin; exit 1 naming the first failure, file untouched), or stop the manager and copy the checkpointed `.db`. Restore procedure, retention bounds and RPO: [recovery](recovery.md).

## Compare machines and workloads

Open **History** in the fleet actions, tick up to eight sessions and choose the last hour, day or seven days. Past sessions stay selectable while their data is retained. Choose a metric to compare sessions on one time axis and one scale, one lane each: the line is the average per time bucket, the shade reaches the highest single reading, and gray marks buckets without readings. Each lane states its average and peak with their unit.

Point at a lane, or focus the playhead and press the arrow, Page Up, Page Down, Home or End keys, to read every lane at one moment. Recorded alerts appear on their lane (a red diamond for a full disk or a process killed for memory, an amber ring for memory pressure or a lost connection) and in a list whose entries move the playhead to them.

The host view includes CPU, memory, disk reads and writes, network in and out, GPU busy, GPU memory share and temperature. The live GPU card also shows VRAM used and total in MiB and the hottest GPU in °C. Both use the bounded NVIDIA query from the live collector. VRAM totals include devices with valid used and total readings. Missing fields remain unknown.

The workload selector shows process command names from each session's existing top-eight CPU sample. CPU adds the observed fraction of one core across processes with the same name, so it can exceed 100%. Memory sums the observed resident shares and may count shared pages more than once. A process outside the sampled top eight contributes no measurements. No process arguments or environment values are stored.

## Route alerts

Set `SORTIE_MANAGER_ALERT_ROUTES=history` to show incidents in the History dialog. This is the default with persistence enabled. Use `log` for structured local stderr events or `history,log` for both. Existing live machine toasts continue while the cockpit is watching that machine. Background collectors can route incidents without an open browser.

The recorded incidents cover filesystems reaching 90%, memory pressure reaching 10%, increasing OOM kill counts and collector disconnects. The collector suppresses repeated alerts during the same scan condition or outage. With the `history` route, a restart restores that state from the stored alerts. With `log` alone it starts empty. Alert details and process names use the manager's credential-pattern redaction.

The history dashboard reads the authenticated loopback `GET /api/history` endpoint. Its filters are `ids`, `range`, `metric`, optional `workload` and `alerts=1`. Anonymous Prometheus scrapes never query the database.
