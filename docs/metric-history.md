# Metric history

Opt-in 7-day SQLite telemetry/alert store. Disabled until `SORTIE_MANAGER_HISTORY` is set.

## Enable

```sh
mkdir -p -m 700 "$HOME/.local/state/sortie-manager"
SORTIE_MANAGER_HISTORY="$HOME/.local/state/sortie-manager/metrics.sqlite" make run
```

Requires absolute path with existing private parent dir (`-wal`/`-shm` live alongside). Created `0600`; existing file must be regular, user-owned, `0600`. Records watched machines; for headless recording set `SORTIE_MANAGER_HISTORY_WATCH` (<=16 comma-separated session IDs; auto-retries unreachable; shares 1 SSH stream/machine with browser). UI release stops recording (remove ID before restart).

## Compare & alerts

- **History** (default: last 4 reporting sessions, 1h): pick <=8 sessions (incl. removed while retained), **Hour**/**Day**/**7 days**, and metric. Shared time axis/scale: line = mean, shading = peak, gray = missing; pointer/keyboard scrub (arrows, PgUp/Dn, Home/End). Alert markers on lanes (red diamond = full disk/OOM; amber ring = mem pressure/disconnect) and clickable **Alerts** list.
- **Metrics:** Whole machine (CPU, mem, disk R/W, net RX/TX, GPU busy %, VRAM % summed over devices reporting used+total, hottest GPU temp; missing stays missing). Per-process **Workload** (top 8 CPU processes; CPU sums matching command names as % of 1 core, >100% possible; mem sums RAM %, may double-count shared pages; outside top 8 = gaps; command name only, no args/env).
- **Alerts:** Once/episode at >=90% disk, >=10% mem pressure, OOM increment, disconnect. `SORTIE_MANAGER_ALERT_ROUTES`: `history` (default), `log` (stderr JSON), or `history,log` (browser toasts unaffected; `HISTORY_WATCH` records headless). Stored alerts prevent duplicate re-fire across restarts (`log`-only re-fires). Redacted before storage.

## Limits, backups & API

- **Limits:** 1 sample / 15 s slot (initial CPU-less replaced by first CPU sample); 7-day retention (pruned hourly); 256 MiB cap (65,536 pages: ~7d for 7×8 workloads, ~3d for 16; evicts oldest). Write errors log without interrupting live telemetry.
- **Backups:** WAL + `synchronous = FULL`. Never copy live DB directly; use `--backup-history` and `--verify-history` ([Recovery](recovery.md#back-up)).
- **API (cookie):** `GET /api/history?ids=...&range=...&metric=...[&workload=...][&alerts=1]`. `/metrics` never queries SQLite.
