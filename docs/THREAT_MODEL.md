# Threat model: sortie-manager

sortie-manager is a web page for one operator. It listens on `127.0.0.1` and
gives whoever holds the session token a shell on every machine of the fleet, the
right to start billed machines and the right to change profile scripts. Two
things follow. The token must not leave the operator's browser, and nothing a
machine prints may be trusted.

This file was checked against the code at release 0.19.1. Each control names the
file that implements it, so that the check can be repeated. A change to a route
or a control also changes this file. The repository names no owner and no review
interval for it: set both before you rely on it.
[SECURITY.md](../SECURITY.md) is the short version for readers from outside and
claims nothing that is not here.

| Section | Answers |
|---|---|
| [1](#1-threats-by-risk) | Which threats exist, how bad each one is and what is left of it |
| [2](#2-what-is-protected) | What an attacker could reach |
| [3](#3-entry-points) | Every route, command, file and input |
| [4](#4-trust-boundaries) | For each boundary: threats, controls, tests, open risks |
| [5](#5-controls-shared-by-the-boundaries) | Limits, redaction, repeated requests, logs, secrets |
| [6](#6-optional-parts) | Nomad, Paseo, artifacts, queue, traces, history, budgets |
| [7](#7-what-a-hostile-token-holder-can-do) | What the token is worth to a thief |
| [8](#8-open-risks) | What is accepted and not fixed |
| [9](#9-defects-that-came-back) | What to check in a new probe, parser or route |

## 1. Threats by risk

The numbers stay as they are: the changelog, the ledger and the tests use them.

| # | Threat | Risk | State | Section |
|---|---|---|---|---|
| T1 | The session token is stolen, or another process of the same user acts as the operator | High | Reduced for other users and for web pages; open for processes of the same user | [4.1](#41-browser-and-server) |
| T2 | One token allows everything: launch, kill, release, prune, update, edit profiles | High | Accepted: there is one operator | [4.1](#41-browser-and-server) |
| T3 | Output of a machine is false or hostile, and the server parses it and the page shows it | High | Reduced | [4.3](#43-server-and-machines) |
| T4 | Actions of a signed-in client have no rate limit and no total | High | Open, unless the operator sets [launch budgets](#66-launch-budgets), which cover part of it | [7](#7-what-a-hostile-token-holder-can-do) |
| T4b | A repeated request starts a second billed machine or repeats an action | Medium | Reduced | [5.3](#53-repeated-requests) |
| T5 | Queues, streams or buffers grow until the server stops answering | Medium | Reduced by fixed limits | [5.1](#51-limits) |
| T6 | `/metrics` without a cookie shows the fleet or starts SSH | Medium | Closed: it serves this process's own series only | [4.1](#41-browser-and-server) |
| T7 | A value put into a remote script becomes shell code | Medium | Closed: only checked values go in | [4.3](#43-server-and-machines) |
| T8 | A desktop preview sends input to the machine | Medium | Closed in the server | [4.4](#44-services-on-the-machines-own-loopback) |
| T9 | A credential in remote output reaches the page or a log | Medium | Reduced: redaction knows shapes, not secrets | [5.2](#52-redaction) |
| T10 | Profile scripts hold secrets and code, and the page reads them all | Medium | Reduced | [4.2](#42-server-and-the-local-sortie) |
| T11 | Nobody can tell who did what | Low | Open: one shared token | [5.4](#54-logs-and-metrics) |
| T12 | The browser hardening has no HSTS | Low | Accepted: loopback HTTP | [4.1](#41-browser-and-server) |

The session token is the single point of failure: T2, T4 and T10 all start with
it.

## 2. What is protected

- **Shells on every machine.** Whoever has the token runs commands as the
  machine's user on the whole fleet.
- **What is on the machines.** Pulled work, diffs, results in `run.log`, process
  lists, desktop screens and the clipboard sent to them (`src/probes.ts`,
  `src/desktop.ts`, `web/desktop.ts`).
- **Money and machines.** A launch bills a cloud account. Release and prune
  destroy machines and their deploy keys.
- **The operator's checkout and scripts.** A launch uploads the chosen folder and
  a profile script (`src/launch.ts`, `src/profiles.ts`).
- **Metric history**, when switched on: samples, workload names and alerts, no
  arguments and no environment (`src/history.ts`).
- **Fleet metadata.** Session IDs, repositories, hosts and token counts.
- **Availability** of the page, the streams and the probes.

## 3. Entry points

The server binds `127.0.0.1:<port>`, 7777 by default (`BIND_HOST` in
`src/config.ts`, `Bun.serve` in `src/server.ts`). Two optional parts open more
loopback listeners: managed [Nomad](#61-nomad) and the [Paseo](#62-paseo)
forwards.

### Routes

"Cookie" means the session cookie and an allowed Host. "Write" adds an allowed
Origin. The rules are in [4.1](#41-browser-and-server).

| Route | Needs | Does |
|---|---|---|
| `GET`, `HEAD` `/`, `/chunk-*`, `/fonts/*`, `/xterm.css` | Cookie | Page, chunks, fonts. A refused visit to `/` gets its 401 or 403 as a page in words (`refusedVisit`) |
| `GET`, `HEAD` `/novnc/*` | Cookie | noVNC modules from the pinned package, by the allowlist `NOVNC_MODULE` (`src/desktop.ts`) |
| `GET /login` | Host | The sign-in page (`src/loginpage.ts`). With `?t=` it answers 401 |
| `POST /login` | Host, Origin | Takes the token, sets the cookie |
| `GET /healthz` (and `HEAD`) | Host | `ok`. Starts nothing |
| `GET /metrics` | Host | This process's own series. With the cookie, and without a foreign Origin or cross-site stamp, the fleet's too |
| `POST /api/otlp/v1/traces` | Host, trace bearer | Counts trace spans ([6.5](#65-agent-traces)). 404 while no bearer is set |
| `GET /api/meta` | Cookie | sortie schema, manager version, interval, launch limits, Nomad job IDs, whether history is on. No local paths |
| `GET /api/sessions`, `/api/sessions/:id` | Cookie | `sortie ls` without `deploy_key`, with its warnings about unreadable records; or `sortie status` |
| `GET /api/sessions/:id/probe` | Cookie | Runs the profile's probe on the machine (`src/probes.ts`) |
| `GET /api/sessions/:id/timeline` | Cookie | Runs `sortie history`, newest 100 events (`src/timeline.ts`) |
| `GET /api/sessions/:id/artifacts` | Cookie | Lists, previews or downloads files ([6.3](#63-session-files)) |
| `GET /api/sessions/:id/usage` | Cookie | Runs `sortie usage -- <id>` for a session's token usage |
| `GET /api/gauntlet` | Cookie | Review statistics of up to 512 sessions, with the token rate in 36 spans of 10 minutes (numbers or null), and recent trace counts |
| `GET /api/history` | Cookie | Stored metrics and alerts, when history is on |
| `GET /api/logs` | Cookie | Searches the last 1,024 log lines |
| `GET /api/doctor` | Cookie | `sortie doctor` for a checked backend, profile, host, provider, folder and optional `--all` |
| `GET /api/recover` | Cookie | Runs `sortie recover --scan` to list untracked Grok agents |
| `GET /api/profiles` | Cookie | Built-in names and every custom script in full |
| `GET /api/provisioning` | Cookie | Launch queue, with the folder name of each checkout and never its path. The page reads it every 5 seconds while a copy is pending |
| `GET /api/nomad` | Cookie | Status or task log of a catalog job |
| `GET /api/sessions/:id/paseo` | Cookie | Version, agent counts and forward of a Paseo session |
| `POST /api/perf` | Write | Page timings, checked as numbers and logged at `debug`. Nothing is stored or returned |
| `POST /api/sessions/:id/pull` | Write | `sortie pull`, up to 20 minutes |
| `POST /api/sessions/:id/pause` | Write | `sortie pause` for a session (ends an active Grok agent turn and marks it no-hold) |
| `POST /api/sessions/:id/resume` | Write | `sortie resume` for a cloud session |
| `POST /api/sessions/:id/recover` | Write | `sortie recover -- <id>` to recover a saved session record or connection |
| `POST /api/sessions/:id/rename` | Write | `sortie rename <id> <name>` with a checked session name |
| `POST /api/sessions/:id/release` | Write | `sortie rm`, with `--force` only for `force: true` |
| `POST /api/sessions/:id/components` | Write | Checks or updates gauntlet and microagent on the machine |
| `POST /api/sessions/:id/kill` | Write | `kill` for one process of the machine |
| `POST /api/prune` | Write | `sortie prune`. An answer that does not list what was removed counts as an error |
| `POST /api/launch`, `/api/provisioning` | Write | Starts 1 to 20 machines through the queue; the first waits for the result |
| `DELETE /api/provisioning/:id` | Write | Cancels copies that still wait |
| `PUT`, `DELETE /api/profiles/:name` | Write | Saves a script, or moves it to the trash |
| `POST /api/nomad` | Write | `run` or `stop` for a catalog job |
| `POST`, `DELETE /api/sessions/:id/paseo` | Write | Starts or ends a loopback forward |
| `/ws/stats` | Write | Telemetry of one machine, shared by its viewers |
| `/ws/term` | Write | Terminal: `attach`, `logs`, `shell`, `session-shell`, `components`, `dmesg`, `show` |
| `/ws/launch` | Write | A launch shown in a terminal. A `started` frame says that `sortie` runs; the page keeps its form open until then |
| `/ws/desktop` | Write | The machine's VNC stream; `viewOnly=1` for previews |
| Anything else | Cookie or write | 404, after the same checks |

A terminal request that is refused after sign-in still opens its socket for a
moment, because a browser hides the answer to a refused upgrade. The server
sends the redacted reason, closes with 1008 and starts nothing (`refuseTerm`).

### Commands without a listener

- `bun src/server.ts --backup-history <dest>` writes a checked copy of the metric
  history.
- `bun src/server.ts --verify-history <source>` proves that a copy can be
  restored. It reads no settings and changes nothing.
- `--help` and `--version` answer before any setting is read. An unknown or empty
  option exits with 2 (`src/cli.ts`, `src/argv.ts`).
- `make sbom`, `make demo` and `make test-browser` are for development. The demo
  and test stand-ins (`scripts/demo-sortie`, `tests/fixtures/fake-sortie`) start
  no machine.

### Files

| File | Holds | Rule |
|---|---|---|
| Profiles folder (`SORTIE_MANAGER_PROFILES_DIR`) | Scripts and their trash | An existing folder that others can enter stops startup |
| Metric history (`SORTIE_MANAGER_HISTORY`), opt-in | SQLite database | [6.4](#64-metric-history) |
| Nomad catalog (`SORTIE_MANAGER_NOMAD`), opt-in | Jobs, maybe a token | [6.1](#61-nomad) |
| Browser storage | Presets, their trash, the launch form, panel sizes and view settings, and how many failures of each launch the opened queue has shown | Read as untrusted; unreadable presets are not overwritten (`web/launch-presets.ts`) |

There is no session store on the server: the token and its age live in memory.

### Other inputs

Environment variables named `SORTIE_MANAGER_*`, and `XDG_CONFIG_HOME` or `HOME`
where the default profiles folder is used. Bun also loads `.env` files from the
working directory; the real environment wins. Local paths in a launch or doctor
request (`dir`, `envFile`, `profileFile`). `sortie schema`. Everything a machine
prints.

## 4. Trust boundaries

### 4.1 Browser and server

Loopback HTTP and WebSocket, without TLS. Against other programs on this
computer, the boundary is the operating system's user separation.

**Threats.** A web page the operator visits sends requests here or reads answers
(cross-site requests, DNS rebinding). Someone learns, guesses or plants a token
(T1). A page or program reads the fleet without a token (T6). The page is framed
or its content reinterpreted.

**Controls**, all in `src/server.ts` unless named:

| Control | How it works |
|---|---|
| Loopback only | `BIND_HOST` is a constant (`src/config.ts`), not a setting |
| Host allowlist | Every route. `127.0.0.1:<port>`, `localhost:<port>` and `[::1]:<port>`; on port 80 also the three names alone, as browsers send them (`loopbackHosts`). Case does not matter, a trailing dot does. Otherwise 421 |
| Origin allowlist | Required for writes and WebSockets. A read may have none, but a foreign one is refused. 403 |
| Cross-site stamp | `Sec-Fetch-Site` with `cross-site` or `same-site` in any comma-separated element, in any case, is refused with 403 (`crossSiteFetch`) |
| Order of checks | `denied(req, acts)`: Host, Origin, stamp, cookie (401). Unknown paths pass through it before they answer 404 |
| Malformed address | A request whose target cannot be parsed gets 421, one log line with the method only, and a count on `/metrics` |
| Token | 32 random bytes for each start (`TOKEN_BYTES`). Compared as SHA-256 digests with `timingSafeEqual` |
| Cookie | `sortie_manager_<port>` with `HttpOnly; SameSite=Strict; Max-Age=604800; Path=/`. The bare name `sortie_manager` is accepted too. No `Secure`: browsers drop such a cookie over loopback HTTP. Of several cookies with one name the last counts, so one planted earlier cannot hide it (`cookieOf` in `src/httpbody.ts`) |
| End of a session | 7 days after the start (`SESSION_MAX_MS`), by a clock that counts sleep (`bootClock` in `src/clock.ts`). After that the right token is refused as well, and only a restart gives a new one |
| Link | Printed once on stdout, never on stderr or in the log. The token is in the fragment (`/login#<token>`), which browsers do not send. The page removes it from the address and posts it. In a query it is refused, even when right |
| Guessing | Ten failed sign-ins in 60 seconds, then every attempt gets the same 401, the right token too. An attempt counts before its body is read, so parallel guesses do not get past. A success clears the count (`LOGIN_MAX_FAILURES`, `LOGIN_WINDOW_MS`) |
| Path segments | Session and profile names are decoded once and then checked; the verbs are not decoded |

A refused sign-in is logged as `login refused` with the request ID and one
reason: `throttled`, `malformed body`, `bad token`, `query token`,
`expired session`. The presented value is never logged. `/metrics` counts
sign-ins in `sortie_manager_logins_total`.

**Response headers.** `securityHeaders(port)` covers pages, assets, API answers
and errors, `POST /login` included:

- `Content-Security-Policy` starts at `default-src 'none'`. Scripts, styles and
  fonts come from this server only, images also from `blob:` and `data:`, workers
  also from `blob:`. Connections go to this server and to
  `ws://127.0.0.1:<port>` and `ws://localhost:<port>` at the port it is bound to.
  Frames, plugins and `<base>` are forbidden, and forms post here only.
- `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`,
  `Referrer-Policy: no-referrer`, `Cross-Origin-Opener-Policy: same-origin`.
- `Permissions-Policy` denies camera, microphone, geolocation, payment, USB,
  serial, motion sensors, clipboard, full screen and wake lock. `/` alone may use
  `fullscreen` and `clipboard-read`, for its desktop tab.

Two pages have their script and style inline: `GET /login` and the page for a
refused visit to `/`. For them `loginHeaders(port)` allows `'unsafe-inline'`
scripts and styles, `data:` images and requests to this server, and denies the
rest, framing included. Both are constants that hold nothing from the request
(`src/loginpage.ts`). `/metrics` and `/healthz` are not documents and carry only
`nosniff`, `DENY`, `no-referrer` and the denying `Permissions-Policy`.

Answers of `/api/*` are `no-store`, except the reads that the page repeats: these
are `private, no-cache` with an ETag.

**Page.** Remote text is set with `textContent`. The places that insert HTML
(`mountDialog` in `web/dialog.ts`, `web/operations.ts`, `web/paseo.ts` and
`setupLaunchBudget` in `web/presets.ts`) insert markup from the bundle, without
remote values. Terminal bytes go to xterm and desktop pixels to noVNC. A link in
terminal output opens only as `http` or `https`, in a new tab without an opener
(`openTerminalLink` in `web/term.ts`). Stored presets are checked each time they
are read (`parsePresets` in `web/presets.ts`).

**Tests.** `tests/server.test.ts`, `tests/server-clock.test.ts`,
`tests/fuzz-http-boundary.test.ts`, `tests/log.test.ts`, `tests/term.test.ts`,
`tests/presets.test.ts`, `tests/web-dialogs.test.ts`.

**Open risks.**

- A process of the same user can forge every header, read the token from the
  browser's storage or the terminal, and act as the operator.
- Browsers send a cookie to every port of a host. A web server on another local
  port, for example behind a `sortie port` forward, receives the cookie when the
  operator opens it. Its page cannot act here (Origin and stamp), but the server
  behind it has the token.
- Any local process can use up the ten sign-in or trace attempts and lock the
  operator or the exporter out for up to a minute at a time. It gains no access.
- Any local process can read this server's own series on `/metrics` by sending
  the right Host.
- The token cannot be changed or withdrawn without a restart.

### 4.2 Server and the local `sortie`

The server starts `sortie`, which holds the cloud and SSH credentials.

**Threats.** A form value becomes an option or a second argument of `sortie`. A
setting points to the wrong program. A secret of this server reaches a child
process. A profile script is lost, replaced or readable by others (T10).

**Controls.**

| Control | How it works | Where |
|---|---|---|
| Arguments are built here | The browser sends a specification or a kind, never arguments. No shell is involved | `launchArgv` in `src/launch.ts`, `termArgv` in `src/termargv.ts` |
| Launch fields | Each value has a type, a length and a character check. A name must be in the lists of `sortie schema`. Paths must be absolute and exist. A value that is no boolean is refused, not read as "no" | `src/launch.ts` |
| Optional launch fields | `name`, `labels`, `rendezvous`, `holdMode` (`--no-hold`, `--hold`) and a lifetime are taken only where `sortie schema` offers them | `parseSchema` in `src/sortie.ts` |
| Session IDs | Only `SESSION_ID` passes. `status`, `history`, `pull`, `rm`, `usage` and `recover` get it after `--`. `ssh`, `port`, `attach`, `logs`, `pause`, `resume` and `rename` (with a checked `SESSION_NAME` that does not start with `bc-`) take the ID directly, so for these the check is the only guard, and it is made in the route, in `termArgv`, in `Collector` and in `PaseoTunnels` | `src/session.ts`, `src/launch.ts` |
| Doctor | `host` only with the `ssh` backend (`validateHost`), `provider` only with the `provider` backend (`PROVIDER_NAME`), `dir` must exist, `all` only when `sortie schema` lists `doctor --all` | `src/server.ts`, `src/launch.ts` |
| Schema | A blank version, or a profile or backend that a launch could never name (blank, padded, invisible characters, too long, listed twice), stops startup | `enumOf` in `src/sortie.ts` |
| Settings | An unknown or misspelled `SORTIE_MANAGER_*` name stops startup, as do paths that are relative or hold invisible characters | `src/config.ts` |
| `sortie` itself | `SORTIE_MANAGER_SORTIE` is a name on `PATH` or an absolute path, never an option or a command line | `src/config.ts` |
| Child environment | Children get the environment without every spelling of `SORTIE_MANAGER_*` ([5.5](#55-secrets)) | `src/childenv.ts` |
| Process groups | Each child runs in its own group with a limit on time and output ([5.1](#51-limits)) | `src/spawn.ts` |
| Stop | At SIGINT, SIGTERM or SIGHUP (ignored under `nohup`) every step of the cleanup runs, even after one failed, and a second signal does not cut it short. A failure is logged as `shutdown cleanup failed` and the exit code is 1 | `stopAll`, `main` in `src/server.ts` |

**Profile scripts** (`src/profiles.ts`):

- The folder must be private: with any group or other access the server does not
  start (`ensureUsableDir` in `src/config.ts`).
- A script needs a `#!` line, is at most 256 KiB and holds no NUL. Its name is 1
  to 40 lowercase letters, digits and hyphens, and none that Windows reserves. It
  is written with mode `0700`, synced and renamed into place.
- Before a script is replaced or deleted, the old one goes to `.trash/`, which
  keeps the newest 32 for each name. If that copy fails, the save or delete is
  refused and the script stays.
- A script that is a symbolic link stays one. The file behind it, which may be
  outside the folder, gets the new text and mode `0700`.
- `GET /api/profiles` returns every script in full. The page needs them, so a
  secret in a script is visible to whoever holds the token. The launch form warns
  not to put secrets into the instructions, which the provider reads.

**Tests.** `tests/launch.test.ts`, `tests/fuzz-launch.test.ts`,
`tests/termargv.test.ts`, `tests/schema-sortie.test.ts`, `tests/config.test.ts`,
`tests/fuzz-config.test.ts`, `tests/childenv.test.ts`, `tests/profiles.test.ts`,
`tests/fuzz-profiles.test.ts`, `tests/spawn.test.ts`.

**Open risks.** Whoever controls the operator's environment, `PATH` or `.env`
file chooses the program that runs. A profile script runs with all rights of its
machine. Copies of the profiles on another computer are the operator's work
([recovery](recovery.md)).

### 4.3 Server and machines

Every read of a machine is `sortie ssh <id> -- <script>`, with a script this
server wrote. A machine, its workloads and its output are untrusted.

**Threats.** A value put into a script runs as shell code (T7). Output is false,
torn, endless or made to break a parser, the page or the metrics page (T3). It
carries credentials (T9). A machine does not answer (T5).

**Values that go into a script.** Everything else is a constant of the program, a
separate argument or standard input.

| Value | Check | Where |
|---|---|---|
| Session ID | `SESSION_ID`: digits and one hyphen | `src/session.ts`, `requireSessionId` in each script builder |
| Process ID and start time for `kill` | Whole numbers; the ID from 2 to 4,194,304 (`PID_MAX`). With a start time, the machine compares it to `/proc/<pid>/stat` first, so a reused ID is not hit | `src/server.ts`, `src/pid.ts` |
| Commit for `show` | `COMMIT_ID`: 7 to 40 hexadecimal digits | `src/termargv.ts` |
| Sampling interval | Whole number of seconds, at least 1 | `collectorScript` in `src/stats.ts` |
| Socket path of `tailscaled` | Comes from the machine. An absolute path of plain characters, or it is not used; always quoted | `TAILSCALE_STATUS` in `src/probes.ts` |
| Port of the VNC server | Comes from the machine. Tested as a number in the script | `DESKTOP_SCRIPT` in `src/desktop.ts` |

A `tailscale` program beside the daemon runs only when it belongs to the probe's
user or to root. Remote scripts are POSIX `sh`, test the tools they need and set
`LC_ALL=C` where they match text, because machines with BusyBox or musl are
supported too.

**What the parsers refuse.**

| Input | Rule | Where |
|---|---|---|
| Framing | A section ends at a line that starts with `@@end`; the same text inside a line is data | `src/frames.ts` |
| Telemetry | Numbers are plain decimals. Negative, torn, overflowing or impossible readings count as missing, never as zero. Percentages stop at 100, CPU use of one process at 100% per core | `src/stats.ts`, `pct.ts` |
| Processes | A row that is cut off, whose ID is outside 2 to `PID_MAX` or whose start time is no whole number is dropped | `src/stats.ts` |
| Disks | `df` counts only when it printed a data row. Impossible rows are dropped | `src/stats.ts` |
| Probe output | Long lines are cut on the machine, process lines to 200 characters (300 for Blender) | `src/probes.ts` |
| gauntlet journal | 5,000 events of one run. Agent names are cut to 128 characters, and past 32 agents the rest are added up as `other` | `src/gauntlet.ts` |
| Metrics page of a machine | At most 2 MiB, or the read fails; it is never cut short. Without `curl`, `wget` writes the page to a temporary file on the machine, which is removed when the script exits. Lines that are not valid samples are dropped. Labels this server adds win: a label of the machine with the same name becomes `exported_…`. Series named `sortie_manager_*` are dropped. Time stamps become milliseconds; one that is negative, ambiguous or past 2100 is removed | `src/metrics.ts` |
| Another run on the same machine | A journal, a metrics port or a process that belongs to another session or another user is left out | `otherSessionsRun` in `src/gauntlet.ts`, `scrapeScript` in `src/metrics.ts`, `notOtherSessions` in `src/probes.ts` |
| Text | Broken UTF-16 becomes U+FFFD, control characters are removed from history, Nomad and file previews, and names are compared in one Unicode form | `src/text.ts`, `invisible.ts` |
| Keys from outside | Tables keyed by remote names have no prototype, so `__proto__` is only a name | `src/gauntlet.ts`, `src/log-search.ts`, `src/agent-telemetry.ts` |
| JSON from `sortie` | At most 1,000 levels deep, or it is a protocol error | `MAX_JSON_DEPTH` in `src/sortie.ts` |
| Readings in the page | Drawn only when they are finite numbers | `web/resources.ts`, `web/telemetry.ts`, `web/mean.ts`, `web/bytes.ts` |

A failed read is not kept: the next request asks again, and one dead machine does
not spoil the answer for the others (`ttlCached` in `src/server.ts`). Missing
telemetry stays `null` and is shown as `n/a`.

**Tests.** `tests/fuzz-shell-splice.test.ts`, `tests/probes.test.ts`,
`tests/stats.test.ts`, `tests/gauntlet.test.ts`, `tests/metrics.test.ts`,
`tests/frames.test.ts`, `tests/fuzz-remote-parsers.test.ts`,
`tests/fuzz-remote-json.test.ts`, `tests/server-cache.test.ts`.

**Open risks.** A machine can still report plausible false values. Terminals and
desktops show what the machine sends.

### 4.4 Services on the machine's own loopback

Remote scripts talk to services on the machine and trust that the port belongs to
the service they expect: gauntlet's metrics (the port in
`~/.sortie/<id>/env`, or 9464), the Nomad client API (4646), the kubelet health
page (10248) and a VNC server. Their answers are parsed like all other output.

- **Nomad.** On workers with TLS, the probe uses the worker's client key and
  access token on the machine and returns neither (`nomadFetch` in
  `src/probes.ts`).
- **gauntlet metrics.** Only the port number is read from the session's
  environment file. No value of that file is returned.
- **VNC.** The port is the one the server was started with, or the lowest from
  5900 to 5999 that listens on `127.0.0.1`, `[::1]`, `::ffff:127.0.0.1` or on
  every address, or 5901. The server needs no password; SSH is the protection.
  If it asks for one, the desktop closes and says so.

**View-only previews (T8).** The page opens previews with `viewOnly=1`, and
`viewOnlyFilter` in `src/desktop.ts` then decides in the server what may pass:
the opening handshake once, and messages that ask for a picture
(`SetPixelFormat`, `SetEncodings`, `FramebufferUpdateRequest`,
`EnableContinuousUpdates`, `ClientFence`, `SetDesktopSize`). Keys, pointer,
clipboard and power commands are dropped. The bytes of a clipboard message
(`ClientCutText`) are dropped as they arrive, whatever its length, and the
messages after it are judged as usual. A message of an unknown type ends the
passage: it and everything after it is held, at most 4,096 bytes, and never passed
on. A desktop that is opened in full takes input; that is its purpose.

**Tests.** `tests/desktop.test.ts`, `tests/fuzz-desktop.test.ts`,
`tests/server.test.ts`.

**Open risk.** Another program on the machine can answer on an expected port and
feed the page false data.

### 4.5 Build and runtime

**Threats.** A dependency, a tool or a CI step is replaced. The build differs
from the source.

| Control | Where |
|---|---|
| Every dependency has an exact version, and `bun.lock` holds a SHA-512 for each package | `package.json`, `bun.lock` |
| `make install` deletes `node_modules` and installs from the lock file only. A new version must be 7 days old before it can enter the lock file. No dependency may run an install script (`trustedDependencies: []`) | `Makefile`, `bunfig.toml`, `package.json` |
| The registry is named in every install and audit | `Makefile`, `bunfig.toml` |
| Gates run without `.env` files, with a pinned Bun, locale, time zone and time stamp, and name a missing tool instead of skipping it | `Makefile`, `package.json`, `.bun-version` |
| `make check` type-checks with `skipLibCheck: false`, tests, audits and checks the shell scripts. `make validate` lints without a warning allowed; the rules refuse `eval` and its implied forms | `package.json`, `tsconfig.json`, `bunfig.toml` |
| The page is built in memory at the first request, without source maps, from files checked as UTF-8. Two builds of one tree are identical | `src/page.ts` |
| The optional single program (`make build`) holds the page in one packed file and cannot generate code from strings | `scripts/compile.ts`, `src/embedded.ts` |
| `make sbom` lists every package of the lock file as CycloneDX | `scripts/sbom.ts` |
| CI has read access only, does not keep the checkout token, pins each action to a commit, pins the runner systems and the shellcheck archive by hash, and stops after 15 minutes. It saves the package cache only after a successful install | `.github/workflows/ci.yml` |
| Dependabot proposes updates for packages and actions and may not run foreign code. The versions of Bun, uv, Python and the browser tests are raised by hand | `.github/dependabot.yml`, `.tool-versions` |
| The browser tests use pinned uv, Python and packages, the public index only, and caches in the checkout | `tests/browser/run.py`, `Makefile` |

**Tests.** `tests/release.test.ts`, `tests/embedded.test.ts`,
`tests/assets.test.ts`.

**Open risks.** The Python packages of the browser tests are pinned by version,
not by hash. The checksums of gauntlet and microagent updates are checked by
those programs, not here (`src/components.ts`).

## 5. Controls shared by the boundaries

### 5.1 Limits

Past a limit the request is refused, the oldest entry goes or the output is cut.
None of them waits without an end.

| What | Limit | Constant, file |
|---|---|---|
| Request body, and the launch in a `/ws/launch` address | 512 KiB | `MAX_BODY_BYTES`, `src/httpbody.ts` |
| Request line and headers | 528 KiB | `MAX_HEAD_BYTES`, `src/server.ts` |
| Terminal size | 1 to 1,000 rows or columns | `MAX_DIM`, `src/httpbody.ts` |
| Launch field | 4,096 characters; 64 items in a list; instructions 4,000 bytes; label value 256 bytes | `src/launch.ts` |
| SSH reads | 16 at a time, 1,024 waiting, 60 seconds in the queue, 60 seconds each | `SSH_PARALLEL`, `SSH_MAX_WAITING`, `SSH_WAIT_TIMEOUT_MS`, `SSH_PROBE_TIMEOUT_MS`, `src/server.ts` |
| Output of one SSH read | 8 MiB | `SSH_STDOUT_KEEP_BYTES`, `src/server.ts` |
| `sortie` call | 10 minutes, pull 20 minutes, output 16 MiB | `CALL_TIMEOUT_MS`, `STDOUT_KEEP_BYTES`, `src/sortie.ts`; `PULL_TIMEOUT_MS`, `src/server.ts` |
| Component check or update | 10 minutes | `COMPONENTS_TIMEOUT_MS`, `src/server.ts` |
| Live streams (telemetry, terminals, desktops) | 256 together | `STREAMING_MAX`, `src/server.ts` |
| Idle telemetry streams kept for the fleet view | 32, for 45 seconds. They make room for new streams | `src/server.ts` |
| Reader that takes no data | 30 seconds, then the stream ends | `DESKTOP_STALL_MS`, `TERM_STALL_MS`, `src/desktopws.ts` |
| Work that goes on after its tab closed | Component update 10 minutes, launch 65 minutes | `ORPHAN_MS`, `src/server.ts`; `PROVISION_RUNTIME_MS`, `src/provisioning.ts` |
| Telemetry without a sample | The longer of 60 seconds and two intervals plus 30 seconds, then the stream restarts | `stallMsFor`, `src/collector.ts` |
| Telemetry without a frame end | 2 MiB | `FRAME_TAIL_KEEP`, `src/collector.ts` |
| Error output of a stream | 2,048 characters, cut from at most 18,433 | `STDERR_KEEP`, `src/spawn.ts` |
| Sessions in one `/api/gauntlet` request, and in each cache | 512 | `MAX_FLEET_IDS`, `src/server.ts` |
| Log search | 1,024 lines kept, 100 returned, 2,048 bytes for each text, 256 bytes for the search | `src/log-search.ts` |
| Custom profiles | 256 KiB each, read 16 at a time | `src/profiles.ts` |

The limits of the optional parts are in [section 6](#6-optional-parts).

`collectOutput` reads a child's output to the end but keeps no more than the
limit. At the time limit it kills the whole process group. A timer longer than a
JavaScript timer can hold is split instead of firing at once (`src/timers.ts`).
`/api/*` and `/metrics` have no HTTP timeout of their own; the limits of the
calls behind them apply. The refusal of an SSH read is
`too many SSH reads at once, try again`.

**Tests.** `tests/spawn.test.ts`, `tests/fuzz-spawn.test.ts`,
`tests/collector.test.ts`, `tests/desktop-backpressure.test.ts`,
`tests/fuzz-desktopws.test.ts`, `tests/fuzz-concurrency.test.ts`,
`tests/server.test.ts`, `tests/server-cache.test.ts`.

### 5.2 Redaction

`redact` in `src/redact.ts` replaces credential values with `[redacted]`. It
removes terminal escapes first, so they cannot split a name from its value. It
knows:

- values after names such as token, secret, password, key and credential, in
  flags, assignments, JSON, YAML and quoted lists;
- `Authorization` headers and bearer values;
- passwords in addresses and in `curl -u`;
- private keys, also when they run over several lines;
- bare tokens with known beginnings, for example `ghp_`, `github_pat_`, `sk-`,
  `xoxb-`, `AKIA`, `glpat-` and `npm_` (`SECRET_BARE`).

Text is redacted before it is cut (`redactedTail`, `redactedHead`), so a cut
never separates a value from its name. `redactDeep` does the same for every text
in a JSON answer.

It covers probe cards, component output, the error text of every remote call,
`sortie` answers and errors (`fromSortie`), every 400 (`bad`), doctor reports
(`cleanDoctorReport`), launch results (`cleanLaunchResult`), warnings, Nomad text
and task logs, file previews, workload names and alerts in the history, log
fields, and labels and help texts on the fleet's metrics page. Log lines and
answers carry no stack trace: there is no `stack` field. When `sortie` cannot be started, the page reads only
`cannot run sortie`; the path and the cause are in the log.

A label of a machine's metrics page that is named like a credential loses its
whole value (`isCredentialLabel` in `src/metrics.ts`), because a value alone shows
no known form. That holds for `token`, `secret`, `password`, `passwd`,
`passphrase`, `credential`, `credentials`, `authorization`, and an `api`,
`access`, `private` or `auth` key, also as a part of a longer name between
underscores, for example `openai_api_key` or `aws_access_key_id`. A name that ends in `type`, such as
`gauntlet_token_type`, says what kind of value it is and keeps it.

Redacted text is for reading. It is never parsed again as data.

**Not redacted:** terminals, `git show` included, desktops, and downloaded files.

**Tests.** `tests/fuzz-redact.test.ts`, `tests/error-causes.test.ts`,
`tests/server.test.ts`, `tests/metrics.test.ts`.

**Open risk.** Redaction recognises shapes. A credential in a form it does not
know is shown.

### 5.3 Repeated requests

A browser may send an action again after it lost the answer. Without a check, a
second launch would bill a second machine (T4b).

| Case | Answer |
|---|---|
| The same `Idempotency-Key` with the same content | The first result again; the action does not run twice |
| The same key with other content | 409 |
| The same action while the first still runs, with or without a key | It joins the running one |
| A launch that already runs as a terminal, or the other way round | 409. The queue and `/ws/launch` claim the launch before anything waits |
| A terminal update that already runs on the machine | 409 |
| The action failed | The key is free, and the next try runs. In the launch queue the failed result stays |

Results stay for 10 minutes (`DedupLedger` in `src/idempotency.ts`, at most 512
or 1,024 entries), launch jobs for 30 minutes (`src/provisioning.ts`). For an
attached launch the key stays claimed after exit 0 or a signal. It is free after
an exit of 1 to 127 or 130, which is `sortie`'s own report that the launch failed.

The page sends one key for each click and keeps it while the outcome is unknown
(`submitKey`, `releaseSubmitKey` in `web/app.ts`). Saving a profile without a
change does nothing.

**Tests.** `tests/idempotency.test.ts`, `tests/fuzz-idempotency.test.ts`,
`tests/provisioning.test.ts`, `tests/server.test.ts`.

**Open risk.** A retry that comes after the window, or with a new key, runs
again.

### 5.4 Logs and metrics

The log is one JSON object per line on stderr (`src/log.ts`). `/api/*`,
`/metrics` and `/healthz` get a line for each request, with route, status,
duration and a request ID, which the answer carries as `x-request-id`. A client
may choose the ID, but not one that contains the session token or the trace
bearer. Refusals (`request denied`, `login refused`), failed calls, failed
streams, uncaught errors and the start and stop of the server are logged too.
Lines from work without a request, such as streams, have no request ID
(`bindProcessContext` in `src/requestctx.ts`).

`/metrics` counts requests, SSH reads, `sortie` calls, streams, sign-ins, page
failures, trace spans and alerts (`src/registry.ts`). Outcomes and routes come
from fixed lists, so a client cannot create series (`src/route.ts`).

Durations use a monotonic clock and time stamps the wall clock, so a clock change
does not break a time limit (`src/clock.ts`).

**Tests.** `tests/log.test.ts`, `tests/fuzz-log-registry.test.ts`,
`tests/server.test.ts`.

**Open risks (T11).** The token names no person. An opened WebSocket is not
logged, and neither is what an action was about to do (target, process,
launch). Nothing rotates the log; whoever keeps stderr does that.

### 5.5 Secrets

| Secret | Path |
|---|---|
| Session token | Made at the start, in memory. Printed once on stdout, then in the browser's cookie. Never in a child's environment |
| Trace bearer (`SORTIE_MANAGER_OTLP_TOKEN`) | 43 to 128 base64url characters from the environment. Allows trace counts only and keeps its own digest, even when it equals the session token. Changed by a restart; there is no list of withdrawn ones. [agents.md](agents.md) says how to make one |
| Nomad token and key | [6.1](#61-nomad) |
| Cloud and SSH credentials | Stay with `sortie`. This server does not read them |
| Secrets in profile scripts | [4.2](#42-server-and-the-local-sortie) |

Children that are not terminals get `childEnv`, terminals `sessionEnv`, which
also sets `TERM` (`src/childenv.ts`). Both leave out every name that reads as
`SORTIE_MANAGER_*` after case, padding, invisible characters and separators are
evened out. A workload can read its own `/proc/<pid>/environ`, so the bearer must
not be there. `XDG_CONFIG_HOME` stays: `sortie` finds its own settings with it.
At the start, `scrubOtlpEnv` also removes the bearer from this process's
environment, as a second line of defence. A variable set after a child has
started stays in that child.

**Tests.** `tests/childenv.test.ts`, `tests/config.test.ts`.

## 6. Optional parts

### 6.1 Nomad

The operator lists jobs in a catalog file, and the page can start, stop and read
these jobs only. [nomad.md](nomad.md) describes the setup.

- **Catalog** (`readNomad` in `src/nomad.ts`). One open, without following a
  link, at most 1 MiB. Refused are an unknown key at the top, a repeated `ID`,
  `Stop: true`, a namespace other than `default`, a region other than `global`,
  and `ID`, `Stop`, `Namespace`, `Region` or `Token` in a spelling that Nomad
  would accept but this check would miss. A file that holds a token must have no
  group or other access.
- **Connection.** Always `127.0.0.1`, no redirects, no proxy, 8 seconds without
  data, answers up to 2 MiB (the allocation list 64 MiB).
- **Managed server.** Port 4646 only and no token in the catalog. With `tlsDir`,
  the server must present exactly the certificate in that folder. `cli-key.pem`
  and the token file must have no group or other access, and none of these files
  may be a link. `sortie nomad start` runs for a write only, so a look at the page
  does not wake a stopped server.
- **Status** shows at most 32 allocations. A worker is linked to a session only
  when that session is in the fleet.
- **Task logs** need an allocation and a task of a catalog job. The server reads
  32 KiB, does not show the first 8 KiB of a longer log, because they could begin
  in the middle of a secret, and returns at most 16 KiB with the access token and
  known credentials removed.

Tests: `tests/nomad.test.ts`, `tests/nomad-replay.test.ts`,
`tests/fuzz-artifacts-nomad.test.ts`. Open risk: whoever can write the catalog
chooses what runs on the cluster.

### 6.2 Paseo

The page can forward the Paseo daemon of a session to a local port
([operations.md](operations.md#paseo)). The session must have the `paseo` profile,
and a forward needs a machine that is not stopped, failed or refused. On the
machine, the profile's process must be a Paseo program from
`~/.sortie/paseo-bun/` that listens on `127.0.0.1` (`paseoProbe` in
`src/paseo.ts`). At most 16 forwards are open, one for each session, and each has
20 seconds to start.
A forward ends with a stop, a release, the end of the server, or when `sortie`
no longer knows the session. The agent list returns counts only.

Tests: `tests/paseo.test.ts`. Open risk: every program on this computer can use
the forwarded port.

### 6.3 Session files

The page lists `~/.sortie/<id>/artifacts/` on the machine (`src/artifacts.ts`). A
Python script opens each part of the path from the session folder down without
following links, and serves only regular files without a second hard link.
`~/.sortie` itself may be a link to another disk. The requested path goes over
standard input, not into the script.

It lists at most 250 files, 16 folders deep, out of 20,000 entries. A preview is
32 KiB of UTF-8 text, redacted. A download is at most 4 MiB, unchanged, sent as
`application/octet-stream` with a cleaned file name and a policy that allows
nothing.

Tests: `tests/artifacts.test.ts`, `tests/fuzz-artifacts-nomad.test.ts`. Open
risk: a downloaded file is untrusted and not redacted.

### 6.4 Metric history

An SQLite file that the operator names, off by default
([metric-history.md](metric-history.md)). The server creates it with mode `0600`.
An existing one must be a regular file without a second hard link, owned by the
operator, with no group or other access. Keep its folder private as well, because
SQLite puts two more files beside it.

Every open checks integrity, foreign keys and the schema version
(`HISTORY_SCHEMA_VERSION`). One older version is taken over; any other is
refused. `--backup-history` writes a copy with mode `0600`, never over an
existing file, and checks what it wrote. `--verify-history` makes the same checks
without writing.

It keeps one reading for each 15 seconds of up to 16 watched sessions for 7 days,
in at most 256 MiB, and drops the oldest ten minutes when it is full. A request
covers at most 8 sessions.

Tests: `tests/history.test.ts`, `tests/fuzz-history-store.test.ts`. Open risk:
workload names are stored as they are after redaction.

### 6.5 Agent traces

`POST /api/otlp/v1/traces` counts gauntlet and microagent spans
([agents.md](agents.md)). It takes the bearer, never the cookie. A foreign Origin
or a cross-site stamp is refused before the attempt counts, because any web page
can make the browser post here. After ten wrong bearers in 60 seconds every
attempt gets the same 401 (`OTLP_MAX_FAILURES`, `OTLP_WINDOW_MS`). An invalid
body gets a 400 without detail; the cause is in the log.

| Limit | Value |
|---|---|
| Per request | 64 resources, 64 scopes in each, 1,024 spans |
| Accepted per minute | 8,192 spans |
| Kept | 8,192 spans, for 30 minutes |

Of a span only its IDs, its parent, its kind and its session are kept, no other
attribute and no content, and the page gets counts (`src/agent-telemetry.ts`).
Tests: `tests/agent-telemetry.test.ts`. Open risk: whoever has the bearer can
invent counts for any session.

### 6.6 Launch budgets

`SORTIE_MANAGER_MAX_MACHINES` limits the saved sessions plus the launches in
progress, `SORTIE_MANAGER_MAX_TTL_SECONDS` the lifetime of a workload
([launch-budgets.md](launch-budgets.md)). All launches pass one check in turn
(`LocalLaunchBudget` in `src/launch-budget.ts`), at most 16 wait for it. When the
number of sessions cannot be read, or `sortie` warns that it could not read some,
the launch is refused with 503.

The budget counts this computer's `sortie` records. It does not see launches
from elsewhere, does not add up what was spent, and the lifetime depends on
`sortie` to end the machine.

Tests: `tests/launch-budget.test.ts`, `tests/fuzz-provisioning-budget.test.ts`.

### 6.7 Launch queue

Launches from the page and from `/ws/launch` share four places
(`src/provisioning.ts`, [fleet-provisioning.md](fleet-provisioning.md)). A
request starts at most 20 machines, 80 copies may wait, each at most 10 minutes,
and 64 jobs are kept. A launch may take 65 minutes, a little more than `sortie`
allows itself to start a machine and to undo a failed start.

Cancelling removes copies that still wait. When the server stops, running
launches get SIGTERM, and `sortie` removes the machine and the deploy key it had
made, which can take two minutes longer than the server lives.

Tests: `tests/provisioning.test.ts`, `tests/copies.test.ts`. Open risk: with
`sortie` before 0.33.1, or when a launch is killed, a machine and its key can
stay behind.

## 7. What a hostile token holder can do

The token holder is meant to be the operator, so these are not defects. They show
what a stolen token is worth.

- **Spend without a limit.** Repeat a launch with new keys. The queue slows this
  down, and `SORTIE_MANAGER_MAX_MACHINES` limits the machines that exist at one
  time, not the sum.
- **Destroy the fleet.** Release with `force`, prune, and kill any process from
  ID 2 on. The confirmation dialogs are in the browser; a direct request skips
  them. A bulk action also covers ticked machines that the filter hides.
- **Tie up the server.** Open many streams or ask for statistics again and again,
  up to the limits in [5.1](#51-limits).
- **Read everything.** Profile scripts, repositories, hosts, folders, files,
  desktops.
- **Type and click** on every desktop and in every shell.

## 8. Open risks

| Risk | Why it stays |
|---|---|
| Processes of the same user can act as the operator (T1) | The operating system gives them the same rights |
| A web server on another local port receives the cookie (T1) | Cookies do not separate ports |
| A local process can lock out sign-in or trace ingest for a minute at a time (T1) | Attempts are counted for the whole server, since every client has the same address |
| One token, no roles (T2) | There is one operator |
| No rate limit or total for signed-in actions (T4) | Only the optional budgets limit launches |
| No limits beyond those in 5.1 (T5) | Enough for one operator |
| A credential in an unknown form is shown (T9) | Redaction knows shapes |
| No person in the log, no record of what an action intended, no log rotation (T11) | One token; stderr belongs to whoever runs the server |
| No HSTS (T12) | It has no meaning for loopback HTTP |

## 9. Defects that came back

These kinds of mistakes were made more than once. Check a new route, probe or
parser for them.

- A new way to show or log text that skips redaction, or that cuts before it
  redacts.
- Trust in an exit code where only the output shows that a tool worked.
- A bad line from one machine that breaks the metrics page of all.
- A negative, torn or too large reading shown as a number, or a missing one as
  zero.
- `__proto__`, control characters, invisible characters or a second Unicode
  spelling that split or merge names.
- A check that is separated from its record by an `await`.
- A child process that gets the environment unfiltered.
- Shell syntax that only bash knows, and Windows line ends in a file read on the
  machine.
- A time limit that a change of the wall clock breaks.
