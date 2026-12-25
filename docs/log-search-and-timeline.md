# Manager logs and job timeline

**Manager logs,** below the fleet summary or the selected machine, searches the last 1,024 lines that the manager logged since it started. Search for a text (upper and lower case are the same), an exact request ID, or a level. You get the newest 100 matches, with a note if there are older ones. Credentials are redacted as on stderr.

A request ID is in the `x-request-id` header of an answer, and in every line about that request. Work in the background has none, for example a telemetry stream or terminal that ended, a retry in the launch queue, or an uncaught error. Find those by text, level or the ID of the machine. Lines from before the server listened are on stderr only.

**Job timeline,** on the page of a machine, lists what happened to its session, oldest first: the time, the action, and the exit code if there is one. It is open from the start for a stopped or failed machine. It holds the newest 100 events, which the manager reads with `sortie -o json history ID` on this computer. **Refresh** reads them again. For a session that is no longer in the fleet, run that command yourself. `sortie -o json events ID` follows the events as they come, one JSON object for each line.

## The API

- `GET /api/logs?q=TEXT&rid=REQUEST_ID&level=LEVEL` returns `items`, and `more`, which is `true` if older matches were left out.
- `GET /api/sessions/ID/timeline` returns `items`.

Both need the session cookie.
