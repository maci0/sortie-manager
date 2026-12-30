# Session tools

Select a running machine first.

## Shells

**Shell** opens standard `sortie` shell; **Session shell** opens in `~/.sortie/<id>` under **Terminals** (WS requires cookie + Origin).

## Artifacts

Remote `~/.sortie/<id>/artifacts/` via **Artifacts** (requires remote Python 3; missing dir = empty):
- **Preview:** <=32 KiB UTF-8 whole lines, credentials redacted.
- **Download:** <=4 MiB raw unredacted (use `sortie artifacts pull ID DEST` for larger/dirs).

Lists <=250 regular files (`nlink == 1`, no symlinks), <=20,000 entries, depth <=16. `GET /api/sessions/ID/artifacts` (cookie) takes `mode=list|preview|download` and `path=relative/path` (passed via SSH stdin; component-wise traversal refuses `..` and symlinks below artifacts dir; `~/.sortie` itself may be a symlink).

## Paseo

See [Paseo](operations.md#paseo).
