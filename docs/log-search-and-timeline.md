# Manager logs and job timeline

Search recent structured requests in **Manager logs** by case-insensitive text, exact request ID (`x-request-id` response header) or level. The manager keeps up to 1,024 records in memory and returns the newest 100 matches, including background failures with no request (collector/terminal stream endings, provisioning retries, process escapes) — those carry no `rid` and are found by text, machine `id`, or level. Browser fields use stderr’s credential redaction. Startup logs before the server binds stay on stderr only.

Select a machine and open **Job timeline** for its latest lifecycle events, oldest first. On a stopped or failed machine it is open from the start. **Refresh** rereads records. The manager runs `sortie -o json history ID` locally and shows up to 100 events with time, action and any recorded exit code. After sessions leave the fleet, query their history by numeric ID via the CLI. Use `sortie -o json events ID` for the live JSON Lines stream.

Both reads require a manager browser session. The corresponding API routes are `GET /api/logs?q=TEXT&rid=REQUEST_ID&level=LEVEL` and `GET /api/sessions/ID/timeline`. Each returns an `items` array; the log search also returns `more`, `true` when older matches were left out.
