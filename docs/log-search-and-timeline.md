# Manager logs and job timeline

Open **Manager logs** to search the manager’s recent structured request logs. Search by case-insensitive text, exact request ID, or level. The request ID is the `x-request-id` response header. The manager keeps up to 1,024 records in memory and returns the newest 100 matches. Fields shown in the browser have the same credential redaction as stderr. Startup logs and logs outside a request remain on stderr.

Select a machine and open **Job timeline** to see its most recent lifecycle events, oldest first. **Refresh** reads fresh records. The manager runs `sortie -o json history ID` locally and displays up to 100 events with their time, action, and exit code when recorded. Historical sessions remain queryable by numeric ID through the CLI after they leave the fleet. Use `sortie -o json events ID` for the live JSON Lines stream.

Both reads require a manager browser session. The corresponding API routes are `GET /api/logs?q=TEXT&rid=REQUEST_ID&level=LEVEL` and `GET /api/sessions/ID/timeline`. Each returns an `items` array.
