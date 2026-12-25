# Security

sortie-manager is a web page for one operator. It listens on `127.0.0.1` only,
and its session token gives a shell on every machine of the fleet. Never share
the printed sign-in link or the `sortie_manager_<port>` cookie, and keep the port
on loopback. To use the page from another computer, forward the port yourself,
for example over SSH.

[docs/THREAT_MODEL.md](docs/THREAT_MODEL.md) has the whole model: every entry
point, the controls with their place in the code, the limits and the open risks.
This file claims nothing beyond it.

## Reporting a vulnerability

This repository names no security contact, no address for reports and no response
time. Please do not infer one. Report a suspected vulnerability to the person who
gave you this checkout, through a channel you already use. Reports are received,
judged and answered by hand.

## Supported versions

Only the current release line is supported. `package.json` carries the
running version (0.18.1). An older checkout gets fixes only by moving to a
current release. There is no promise to backport.

## What the server promises

### Who gets in

- **It listens on loopback only.** The address is a constant, not a setting
  (`BIND_HOST` in `src/config.ts`). Two optional parts open further loopback
  ports when you use them: a managed Nomad server and the Paseo forwards.
- **Every route checks the Host header.** Writes and WebSockets also need an
  Origin of this server. A foreign Origin or a cross-site stamp
  (`Sec-Fetch-Site`) is refused on reads too, so a page of another site can
  neither act here nor read from here. Programs that send neither header pass
  this check, but still need the cookie.
- **Every route needs the session cookie**, except four:
  - `/login`, which hands it out;
  - `GET /healthz`, which answers `ok` and starts nothing;
  - `GET /metrics`, which without the cookie shows this server's own counters and
    nothing about the fleet;
  - `POST /api/otlp/v1/traces`, which takes its own bearer and never the cookie.
    That bearer can add trace counts and nothing else. Without one the route is
    off.
- **The token is new at each start.** It has 32 random bytes and is compared in
  constant time. The cookie is `HttpOnly` and `SameSite=Strict`. Seven days after
  the start, time asleep included, the server refuses it, and only a restart
  gives a new one.
- **The token stays out of logs and addresses.** The link carries it in the
  fragment, which browsers do not send. In a query it is refused, even when it is
  right.
- **Guessing is throttled.** After ten failed sign-ins in 60 seconds every
  attempt is refused, the right token too. The same holds for the trace bearer
  (`OTLP_MAX_FAILURES`, `OTLP_WINDOW_MS`). Each refusal is logged with a reason
  (`throttled`, `malformed body`, `bad token`, `query token`, `expired session`)
  and never with the value.

### What a browser may do with a page

- Pages, assets and API answers carry a Content-Security-Policy that starts at
  `default-src 'none'`, and headers against framing, content sniffing, referrers
  and device access (`securityHeaders` in `src/server.ts`).
- The sign-in page and the page for a refused visit have their script and style
  inline and therefore a looser policy (`loginHeaders`). They hold nothing from
  the request and cannot be framed. `/metrics` and `/healthz` are plain text and
  carry no Content-Security-Policy.
- Text from a machine is shown as text, never as HTML. Terminals and desktops
  show what the machine sends; that is their purpose.

### What reaches `sortie` and the machines

- The browser sends choices, never a command line. The server builds every
  command itself and puts only checked values into remote scripts.
- A `sortie schema` that offers a backend or profile no launch could name stops
  the start.
- Child processes never receive a `SORTIE_MANAGER_*` setting, so the trace bearer
  cannot be read on a machine (`src/childenv.ts`). The session token is in no
  child's environment.

### What comes back

- Known forms of credentials are replaced by `[redacted]` in answers, error
  texts, metrics and log lines (`redact`, `redactDeep` in `src/redact.ts`). No
  stack trace is logged or sent: there is no `stack` field.
- Requests, answers, queues, streams and stored data have
  [fixed limits](docs/THREAT_MODEL.md#51-limits). False or torn readings count as
  missing.
- Each request to `/api/*`, `/metrics` and `/healthz` gets one log line on stderr
  with route, status, duration and an ID. Refusals and failures are logged too.

### Stored data

- Profile scripts and the metric history are kept private to your user. The
  server does not start with a profiles folder or a history file that others can
  open.
- `bun src/server.ts --verify-history <file>` proves, without changing anything,
  that a copy of the metric history can be restored.
  [docs/recovery.md](docs/recovery.md) has the steps.

## What it does not promise

- **Protection from your own programs.** A process of the same user can read the
  token and act as you. Another web server on this computer receives the cookie
  when you open it, because browsers share cookies between the ports of a host.
  Any local process can use up the ten attempts and block sign-in or trace
  counts for up to a minute; it gains no access.
- **Roles.** One token allows everything. The log names no person and does not
  record what an action was about to do, or that a WebSocket was opened.
- **Limits on spending.** Signed-in actions have no rate limit.
  `SORTIE_MANAGER_MAX_MACHINES` and `SORTIE_MANAGER_MAX_TTL_SECONDS` limit the
  machines that exist at one time and how long a workload runs, not what they
  cost together.
- **Complete redaction.** It knows forms, not secrets. Terminals (`git show`
  included), desktops and downloaded files are not redacted, and the page shows
  profile scripts in full.
- **Encryption on the wire.** The page uses HTTP on loopback, without TLS and
  HSTS.
- **Log rotation.** Whoever runs the server keeps its stderr.
