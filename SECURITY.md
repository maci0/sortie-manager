# Security

Single-operator local web UI binding `127.0.0.1` only. The session token grants shell access to every fleet machine: never share the sign-in link or `sortie_manager_<port>` cookie, and keep the port on loopback (forward it yourself, e.g. over SSH, for remote access).

[docs/THREAT_MODEL.md](docs/THREAT_MODEL.md) documents the complete model (entry points, code-backed controls, limits, open risks). This file claims nothing beyond it.

## Reporting a vulnerability

No security contact, report address, or SLA is defined here—do not infer one. Report suspected vulnerabilities directly to whoever provided this checkout via an existing channel; reports are triaged and answered manually.

## Supported versions

Only the current release line is supported; `package.json` holds the running version (0.21.0). Older checkouts receive fixes only by upgrading; no backports are promised.

## What the server promises

### Who gets in

- **Loopback only:** `BIND_HOST` (`src/config.ts`) is a constant, not configurable. Optional managed Nomad and Paseo forwards open additional loopback-only ports when used.
- **Host/Origin/Fetch-Site checks:** Every route checks `Host`. Writes and WebSockets require matching `Origin`. Foreign `Origin` or cross-site `Sec-Fetch-Site` is also refused on reads (blocking cross-site reads and actions); clients sending neither still need the cookie.
- **Session cookie required on all routes except four:**
  - `/login` (issues the cookie);
  - `GET /healthz` (returns `ok`, starts nothing);
  - `GET /metrics` (without cookie, returns only this server's counters, no fleet/SSH);
  - `POST /api/otlp/v1/traces` (takes its own bearer token, never the cookie; adds trace counts only; disabled when unset).
- **Per-start token:** 32 random bytes, constant-time compared. Cookie is `HttpOnly; SameSite=Strict`. Server rejects it 7 days after start (including sleep); only a restart issues a new token.
- **Token excluded from logs and URLs:** Delivered in the URL fragment (not sent by browsers). Query-string tokens are refused even if valid.
- **Brute-force throttling:** After 10 failures in 60 s, all sign-in attempts fail (including the valid token); same for the trace bearer (`OTLP_MAX_FAILURES`, `OTLP_WINDOW_MS`). Refusals log only the reason (`throttled`, `malformed body`, `bad token`, `query token`, `expired session`), never the presented value.

### What a browser may do with a page

- Pages, assets, and API responses send CSP starting from `default-src 'none'` plus anti-framing, nosniff, referrer, and permissions headers (`securityHeaders`, `src/server.ts`).
- Sign-in and refused-visit pages use inline script/style (`loginHeaders`), carry no request data, and forbid framing. `/metrics` and `/healthz` are plain text without CSP.
- Remote machine text renders as text, never HTML. Terminals and desktops display raw machine output by design.

### What reaches `sortie` and the machines

- Browser sends specs/kinds, never command lines; server builds every argv and splices only validated values into remote scripts.
- Startup aborts if `sortie schema` exposes an unlaunchable backend or profile.
- Child processes never inherit `SORTIE_MANAGER_*` (`src/childenv.ts`), keeping the trace bearer off remote machines; the session token is never in any child environment.

### What comes back

- Known credential patterns become `[redacted]` in responses, errors, metrics, and logs (`redact`, `redactDeep`, `src/redact.ts`). No stack traces are logged or sent (no `stack` field).
- Requests, responses, queues, streams, and stored data have [fixed limits](docs/THREAT_MODEL.md#51-limits); malformed or torn readings become missing.
- Every `/api/*`, `/metrics`, and `/healthz` request logs one JSON line on stderr (route, status, duration, request ID); refusals and failures are also logged.

### Stored data

- Profile scripts and metric history must be user-private; startup refuses world/group-accessible profile dirs or history files.
- `bun src/server.ts --verify-history <file>` verifies backup restorability read-only ([docs/recovery.md](docs/recovery.md)).

## What it does not promise

- **Isolation from same-user processes:** Same-user processes can read the token and act as you. Other local web servers on the same host receive the cookie (browsers share cookies across ports). Any local process can exhaust the 10-attempt window and lock out sign-in or trace ingest for up to 60 s without gaining access.
- **Roles or audit identity:** One token grants full access; logs record no actor identity, action intent, or WebSocket opens.
- **Spend limits:** Signed-in actions have no rate limit. `SORTIE_MANAGER_MAX_MACHINES` and `SORTIE_MANAGER_MAX_TTL_SECONDS` cap concurrent machines and workload TTL, not cumulative spend.
- **Complete redaction:** Pattern-based only. Terminals (`git show` included), desktops, and downloaded files are unredacted; the UI displays profile scripts in full.
- **Wire encryption:** Loopback HTTP without TLS/HSTS.
- **Log rotation:** Operator manages stderr retention.
