# Manager logs and job timeline

Search recent structured requests in **Manager logs** by case-insensitive text, exact request ID (`x-request-id` response header) or level. The manager keeps up to 1,024 records in memory and returns the newest 100 matches. Browser fields use stderr’s credential redaction. Startup and other non-request logs stay on stderr.

Select a machine and open **Job timeline** for its latest lifecycle events, oldest first. **Refresh** rereads records. The manager runs `sortie -o json history ID` locally and shows up to 100 events with time, action and any recorded exit code. After sessions leave the fleet, query their history by numeric ID via the CLI. Use `sortie -o json events ID` for the live JSON Lines stream.

Both reads require a manager browser session. The corresponding API routes are `GET /api/logs?q=TEXT&rid=REQUEST_ID&level=LEVEL` and `GET /api/sessions/ID/timeline`. Each returns an `items` array.
