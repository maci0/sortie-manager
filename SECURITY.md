# Security

sortie-manager is a single-operator, loopback-only web app. It binds
`127.0.0.1` only, requires a per-start session token for `/api/*`, `/ws/*`,
and `/novnc/*`, and checks Host (and Origin for writes and WebSockets) on
those routes. `GET /metrics` requires no cookie (Host check only) and is
read-only counts. See [docs/THREAT_MODEL.md](docs/THREAT_MODEL.md) for the
risk-ranked model, entry points, and known gaps; this file makes no claim
beyond that document.

Possession of the session token is equivalent to shell access on every
machine in the fleet. Treat the printed login link and the
`sortie_manager` cookie as credentials: do not share them, and do not expose
the port beyond loopback (for example, forward it yourself over SSH if you
need remote access).

## Reporting

No disclosure address or process is published in this repository. Do not
invent one from this file; report vulnerabilities through whatever channel
you received this code, and expect the fix to land as a normal change.
Supported versions: only the current release in `package.json` (0.3.0) is
known to receive fixes; no support window is promised.
