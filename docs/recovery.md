# Recovery

Runbook for startup failures, restores, and backups. Substitute `sortie-manager` for `bun src/server.ts` with `make build`. Stop server with Ctrl-C or `SIGTERM`.

## Startup failures

Final stderr JSON line gives `msg` + `error` (exit `2` = config, `1` = other):
- `invalid configuration` — see errors below.
- `cannot run sortie schema` — put `sortie` on `PATH` or set absolute `SORTIE_MANAGER_SORTIE`.
- `cannot read sortie schema` — install supported `sortie` ([README](../README.md)).
- `cannot bind` — port in use or <1024; free port or change `SORTIE_MANAGER_PORT`.
- `cannot open history database` — see [Restore history](#restore-history).

Common `invalid configuration` causes:
- `SORTIE_MANAGER_PROFILES_DIR is not a private directory` → `chmod 700`.
- `SORTIE_MANAGER_HISTORY parent directory does not exist` → create dir / mount volume.
- `SORTIE_MANAGER_HISTORY must name a regular file, not a symlink` → replace symlink with regular file.
- `SORTIE_MANAGER_NOMAD must point to a valid absolute Nomad catalog file (ENOENT|ELOOP|invalid catalog)` → restore catalog/`tlsDir`/`tokenFile` together, replace symlinks, fix disallowed keys ([Nomad](nomad.md)), or `chmod 600` catalog with `token`, `cli-key.pem`, `tokenFile`.
- `… is not a known configuration variable` → fix typo/retired var (check `.env*`).

Server never ignores broken config or downgrades TLS to HTTP.

## Restore history

`cannot open history database` errors:
- `… needs a private, user-owned database file` → `chown`, copy (`nlink > 1`), or `chmod 600`.
- `… failed integrity check` / `failed foreign key check` / `file is not a database` → corrupt; restore snapshot.
- `… schema version N does not match expected 1` → run matching version or restore matching snapshot.

Steps:
1. Verify snapshot read-only (online-safe): `bun src/server.ts --verify-history /path/to/snapshot.db` (exit 0 `history verify ok` / exit 1 `history verify failed`).
2. Stop server.
3. Quarantine damaged DB + `-wal`/`-shm`: `mkdir -m 700 /path/to/damaged && mv /path/to/metrics.db* /path/to/damaged/`.
4. Install snapshot in private dir and restart: `install -m 600 /path/to/snapshot.db /path/to/metrics.db`.

Post-snapshot readings are lost (no PITR); readings >7 days old prune on open (snapshots >7 days old restore empty). Without snapshot: steps 2–3 + restart for empty DB, or unset `SORTIE_MANAGER_HISTORY`, `SORTIE_MANAGER_HISTORY_WATCH`, and `SORTIE_MANAGER_ALERT_ROUTES`. Pre-0.11.0 unversioned DBs with exact matching tables auto-adopt (`history database adopted`); others fail.

## Restore a profile

Safe online (directory re-read per request). Overwrites/deletes copy prior script to `.trash/<name>.<stamp>.sh` first (keeps newest 32/name):

```sh
cd "${SORTIE_MANAGER_PROFILES_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/sortie-manager/profiles}"
LC_ALL=C ls .trash/my-profile.*   # last line is newest (pre-0.11.0 unpadded stamps sort last despite being older)
mv .trash/my-profile.STAMP.sh my-profile.sh   # use cp for symlinked profiles
```

- **Dir lost:** restore dir + `.trash/` and `chmod 700`.
- **Save/delete refused (`profile overwrite preservation failed` / `profile trash move failed`):** `.trash/` copy failed (profile untouched); fix space/perms and retry.
- **Unlisted:** check logs for `custom profile skipped: …` (bad name, non-regular, >256 KiB, bad UTF-8, missing `#!`, unreadable).

## Restore presets

Origin `localStorage` (**Launch machine → Preset**).
- **From export:** **Import** `sortie-manager-presets.json` (matching names overwrite; corrupt/invalid/>200 fails atomically).
- **Trash (`sortie-manager.presets.trash`, newest 8/name):** DevTools console → save `.json` → import:
  `copy(JSON.stringify([JSON.parse(localStorage.getItem("sortie-manager.presets.trash")).findLast((p) => p.name === "my preset")]))`
  (Clearing site data wipes trash; storage failure aborts writes.)
- **Unreadable storage error:** Blocks writes to protect data. Back up (`copy(localStorage.getItem("sortie-manager.presets"))`), `localStorage.removeItem(...)`, reload, import export (same for `.presets.trash`).

## New computer & restarts

- **New host:** Remote machines survive. Install `.bun-version` Bun + `make install`, restore profiles (`chmod 700`), history snapshot, Nomad catalog+`tlsDir`+`tokenFile`, env config; start `make run`; import presets. Session tokens regenerate.
- **Restart:** Resets in-memory idempotency, queue, caches, log ring, streams; history alerts persist. Verify fleet before retrying launches ([queue](fleet-provisioning.md#launch-queue)).

## Back up

No built-in backup/replication—configure off-host backups (separate creds) and test restores:
- **Profiles** (`SORTIE_MANAGER_PROFILES_DIR` + `.trash/`): file backup (atomic fsync+rename).
- **History** (`SORTIE_MANAGER_HISTORY` + `-wal`/`-shm`): online snapshot via `--backup-history` (never copy live SQLite directly; for file copy, stop server first so WAL checkpoints).
- **Nomad** (`SORTIE_MANAGER_NOMAD` + `tlsDir` `{ca,cli,cli-key,server}.pem` + `tokenFile`): file backup together.
- **Config & `SORTIE_MANAGER_OTLP_TOKEN`:** backup env/`.env*`.
- **Presets:** **Launch machine → Export** (`sortie-manager-presets.json`). Browser UI prefs/drafts need no backup.

Online history snapshot (absolute paths; validates all config incl. `.env`):
```sh
SORTIE_MANAGER_HISTORY=/path/to/metrics.db bun src/server.ts --backup-history /path/to/snapshot.db
```
Exits: `0` = `history backup written` (`0600`, fsynced, verified; warning `history backup directory fsync failed` means file fsynced, dir entry not); `1` = missing/empty source, dest exists (no overwrite), or check failed (partial unlinked); `2` = `HISTORY` unset / bad config/args.

Verify every snapshot (read-only: ownership, regular, `nlink == 1`, `0600`, `quick_check`, `foreign_key_check`, schema version; reads no config/sortie):
```sh
bun src/server.ts --verify-history /path/to/snapshot.db
```
Alert on non-zero exit + age/size.

**Scope limits:** Does not protect against pre-backup loss, intentional deletion by token holder/local user, long-running silent corruption, or remote `~/.sortie/<id>/` state. **Tests:** `tests/{profiles,history,cli,presets,ux}.test.ts`.
