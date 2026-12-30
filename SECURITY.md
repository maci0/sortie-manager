# Security

Single-operator local UI binding `127.0.0.1` only. Session token grants fleet-wide shells: never share the sign-in link or `sortie_manager_<port>` cookie; keep port on loopback (SSH-tunnel for remote access).

Full model: [docs/THREAT_MODEL.md](docs/THREAT_MODEL.md). This file claims nothing beyond it.

## Reporting & support

No security contact, address, or SLA defined—report privately to whoever provided this checkout (manual triage). Only the current release line is supported; `package.json` holds the running version (0.27.0). No backports.

## Promises

- **Access:** Loopback constant `BIND_HOST` (`src/config.ts`; optional managed Nomad/Paseo forwards also loopback). Every route checks `Host`; writes/WS require matching `Origin`; reads also refuse foreign `Origin` or cross-site `Sec-Fetch-Site` (clients sending neither still need cookie).
- **Cookie required everywhere except:** `/login` (mints cookie); `GET /healthz` (`ok`, no SSH); `GET /metrics` (unauthenticated = server self-counters only); `POST /api/otlp/v1/traces` (separate bearer, trace counts only, 404 when unset).
- **Session token:** 32 random bytes/start, constant-time compare, `HttpOnly; SameSite=Strict` cookie, 7-day server expiry (incl. sleep; restart rotates). Delivered via URL fragment (never logged/sent); query tokens refused.
- **Throttling:** 10 failures / 60 s rejects all attempts (incl. valid token) for sign-in and OTLP (`OTLP_MAX_FAILURES`, `OTLP_WINDOW_MS`). Refusals log reason only (`throttled`, `malformed body`, `bad token`, `query token`, `expired session`), never presented value.
- **Browser/headers:** Pages/assets/API send `default-src 'none'` CSP + anti-framing, `nosniff`, `no-referrer`, `Permissions-Policy` (`securityHeaders`, `src/server.ts`). `/login` and refused pages use static inline script/style (`loginHeaders`, no interpolation, no framing). `/metrics`/`/healthz` are plain text (no CSP). Remote text renders as text (terminals/desktops raw by design).
- **Execution:** Browser sends specs/kinds; server builds argv and splices only pre-validated values. Unlaunchable `sortie schema` enums abort startup. `src/childenv.ts` strips all `SORTIE_MANAGER_*` spellings from spawns/terminals; session token never enters child env.
- **Output/limits/logs:** `redact`/`redactDeep` (`src/redact.ts`) replace known credentials with `[redacted]` in responses, errors, metrics, logs; no `stack` field. Fixed [limits](docs/THREAT_MODEL.md#51-limits); bad readings become missing. `/api/*`, `/metrics`, `/healthz`, refusals, and failures log JSON lines to stderr.
- **Storage:** Profile scripts and metric history must be user-private; startup refuses group/world-accessible profile directories or history files. `bun src/server.ts --verify-history <file>` verifies backups read-only ([docs/recovery.md](docs/recovery.md)).

## Non-promises

- **Same-user processes:** Can read token, act as you, receive cookie on other local ports (port-shared cookies), or trigger 60 s login/OTLP lockout (no access gained).
- **Roles/audit/spend:** Single shared token (no actor/intent/WS-open logs); signed-in actions unthrottled (`SORTIE_MANAGER_MAX_MACHINES`/`MAX_TTL_SECONDS` cap concurrency/TTL, not total spend).
- **Redaction/transport/logs:** Pattern-based only (terminals/`git show`/desktops/downloads unredacted; UI shows profile scripts in full); loopback HTTP without TLS/HSTS; operator manages stderr rotation.
