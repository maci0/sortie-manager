# Metric history

Opt-in 7-day SQLite retention of telemetry readings and alerts for cross-machine comparison. Disabled until `SORTIE_MANAGER_HISTORY` is set.

## Enable

```sh
mkdir -p -m 700 "$HOME/.local/state/sortie-manager"
SORTIE_MANAGER_HISTORY="$HOME/.local/state/sortie-manager/metrics.sqlite" make run
```

Path must be absolute with an existing parent directory. Created `0600`; existing files must be regular, user-owned, and private (`0600`). Keep the parent directory private too (SQLite writes `-wal` and `-shm` alongside).

Machines record while streamed by a browser. For headless recording, list up to 16 comma-separated session IDs in `SORTIE_MANAGER_HISTORY_WATCH` (auto-retries unreachable machines; shares one SSH stream per machine with browser viewers). Releasing a machine in the UI stops its recording; remove its ID before restarting.

## Compare machines

Open **History** in the header (defaults to last 4 reporting sessions, 1 hour). Select up to 8 sessions (including removed sessions while data remains), **Hour** / **Day** / **7 days**, and a metric.

Each session renders a lane sharing one time axis and scale: line = bucket mean, shading = peak, gray = missing; each lane lists mean, peak, and unit.

Scrub all lanes simultaneously by pointer or keyboard (arrows, Page Up/Down, Home, End). Alert markers appear on lanes (red diamond = full disk or OOM kill; amber ring = memory pressure or disconnect) and in **Alerts** below (click jumps playhead).

- **Whole machine:** CPU, memory, disk R/W, network RX/TX, GPU busy %, VRAM % (summed across devices reporting both used and total), hottest GPU temp. Missing values stay missing (never zero).
- **Per process (Workload):** Sourced from the top 8 CPU processes. CPU sums matching command names as % of one core (can exceed 100%); memory sums RAM % (may double-count shared pages). Processes outside top 8 have gaps. Stores command name only (no args/env).

## Alerts

Recorded once per episode for >=90% disk, >=10% memory pressure, OOM kill increment, or telemetry disconnect.

`SORTIE_MANAGER_ALERT_ROUTES`: `history` (default, stored for UI), `log` (JSON lines to stderr), or `history,log`. Live browser toasts still fire for watched machines. `SORTIE_MANAGER_HISTORY_WATCH` records alerts headless.

Across restarts, stored alerts prevent duplicate re-firing (`log`-only mode does not persist state and re-fires). Alert text and process names are redacted before storage.

## Limits

- Resolution: 1 sample per session per 15 s slot (a slot's initial CPU-less sample is replaced by the first CPU sample in that slot).
- Retention: 7 days, pruned hourly during writes/reads (space reused by SQLite).
- Cap: 256 MiB (65,536 pages — ~7 days for 7 machines × 8 workloads, or ~3 days for 16); evicts oldest readings/alerts when full.

Write failures are logged without interrupting live telemetry.

## Backups

Never copy a live DB directly (recent writes live in `-wal`). Uses WAL + `synchronous = FULL` for crash durability. Use `--backup-history` for online consistent snapshots and `--verify-history` for read-only verification ([Recovery](recovery.md#back-up)).

## API

`GET /api/history` (session cookie required): query params `ids`, `range`, `metric`, optional `workload`, `alerts=1`. Prometheus `/metrics` never queries SQLite.
