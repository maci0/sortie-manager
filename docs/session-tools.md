# Session tools

Select a running machine first.

## Shells

**Shell** opens the ordinary shell of `sortie` on the machine. **Session shell** opens one in the session's directory, `~/.sortie/<id>`. Both open as a tab under **Terminals**. Their WebSocket needs the session cookie and the page's own origin.

## Artifacts

Let the work write its files to `~/.sortie/<id>/artifacts/` on the machine. **Artifacts** lists them. **Preview text** shows the start of a UTF-8 text, up to 32 KiB, without a line that was cut, and with known forms of credentials redacted. **Download** saves the file as it is, not redacted, up to 4 MiB. For larger files or a whole directory, use `sortie artifacts pull ID DEST`.

The list has at most 250 files, and the manager looks at up to 20,000 directory entries, 16 levels deep. It shows regular files only: no symbolic links, and no file with a second hard link. If the directory does not exist, the list is empty. The machine needs Python 3.

`GET /api/sessions/ID/artifacts` takes `mode=list`, `mode=preview&path=relative/path` or `mode=download&path=relative/path`, and needs the session cookie. The path goes to the machine on the standard input of SSH. The reader opens each part of the path below the artifacts directory, and refuses `..` and symbolic links in every part. Only `~/.sortie` itself may be a symbolic link.

## Paseo

See [Paseo](operations.md#paseo) in Fleet operations.
