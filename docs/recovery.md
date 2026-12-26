# Recovery

Runbook for startup failures, restoring profiles/history/Nomad/presets, and backups.

Commands run in the checkout (substitute `sortie-manager` for `bun src/server.ts` with `make build`). Stop the server with Ctrl-C or `SIGTERM`.

| Symptom | Section |
|---|---|
| Server exits immediately | [Startup failures](#the-server-does-not-start) |
| `cannot open history database` or corrupt history | [Restore history](#restore-the-history) |
| Profile missing, overwritten, or unlisted | [Restore a profile](#restore-a-profile) |
| Preset missing, overwritten, or "unreadable" | [Restore presets](#restore-presets) |
| Host lost | [New computer](#move-to-a-new-computer) |
| Preventive backup | [Back up](#back-up) |

## The server does not start

The final stderr JSON line gives `msg` (failing step) and `error` (reason). Exit status: `2` = configuration error, `1` = other failure.

| `msg` | Fix |
|---|---|
| `invalid configuration` | `error` names the variable (table below) |
| `cannot run sortie schema` | Put `sortie` on `PATH` or set absolute `SORTIE_MANAGER_SORTIE` |
| `cannot read sortie schema` | Install a supported `sortie` version ([README](../README.md)) |
| `cannot bind` | Port in use or privileged (<1024): free port or change `SORTIE_MANAGER_PORT` |
| `cannot open history database` | [Restore the history](#restore-the-history) |

Common `invalid configuration` errors after restoring files:

| `error` | Cause & fix |
|---|---|
| `SORTIE_MANAGER_PROFILES_DIR is not a private directory` | Group/other bits set; run `chmod 700` |
| `SORTIE_MANAGER_HISTORY parent directory does not exist` | Create directory or mount volume |
| `SORTIE_MANAGER_HISTORY must name a regular file, not a symlink` | Replace symlink with regular file |
| `SORTIE_MANAGER_NOMAD must point to a valid absolute Nomad catalog file (ENOENT)` | Catalog, `tlsDir` file, or `tokenFile` missing; restore together |
| same with `(ELOOP)` | One of those files is a symlink; replace with regular file |
| same with `(invalid catalog)` | Disallowed key/value ([Nomad](nomad.md)) or loose permissions (`chmod 600` catalog with `token`, `cli-key.pem`, `tokenFile`) |
| `… is not a known configuration variable` | Misspelled/retired var (check `.env` files); error lists valid names |

The server never ignores broken settings or falls back from TLS to plaintext HTTP.

## Restore the history

Errors alongside `cannot open history database`:

| `error` | Action |
|---|---|
| `… needs a private, user-owned database file` | Wrong owner, `nlink > 1`, or loose perms: `chown`, copy, or `chmod 600` (no restore needed if intact) |
| `… database failed integrity check`, `… failed foreign key check`, `file is not a database` | Corrupt DB: restore a snapshot |
| `… schema version N does not match expected 1` | Written by another version: run that version or restore matching snapshot |

Restore steps:

1. Verify snapshot read-only (safe while server runs):
   ```sh
   bun src/server.ts --verify-history /path/to/snapshot.db
   ```
   Prints `history verify ok` (exit 0) or `history verify failed` + first reason (exit 1).
2. Stop the server.
3. Quarantine damaged DB with its `-wal` and `-shm`:
   ```sh
   mkdir -m 700 /path/to/damaged
   mv /path/to/metrics.db* /path/to/damaged/
   ```
4. Install snapshot at `SORTIE_MANAGER_HISTORY` in a private dir and start the server:
   ```sh
   install -m 600 /path/to/snapshot.db /path/to/metrics.db
   ```

Post-snapshot readings are lost (no PITR); readings >7 days old are pruned, so snapshots >7 days old restore empty. Without a snapshot, run steps 2–3 and restart for an empty DB; to disable history, unset `SORTIE_MANAGER_HISTORY`, `SORTIE_MANAGER_HISTORY_WATCH`, and `SORTIE_MANAGER_ALERT_ROUTES`.

Pre-0.11.0 unversioned DBs with exact matching tables are auto-adopted (`history database adopted: pre-pin schema restamped`); other unversioned files are refused.

## Restore a profile

Safe while server runs (re-reads directory per request).

**Deleted/overwritten:** Deletes move to `.trash/`; overwrites copy old script there first (keeps newest 32 per name as `<name>.<stamp>.sh`). Rename newest back:

```sh
cd "${SORTIE_MANAGER_PROFILES_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/sortie-manager/profiles}"
LC_ALL=C ls .trash/my-profile.*     # last line is newest
mv .trash/my-profile.STAMP.sh my-profile.sh
```

Pre-0.11.0 unpadded stamps sort last despite being older. For symlinked profiles use `cp` instead of `mv` to preserve the symlink.

**Directory lost:** Restore directory + `.trash/` and `chmod 700` (loose perms abort startup).

**Save/delete refused:** `profile overwrite preservation failed, save refused` or `profile trash move failed, delete refused` means `.trash/` copy failed (profile untouched); fix disk space or `.trash/` permissions and retry.

**File unlisted:** Check logs for `custom profile skipped: …` (invalid name, non-regular file, >256 KiB, invalid UTF-8, missing `#!`, or unreadable).

## Restore presets

Origin-scoped browser `localStorage` (**Launch machine → Preset**).

**From export:** Click **Import** and select `sortie-manager-presets.json`. Matching names overwrite; others remain. Corrupt, invalid, or >200-total imports fail atomically.

**Accidental delete/overwrite:** Prior versions move to `sortie-manager.presets.trash` (newest 8 per name; no UI button). Recover via DevTools console into a `.json` file and import:

```js
copy(JSON.stringify([JSON.parse(localStorage.getItem("sortie-manager.presets.trash")).findLast((p) => p.name === "my preset")]))
```

Clearing site data wipes trash too. Storage failure aborts the save/delete/import without modifying presets.

**"Stored presets are unreadable in this browser" / "Stored preset trash is unreadable in this browser":** Corrupt storage blocks saves/deletes/imports to avoid overwriting. Back up, remove, reload, and import last export:

```js
copy(localStorage.getItem("sortie-manager.presets"))    // save to file first
localStorage.removeItem("sortie-manager.presets")
```

(Use `sortie-manager.presets.trash` for trash.)

## Move to a new computer

Remote machines survive host loss; local profiles and history do not.

1. Install `.bun-version` Bun and run `make install` in a checkout.
2. Restore profiles dir (`chmod 700`), history snapshot ([Restore history](#restore-the-history)), Nomad catalog + `tlsDir` + `tokenFile`, and env settings.
3. Start via `make run` (bad settings abort naming the variable).
4. Open the UI and import presets.

Session tokens regenerate every start.

## After a restart

In-memory state resets: idempotency records, provisioning queue, caches, log search ring, and stream state. Stored history alerts persist ([metric history](metric-history.md)). Verify the fleet before retrying a launch across a restart ([the queue](fleet-provisioning.md#the-queue)).

## Back up

No built-in backup, replication, or failover—configure off-host backups (cron/rsync/snapshots) under separate credentials and test restoring once.

| Asset | Location | Backup method | Restore loss (RPO) |
|---|---|---|---|
| Profiles (may contain secrets) | `SORTIE_MANAGER_PROFILES_DIR` (default `$XDG_CONFIG_HOME/sortie-manager/profiles`) + `.trash/` | File backup | Changes since last backup |
| History & alerts (opt-in) | `SORTIE_MANAGER_HISTORY` (+ `-wal`, `-shm`) | `--backup-history` | Readings since last snapshot |
| Nomad catalog (opt-in) | `SORTIE_MANAGER_NOMAD` + `tlsDir` (`ca.pem`, `cli.pem`, `cli-key.pem`, `server.pem`) + `tokenFile` | File backup together | Changes since last backup |
| Config & `SORTIE_MANAGER_OTLP_TOKEN` | Env / `.env` files | File backup | Changes since last backup |
| Launch presets | Browser `localStorage` (`sortie-manager.presets`) | **Launch machine → Export** (`sortie-manager-presets.json`) | Changes since last export |

Browser UI preferences and drafts (`sortie-manager.launch`, `sortie-manager.launch-draft`, graphics/grouping/sort/notify/pane sizes) need no backup. Profiles write atomically (fsync + rename), so live copies never tear, though idle copies are cleaner.

### Snapshot the history

```sh
SORTIE_MANAGER_HISTORY=/path/to/metrics.db bun src/server.ts --backup-history /path/to/snapshot.db
```

Runs online without starting `sortie` or binding a port. Both paths must be absolute; validates all config (including cwd `.env`).

| Exit | Meaning |
|---|---|
| 0 | `history backup written`: mode `0600`, fsynced, passed `--verify-history` checks |
| 1 | Failed: source missing/empty, dest already exists (never overwrites), or check failed (partial output removed) |
| 2 | `SORTIE_MANAGER_HISTORY` unset or invalid args/config |

Warning `history backup directory fsync failed` means file data is fsynced, though immediate power loss could drop its directory entry.

Never copy a live SQLite file directly (stale without `-wal`, risks tearing). For file-level copies, stop the server first so SQLite checkpoints `-wal`; if `-wal` remains, copy the whole directory.

### Verify backups

Alert on non-zero exit AND monitor backup age/size. Run after every snapshot:

```sh
bun src/server.ts --verify-history /path/to/snapshot.db
```

Read-only check of ownership, regular file, `nlink == 1`, mode `0600`, SQLite `quick_check` + `foreign_key_check`, and schema version. Reads no config and runs no `sortie`. Periodically test full restores of every asset.

## Scope limits

Does not protect against: losses before first off-host backup; intentional deletion by a token holder or local user (trash/no-clobber guard accidents only); long-running silent corruption (snapshots point-in-time only; profiles keep 32 trash copies, history keeps none); remote machine state (`~/.sortie/<id>/`, gauntlet journals).

## Tests

| Suite | Verifies |
|---|---|
| `tests/profiles.test.ts` | Trash restore after delete/overwrite; fail-closed when trash fails; `0700` privacy |
| `tests/history.test.ts` | Snapshot read; failed backup cleanup; corrupt/wrong-schema/orphan-FK refusal in open/backup/verify; read-only verify |
| `tests/cli.test.ts` | `--backup-history` and `--verify-history` exits/refusals; verify under broken config |
| `tests/presets.test.ts`, `tests/ux.test.ts` | Export/import, corrupt storage protection, preset trash, fail-closed on storage errors |
