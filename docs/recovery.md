# Recovery

What to do when the server does not start or when profiles, history, the Nomad
catalog or presets are lost, and what to back up so that it can be undone.

The commands run in the checkout. With the compiled binary (`make build`) write
`sortie-manager` instead of `bun src/server.ts`. To stop the server, press Ctrl-C
in its terminal or send it SIGTERM.

| What you see | Go to |
|---|---|
| The server stops at once | [The server does not start](#the-server-does-not-start) |
| `cannot open history database`, or the history is wrong | [Restore the history](#restore-the-history) |
| A profile is gone, wrong or not listed | [Restore a profile](#restore-a-profile) |
| A preset is gone or wrong, or presets are "unreadable" | [Restore presets](#restore-presets) |
| The whole computer is gone | [Move to a new computer](#move-to-a-new-computer) |
| Nothing is broken yet | [Back up](#back-up) |

## The server does not start

The last line on stderr is a JSON object. `msg` says which step failed, `error`
says why, and the exit status is 2 for a setting and 1 for anything else.

| `msg` | What to do |
|---|---|
| `invalid configuration` | `error` names the variable. See the next table |
| `cannot run sortie schema` | Install `sortie` on `PATH`, or set `SORTIE_MANAGER_SORTIE` to its absolute path |
| `cannot read sortie schema` | Install a `sortie` version that [the README](../README.md) lists |
| `cannot bind` | Another program has the port, or your user may not take it (below 1024). Stop that program or set `SORTIE_MANAGER_PORT` |
| `cannot open history database` | [Restore the history](#restore-the-history) |

After files were restored from a copy, `invalid configuration` most often says
one of these:

| `error` | Cause and remedy |
|---|---|
| `SORTIE_MANAGER_PROFILES_DIR is not a private directory` | Other users can read or change the scripts. `chmod 700` the directory |
| `SORTIE_MANAGER_HISTORY parent directory does not exist` | Create the directory, or mount the disk it is on |
| `SORTIE_MANAGER_HISTORY must name a regular file, not a symlink` | Put the file itself at that path |
| `SORTIE_MANAGER_NOMAD must point to a valid absolute Nomad catalog file (ENOENT)` | The catalog, a file of its `tlsDir` or its `tokenFile` is missing. Restore them together |
| the same with `(ELOOP)` | One of these files is a symlink. Replace it with the file itself |
| the same with `(invalid catalog)` | A key or value is not allowed ([Nomad](nomad.md)), or a secret is readable by others. `chmod 600` the catalog if it holds a `token`, and also `cli-key.pem` and the `tokenFile` |
| `… is not a known configuration variable` | A misspelled name, perhaps in a `.env` file. The message lists the known names |

The server never ignores a setting that it cannot use. If the files of a `tlsDir`
are missing, it stops too, and does not fall back to plain HTTP.

## Restore the history

Signs of a damaged or foreign file, in `error` beside `cannot open history
database`:

| `error` | Meaning |
|---|---|
| `… needs a private, user-owned database file` | The file belongs to another user, has a second hard link, or others may read it. If the file is good, `chown` it, copy it, or `chmod 600` it. No restore is needed |
| `… database failed integrity check`, `… failed foreign key check`, `file is not a database` | The file is damaged. Restore a snapshot |
| `… schema version N does not match expected 1` | Another build wrote it. Start that build, or restore a snapshot that this build wrote |

To restore a snapshot:

1. Check it. This changes nothing, and works while the server runs:

   ```sh
   bun src/server.ts --verify-history /path/to/snapshot.db
   ```

   It prints `history verify ok` and exits 0 if this build would open the file,
   else `history verify failed` with the first reason, and exits 1.
2. Stop the server.
3. Move the damaged file away, with the `-wal` and `-shm` files beside it:

   ```sh
   mkdir -m 700 /path/to/damaged
   mv /path/to/metrics.db* /path/to/damaged/
   ```

4. Put the snapshot at the path in `SORTIE_MANAGER_HISTORY`, in a private
   directory, and start the server:

   ```sh
   install -m 600 /path/to/snapshot.db /path/to/metrics.db
   ```

Readings taken after the snapshot are lost: there is no recovery to a point in
time. Readings older than seven days are neither shown nor kept, so a snapshot
that is older than that restores an empty history.

Without a snapshot, do steps 2 and 3 and start the server. It creates an empty
database. To start without history, unset `SORTIE_MANAGER_HISTORY`,
`SORTIE_MANAGER_HISTORY_WATCH` and `SORTIE_MANAGER_ALERT_ROUTES`.

A file from release 0.10.0 or earlier has no schema version. If it holds exactly
the tables of this build, the server takes it over and logs
`history database adopted: pre-pin schema restamped`. It refuses any other file
without a version.

## Restore a profile

The server can keep running. It reads the directory again for every list.

**Deleted or overwritten.** Deleting a profile moves it to `.trash/`. Saving a
changed script first copies the old one there. The newest 32 copies for each name
stay, as `<name>.<stamp>.sh`. Rename the newest one back:

```sh
cd "${SORTIE_MANAGER_PROFILES_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/sortie-manager/profiles}"
LC_ALL=C ls .trash/my-profile.*     # the last line is the newest copy
mv .trash/my-profile.STAMP.sh my-profile.sh
```

Copies that releases before 0.11.0 made have a shorter stamp and no leading
zeros. They are listed last although they are older. If the profile is a symlink,
use `cp` instead of `mv`, or the file replaces the link.

**The directory is lost.** Copy it back, with `.trash/`, and `chmod 700` it. The
server refuses to start with a directory that others can read.

**A save or delete is refused.** `profile overwrite preservation failed, save
refused` and `profile trash move failed, delete refused` mean that no copy could
be put into `.trash/`. The profile is unchanged. Free some disk space or repair
the rights on `.trash/`, then try again.

**The file is there but not listed.** The log has a line
`custom profile skipped: …` with the file and the reason: the name is not allowed,
it is not a regular file, it is larger than 256 KiB, it is not valid UTF-8, it
does not start with `#!`, or it cannot be read.

## Restore presets

Presets are in one browser only, for one address of the page. The buttons are in
the dialog that **Launch machine** opens, on the line of **Preset**.

**From an exported file.** This is the way back after the site data was cleared, or
in a new browser. Press **Import** and choose `sortie-manager-presets.json`. A
preset in the file replaces the saved one of the same name; the others stay. A
file that is damaged, has the wrong form, or would bring the list above 200
presets is refused whole, and nothing changes.

**Deleted or overwritten by mistake.** A delete, a save under the same name and an
import first copy the old form into the browser's trash, the newest 8 for each
name. No button restores from there. Open the page's developer console, put the
newest copy of the preset on the clipboard as a list with one entry, save it as a
`.json` file and import that file:

```js
copy(JSON.stringify([JSON.parse(localStorage.getItem("sortie-manager.presets.trash")).findLast((p) => p.name === "my preset")]))
```

Clearing the site data clears this trash too. If the browser cannot store the
copy, the delete, save or import is refused and the preset stays as it was.

**"Stored presets are unreadable in this browser" or "Stored preset trash is
unreadable in this browser".** The stored text is damaged. Until it is repaired or
removed, the page saves, deletes and imports no preset, so that it overwrites
nothing. Keep the damaged text in a file, remove it, reload the page and import
your last export:

```js
copy(localStorage.getItem("sortie-manager.presets"))    // paste it into a file first
localStorage.removeItem("sortie-manager.presets")
```

For the trash, use `sortie-manager.presets.trash` instead.

## Move to a new computer

Losing this computer does not lose the machines. It loses the profiles that you
launch with, and the history.

1. Install Bun in the version that `.bun-version` names, and run `make install`
   in a checkout.
2. Bring back from the copy: the profiles directory (`chmod 700`), the history
   snapshot (as in [Restore the history](#restore-the-history)), the Nomad
   catalog with its `tlsDir` and `tokenFile`, and your settings.
3. Start with `make run`. A setting that does not fit stops the start and names
   its variable.
4. Open the page, and import the presets.

The session token needs no recovery. Every start makes a new one.

## After a restart

These are only in memory, and start empty: the records that recognize a repeated
request, the provisioning queue, cached answers, the log that the page searches,
and the state of the telemetry streams. Alerts that were active stay known if they
were stored in the history ([metric history](metric-history.md)). A launch that
you send again after a restart can create a second machine; look for the first one
before you repeat it ([the queue](fleet-provisioning.md#the-queue)).

## Back up

This repository has no backup job, no replication and no failover. A copy on
another computer is your work, with cron, rsync or a snapshot tool. Until that copy
exists and was restored once, count on losing everything below with this computer.

| What | Where | How to copy it | What a restore loses |
|---|---|---|---|
| Profiles. You wrote them, and they can hold secrets | `SORTIE_MANAGER_PROFILES_DIR`, by default `$XDG_CONFIG_HOME/sortie-manager/profiles`, with `.trash/` | Your usual file backup | Changes since the last copy |
| History and its alerts, if enabled | `SORTIE_MANAGER_HISTORY`, a SQLite file with `-wal` and `-shm` beside it | `--backup-history`, below | Readings since the last snapshot. Nothing can fill them in later |
| Nomad catalog, if enabled | `SORTIE_MANAGER_NOMAD`, and the `tlsDir` (`ca.pem`, `cli.pem`, `cli-key.pem`, `server.pem`) and `tokenFile` that it names | Your usual file backup, all together. A managed catalog alone does not start | Changes since the last copy |
| Settings, with `SORTIE_MANAGER_OTLP_TOKEN` | The environment, or `.env` files in the checkout | Your usual file backup | Changes since the last copy |
| Launch presets | The browser, `sortie-manager.presets` in `localStorage` | **Export** in **Launch machine**. It downloads `sortie-manager-presets.json` | Changes since the last export |

A restore takes minutes in each case. Keep the copies under other credentials than
the ones you work with here.

The browser also remembers the last launch and an unfinished launch form
(`sortie-manager.launch`, `sortie-manager.launch-draft`), and how you set the
page: graphics, grouping, order, notifications and panel sizes. They need no
backup. Everything else that the page shows is read from `sortie` and from the
machines when you look at it.

Profiles can be copied while the server runs. A save writes a new file, syncs it
and renames it, so a copy never holds half a script. It is still better to copy
while nobody edits.

### Snapshot the history

```sh
SORTIE_MANAGER_HISTORY=/path/to/metrics.db bun src/server.ts --backup-history /path/to/snapshot.db
```

This works while the server runs. It does not start `sortie` and opens no port.
Both paths must be absolute. It reads the other settings too, also from `.env`
files in the working directory, so a wrong one stops it.

| Exit status | Meaning |
|---|---|
| 0 | `history backup written`. The snapshot has mode `0600`, was written to disk, and passed the same checks as `--verify-history` |
| 1 | No snapshot. The history file does not exist or is empty, the destination exists (it is never overwritten), or a check failed. An unfinished snapshot is removed |
| 2 | `SORTIE_MANAGER_HISTORY` is not set, or an argument or a setting is wrong |

The warning `history backup directory fsync failed` means that the snapshot is
complete, but that a power failure right after it can still remove its name from
the directory.

The time between two snapshots is what you can lose. Before the first one, that is
the whole history.

Do not copy the live file. Without its `-wal` it is old, and a copy made during a
write can be torn. If you must copy files, stop the server first. SQLite then
merges the `-wal` and removes it, and the `.db` file alone is complete. If a
`-wal` is still there after the stop, copy the whole directory.

### Check the copies

A backup that stopped without a word looks like no backup at all. In your
scheduler, watch the age or size of the newest copy as well as the exit status.
After every copy, run this on the copy and alert on any status but 0:

```sh
bun src/server.ts --verify-history /path/to/snapshot.db
```

It opens the file read-only and checks what a restore checks: a regular file with
one link, your user and mode `0600`; SQLite's `quick_check` and
`foreign_key_check`; and the schema version. It reads no settings and does not
start `sortie`, so it also works where the server would not start.

Nothing here does this for you. Restore each kind of copy at least once.

## What this does not protect

- Losses before the first copy on another computer.
- Deletion on purpose, by somebody with the session token or with access to these
  files. The trash and the refusal to overwrite a snapshot help against
  accidents. Somebody who can delete the profiles can delete the trash.
- Wrong data written over a long time. A snapshot goes back to its own moment
  only. For profiles, the 32 copies in the trash are the only older versions. The
  history keeps none.
- The machines. Sessions, `~/.sortie/<id>/` and the gauntlet journals are on the
  machines, and need a backup there.

## Tests

| Test file | Proves |
|---|---|
| `tests/profiles.test.ts` | Restore from the trash by renaming, after a delete and after a save; a save or delete without a copy is refused; copies are private |
| `tests/history.test.ts` | A snapshot opens and reads; a failed one leaves no file; damaged files, wrong schema versions and orphaned rows are refused by the start, the backup and the check; the check changes nothing |
| `tests/cli.test.ts` | Both commands with their exit statuses and refusals; the check with broken settings |
| `tests/presets.test.ts`, `tests/ux.test.ts` | Export and import; damaged files; the browser's trash for delete, save and import; refusal when the copy cannot be stored |

They work on files of their own. Restore your own copies too
([Check the copies](#check-the-copies)).
