# Manager logs and job timeline

**Manager logs** (below fleet summary or machine view) searches the last 1,024 server log lines since startup by case-insensitive text, exact request ID, or level; returns newest 100 matches (flagging older matches). Credentials are redacted as on stderr.

Every HTTP response carries `x-request-id` matching its log lines. Background events (stream/terminal exits, queue retries, uncaught errors) have no request ID—search by text, level, or session ID. Pre-listen startup lines appear on stderr only.

**Job timeline** (on machine view; expanded by default for stopped/failed machines) shows the newest 100 session events oldest-first (time, action, exit code) via local `sortie -o json history ID` (**Refresh** re-reads). For removed sessions run that command directly, or stream live events via `sortie -o json events ID`.

## API

- `GET /api/logs?q=TEXT&rid=REQUEST_ID&level=LEVEL` → `{items, more}` (`more: true` if older matches omitted).
- `GET /api/sessions/ID/timeline` → `{items}`.

Both require the session cookie.
