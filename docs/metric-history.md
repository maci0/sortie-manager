# Metric history

The manager can keep a week of readings and alerts in a SQLite file, to compare machines over time. It is off until `SORTIE_MANAGER_HISTORY` names the file.

## Turn it on

```sh
mkdir -p -m 700 "$HOME/.local/state/sortie-manager"
SORTIE_MANAGER_HISTORY="$HOME/.local/state/sortie-manager/metrics.sqlite" make run
```

The path is absolute and its directory must exist. The manager creates the file with mode `0600`. It accepts a file that is already there only if it is a regular file, private, and owned by your user. Keep the directory private too, because SQLite puts its `-wal` and `-shm` files beside the database.

A machine is recorded while its live telemetry is read, which means while a browser looks at it. To record without a browser, list up to 16 session IDs in `SORTIE_MANAGER_HISTORY_WATCH`, separated by commas. The manager tries again when one of these machines cannot be reached. It uses one SSH stream for a machine, shared with the browsers that watch it. Releasing a machine in the page stops its recording. Take its ID out of the list before you start the manager again.

## Compare machines

Press **History** in the bar at the top. The dialog opens with the four sessions that reported last and the last hour. Tick up to eight sessions, and choose **Hour**, **Day** or **7 days** and a metric. A session that is gone can still be chosen while its readings are kept.

Every session has a lane. All lanes share one time axis and one scale. The line is the average for each step of time, the shade reaches up to the highest single reading, and gray marks steps without readings. Each lane states its average, its peak and their unit.

To read all lanes at one moment, point at a lane, or focus the playhead and press an arrow key, Page Up, Page Down, Home or End. An alert is marked on its lane: a red diamond for a full disk or a process killed for memory, an amber ring for memory pressure or a lost connection. The list **Alerts** below has the same alerts, and pressing one moves the playhead to it.

With **Workload** on **Whole machine**, the metrics are CPU, memory, disk reads and writes, network in and out, and for GPUs the busy time, the share of memory used and the hottest temperature. GPU memory adds up the devices that report both used and total memory. A missing reading stays missing and is never drawn as zero.

**Workload** can also be the name of a process. The readings come from the eight processes that use the most CPU, as on the machine's page. CPU adds up processes with the same name as shares of one core, so it can be above 100%. Memory adds up their shares of the RAM and can count shared pages more than once. While a process is not among those eight, it has no readings. The manager stores the command name only, no arguments and no environment.

## Alerts

An alert is recorded when a filesystem reaches 90%, memory pressure reaches 10%, the count of processes killed for memory goes up, or the telemetry of a machine disconnects. It is recorded once and not again while the same condition or outage lasts.

`SORTIE_MANAGER_ALERT_ROUTES` says where alerts go. `history` shows them in the dialog and is the default. `log` writes them as JSON lines to stderr. `history,log` does both. The messages on the page come in any case, for a machine that the page watches. With `SORTIE_MANAGER_HISTORY_WATCH`, alerts are recorded without an open browser.

After a restart, the manager knows from the stored alerts which conditions were already reported. With `log` alone no alert is stored, so it reports them again.

Alert texts and process names pass the redaction of credentials before they are stored.

## Limits

- One reading for each session and slot of 15 seconds. The first reading of a stream has no CPU value; one with CPU in the same slot replaces it.
- Seven days. Once an hour, while something is recorded or read, older readings and alerts are deleted. SQLite uses their space again.
- 256 MiB (65,536 pages). That is about seven days for seven machines with eight workloads each, or three days for sixteen. At the limit the oldest readings and alerts make room.

If the file cannot be written, the log says so and live telemetry goes on.

## Copies

Do not copy the file while the manager runs: the newest readings are in the `-wal` file beside it. The database uses WAL with `synchronous = FULL`, so a stored reading survives a crash. `--backup-history` writes a consistent snapshot, also while the manager runs, and `--verify-history` checks one without changing it. [Recovery](recovery.md#back-up) has the commands and the way back.

## The API

`GET /api/history` needs the session cookie. Its filters are `ids`, `range`, `metric`, optionally `workload`, and `alerts=1`. The `/metrics` page for Prometheus never reads the database.
