# Session tools

Select a running machine. **Shell** opens the normal Sortie shell. **Session shell** starts an interactive terminal in `~/.sortie/<id>` on that machine. Both open in the existing terminal dock and require the manager session cookie and a same-origin WebSocket.

## Artifacts

Have the workload write files under `~/.sortie/<id>/artifacts/`. Select **Artifacts** to list regular files, preview UTF-8 text, or download original bytes. The remote host needs Python 3. The reader skips symbolic links, multiply linked files, and directories deeper than 16 levels. A missing artifacts directory appears as an empty list.

The list is capped at 250 files and 20,000 directory entries scanned. Preview reads up to 32 KiB, drops a partial final line when truncated, and redacts recognized credential patterns. Downloads are attachments capped at 4 MiB per file and carry the original bytes. Use `sortie artifacts pull ID DEST` for larger files or to collect a directory.

The authenticated route is `GET /api/sessions/ID/artifacts`. It accepts `mode=list`, `mode=preview&path=relative/path`, or `mode=download&path=relative/path`. Artifact paths travel via SSH stdin. The reader opens files relative to the session's artifacts directory and rejects traversal and symlinks at every path component.

## Paseo

The running Paseo profile shows its detected version, active agent total, and running count when the daemon supports the structured agent list. The manager queries the daemon on the remote host's loopback through SSH and returns only the counts. Counts include background agents and exclude archived agents. An unavailable count can indicate an older build, a missing `timeout` utility, or a daemon that has yet to respond.

Use **Start Paseo forward** to connect a local client. See [Fleet operations](operations.md#paseo) for the loopback and shutdown behavior.
