# Session tools

Select a running machine first.

## Shells

**Shell** opens `sortie`'s standard shell; **Session shell** opens in `~/.sortie/<id>`. Both open under **Terminals** (WebSocket requires session cookie + matching Origin).

## Artifacts

Files under remote `~/.sortie/<id>/artifacts/` appear in **Artifacts**:
- **Preview text:** Up to 32 KiB UTF-8 (whole lines), credentials redacted.
- **Download:** Raw unredacted file up to 4 MiB. For larger files or directories, use `sortie artifacts pull ID DEST`.

Lists <=250 regular files (`nlink == 1`, no symlinks) across <=20,000 entries and depth <=16; missing directory returns empty list. Requires Python 3 on the remote machine.

`GET /api/sessions/ID/artifacts` (cookie required) accepts `mode=list`, `mode=preview&path=relative/path`, or `mode=download&path=relative/path`. Paths pass over SSH stdin; the remote reader traverses component-by-component refusing `..` and symlinks below the artifacts dir (only `~/.sortie` itself may be a symlink).

## Paseo

See [Paseo](operations.md#paseo).
