# Manager logs and job timeline

- **Manager logs:** Searches last 1,024 in-memory server log lines since startup (case-insensitive text, exact `rid`, or level); returns newest 100 (`more: true` if truncated), redacted like stderr. HTTP responses carry `x-request-id` = `rid`; background events omit `rid` (search text/level/session ID); pre-listen lines appear on stderr only.
- **Job timeline:** Newest 100 session events oldest-first (time, action, exit code) via `sortie -o json history ID` (auto-expanded on stopped/failed; **Refresh** re-reads). Removed sessions: run command directly or `sortie -o json events ID`.
- **API (cookie):** `GET /api/logs?q=TEXT&rid=REQUEST_ID&level=LEVEL` → `{items, more}`; `GET /api/sessions/ID/timeline` → `{items}`.
