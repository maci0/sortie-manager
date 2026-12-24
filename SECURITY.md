# Security

sortie-manager is a single-operator, loopback-only web app. It binds
`127.0.0.1` only, requires a per-start session token for `/ws/*`,
`/novnc/*`, the app shell (`/` and its chunks), and `/api/*` except
`POST /api/otlp/v1/traces` (Host plus a dedicated ingest bearer, never
the session cookie — its digest stays its own even when the operator
sets the same string for both, so ingest stays on while a cookie-only
POST still 401s, `src/server.ts`; generate the bearer with
`openssl rand -hex 32` and rotate it by setting a new value and
restarting — no hot reload or revocation list, `docs/agents.md`),
cookie-free `GET /metrics`
(self series only, below) and cookie-free `GET /healthz`
(liveness `ok` only, no fan-out), and checks Host on every
route (and Origin for writes and WebSockets). Document/API replies carry a
Content-Security-Policy, `nosniff`, `X-Frame-Options: DENY`,
`Referrer-Policy: no-referrer`, `Cross-Origin-Opener-Policy: same-origin`,
and a denying `Permissions-Policy` (camera/microphone/geolocation/payment).
`GET /healthz` requires no cookie (Host check only) and answers `ok` without any fleet fan-out. `GET /metrics` requires no cookie (Host check only) and serves only this process's own `sortie_manager_*` series; the fleet
page (machine/repo labels, token counts) requires the session cookie.
See [docs/THREAT_MODEL.md](docs/THREAT_MODEL.md) for the
risk-ranked model, entry points, and known gaps; this file makes no claim
beyond that document.

The session token grants shell access to every fleet machine. Never share the printed login link or `sortie_manager_<port>` cookie. Keep the port on loopback. For remote access, forward it yourself over SSH, for example.

## Reporting a vulnerability

This repository specifies no security contact, disclosure address or response timeline. Do not infer one. Report suspected vulnerabilities to your checkout’s operator (the maintainer who supplied it) through an established channel. Intake, triage and fix announcements are manual here.

## Supported versions

Only the current release line is supported. `package.json` carries the
running version (0.16.0); older checkouts get fixes only by
moving to a current release. There is no backport promise.

## Claims, checked

- "Binds 127.0.0.1 only" — `src/config.ts` `BIND_HOST`, `src/server.ts`
  `Bun.serve`. No other listener exists in this repo, except the
  operator-configured managed Nomad server (`sortie nomad start`) and the
  opt-in Paseo loopback forwards, both loopback-only and documented in
  `docs/THREAT_MODEL.md` §8.
- "Rejects other Host and Origin headers" — `Host` on every route
  including `/login` and `/metrics` (host/origin compares fold case, so
  `LOCALHOST:<port>` resolves to the loopback authority while a trailing
  dot or any non-loopback host still refuses, `hostAllowed`/`originAllowed`
  in `src/server.ts`); `Origin` required where a request acts
  (non-GET/HEAD `/api`, all `/ws`) and refused where present anywhere else
  (a cross-site fetch stamp, `Sec-Fetch-Site: cross-site`/`same-site` compared
  per comma-separated element, trimmed and case-insensitively
  (`crossSiteFetch` — `Cross-Site`/`SAME-SITE` and a duplicated
  `same-site, cross-site` pair refuse like the lone spellings), is refused
  likewise), so a read
  foreign page initiated cannot fan out SSH or be read back. A
  non-browser client sending neither passes a read.
  See the threat model, T1 and boundary 1.
- "Token changes each start" — 32 random bytes per process start,
  compared in constant time (hashed both sides, so length does not
  short-circuit), set as `HttpOnly; SameSite=Strict; Max-Age=604800` and
  refused server-side a week after start (`SESSION_MAX_MS`), judged on the
  server's own clock from its birth stamp, never from a cookie attribute.
  Refused sign-ins are
  throttled (10 per 60 s sliding window, claimed before the body is read) and
  the OTLP ingest bearer likewise (10 failures per 60 s, `OTLP_MAX_FAILURES`/
  `OTLP_WINDOW_MS`, same bare 401), and both are
  logged with rid and reason only (`login refused` reason `throttled` /
  `malformed body` / `bad token` / `query token` / `expired session`, never the presented value; a
  success logs `login accepted`). The printed link
  carries it in the URL fragment (`/login#<token>`), which is never sent
  to the server; a query `?t=` token is refused (401) even when correct,
  and only the fragment `POST /login` exchange sets the cookie
  (`src/server.ts`).
- "Documents, API JSON, and assets carry CSP/security headers" —
  `securityHeaders(port)` in `src/server.ts` (`default-src 'none'`,
  `script-src 'self'`, `img-src 'self' blob: data:`, loopback-only `connect-src`:
  `ws://127.0.0.1:<port>`/`ws://localhost:<port>` at this server's
  bound port only (7777 by default), never a wildcard or another port, `nosniff`, `DENY`,
  `no-referrer`, `Cross-Origin-Opener-Policy: same-origin`, denying
  `Permissions-Policy` (including `clipboard-read`/`clipboard-write`/`fullscreen`/`screen-wake-lock`; the `/` page alone may use `fullscreen` and `clipboard-read`, for its desktop tab) on documents/API/assets (unknown endpoints and 503s included), and on
  the `POST /login` reply and its errors. The bare `GET /login` page alone carries a
  relaxed CSP (`loginHeaders(port)`,
  `script-src 'unsafe-inline'`, `img-src data:`) for its inline fragment script and tab icon; it still
  forbids framing and defaults to `'none'`. `/metrics` and `/healthz` carry `nosniff`
  + `DENY` + `referrer-policy` + denying `Permissions-Policy` only (no CSP,
  no COOP). No HSTS: loopback HTTP. See
  the threat model, T12.
- "Requests are logged" — one structured JSON stderr line per `/api/*`,
  `/metrics` and `/healthz` request (`src/log.ts`) logging route/status/duration under
  `x-request-id`, plus startup, sortie-launch and SSH/telemetry/desktop
  failure lines (including failed Nomad actions, `artifact probe failed`,
  live-socket `terminal pipe read failed`, compression-fallback lines (`brotli compression failed`/`asset compression failed`/`response compression failed`, falling back to identity -- these and the desktop-stall delivery lines run on the server's real clock, not the injected wall clock, `src/assets.ts`, `src/desktopws.ts`), the history-open `history database adopted` line and profile preservation-copy fsync refusals (stamped from the server's injected wall clock like the other failure lines, `src/history.ts`, `src/profiles.ts`); work with no request
  context — collector/terminal/desktop stream callbacks, provisioning retries,
  process escapes — likewise counts its `sortie` calls and unhandled escapes on
  the serving registry and lands in the `/api/logs` ring through a process
  default bound at server start and cleared on stop, rid-less
  (`bindProcessContext`/`clearProcessContext`, `src/requestctx.ts`,
  `src/server.ts`, `src/log-search.ts`; an explicit request store still
  suppresses it, so `/api/logs` never self-matches, and a `ts: null` line is
  kept whole), a `stopAll` throw on SIGTERM/SIGINT logs `shutdown cleanup failed` and exits 1 instead of a swallowed clean exit 0, and every teardown step still runs after a predecessor throws -- each failure logs `shutdown cleanup step failed` (`0ec5383`, `src/server.ts` `main`); refusal lines for
  fall-through/asset/WebSocket/login/`/metrics`/`/healthz` denials and the
  OTLP route's bad-Host/bad-origin/bad-bearer refusals (`request denied`,
  reasons `bad host`/`bad origin`/`bad OTLP bearer`, beside the tracked
  access line), and the
  malformed-request-target 421 `new URL` rejects (`request denied`
  `route=other`, method only, never the raw target — and the reply now
  also counts under `other` on `/metrics` with its `x-request-id`, so a
  malformed-target burst is visible, `src/server.ts` `d688b2f`)); WebSocket opens
  and the *intent* of acting routes are not logged. No actor identity exists and no shipped rotation: the shared
  token makes actions unattributable. No rate limiting on authenticated
  actions and no per-user authorisation: one token authorises everything
  (exceptions: sign-in itself — refused `POST /login` attempts are
  throttled to 10 per 60 s window, claimed before the body is read so
  concurrent guesses cannot slip past, `LOGIN_MAX_FAILURES`/
  `LOGIN_WINDOW_MS` in `src/server.ts` — and the OTLP ingest bearer likewise
  (10 bad-bearer failures per 60 s sliding window, `OTLP_MAX_FAILURES`/
  `OTLP_WINDOW_MS`, claimed before the compare, success clears; while
  throttled even the right bearer gets the same 401 as a bad one, and a
  local process can spend the window to pause ingest for up to a minute —
  availability only, never a bypass) — and the optional operator-set
  launch budgets, which when configured cap saved local sessions
  (`SORTIE_MANAGER_MAX_MACHINES`) and workload TTL
  (`SORTIE_MANAGER_MAX_TTL_SECONDS`) but not cumulative spend, see
  `docs/THREAT_MODEL.md` §8). Named gaps in
  `docs/THREAT_MODEL.md` (T11, T4), not features.
- "A `sortie schema` a launch can never submit is refused before it is
  offered" — `parseSchema`/`enumOf` (`src/sortie.ts`) refuse a blank
  `version` and a profile/backend enum holding a whitespace-only,
  space-padded, invisible-carrying, past-4096-grapheme, non-string, or
  NFC-colliding member (the launchability rule of `text()` in
  `src/launch.ts`, incl. `hasInvisible` in root `invisible.ts`): such a
  member would launch as a silently defaulted blank (`--backend= `), a
  distinct padded identity beside its trimmed twin, or an option that
  always answers 400. See threat-model T3/§5.
- "Remote output renders as text, not HTML" — sampled/probe text renders
  via `textContent`; the only `insertAdjacentHTML` calls insert fixed
  bundled markup constants with no remote interpolation
  (`web/artifacts.ts`, `web/resources.ts`, `web/provisioning.ts`,
  `web/nomad.ts`, `web/paseo.ts`, `web/operations.ts`, `web/presets.ts`).
  Terminal bytes to xterm and desktop pixels to RFB remain the deliberate
  exceptions (threat-model T3).
- "Remote output is bounded before it reaches the page" — request bodies are
  capped at the Bun serve layer (`maxRequestBodySize: MAX_BODY_BYTES`,
  512 KiB, `src/server.ts` `Bun.serve`) before any handler runs, so a route
  that never reads its body or a fall-through 404 cannot buffer up to Bun's
  128 MiB default (the query-carried `/ws/launch` spec refuses past the
  same cap before parse, 413 `launch spec too large`, `src/server.ts`); probe output is
  capped per spawn (8 MiB kept, `src/server.ts`; 16 MiB for `sortieJSON`,
  `src/sortie.ts`), telemetry unframed tails at 2 MiB
  (`src/collector.ts`) and stderr tails at 2,048 characters, cut from at
  most 18,433 held (`src/spawn.ts`); the desktop pipe pauses on socket
  backpressure and a reader that never drains is torn down after 30 s
  (`wsDesktopSend`/`DESKTOP_STALL_MS` in `src/desktopws.ts`); a backpressured
  terminal send arms the same 30 s bound (`termStall`/`TERM_STALL_MS`
  in `src/desktopws.ts`, cleared on drain/close/exit/stop) so a non-draining
  reader cannot pin its stream slot for the socket's life, and every collector
  `awk` leg redirects `</dev/null` (`collectorScript`, `src/stats.ts`) so an
  empty operand set reaches EOF instead of reading the held-open ssh stdin
  (blocking the detailed loop or eating watch-mode `next` lines), and a stats
  subscriber whose send fails is dropped and closed so it cannot pin its
  collector (`src/collector.ts` `send`); artifact downloads name the saved file (`Content-Disposition: attachment; filename="<basename>"; filename*=UTF-8''<percent-encoded basename>`, quotes/CR/LF/backslash/control/non-ASCII stripped from the ASCII fallback, `src/server.ts`); telemetry parser rejects negative
  readings per field (uptime/load/OOM, CPU fields, `ctxt`, counts,
  net/disk/filesystem counters, TCP retransmits), torn netdev lines, torn
  pid rows (a process-walk line cut mid-fields is dropped, never shown with
  its own numbers as its `comm`) and pids outside 2..`PID_MAX` (4194304,
  `src/pid.ts`, the kill endpoint's shared bound), normalizes remote epoch readings by unit window (journal `now` in s/ms/µs/ns and fleet-page stamps in s/µs, windows ending at 2100, nanoseconds past the safe-integer guard dropped, and the ambiguous fleet-page window — seconds past 2100 vs milliseconds before 2001-09-09, `TS_MS_MIN` — dropped instead of rendering as a 1970 instant, so a `%s%6N` remote cannot age every stamp out or pin it fresh, `src/gauntlet.ts` `epochSeconds`, `src/metrics.ts` `promTs`), and psi `avg10` over 100, negative, or not a whole strict decimal (`1e308`, `0x32`, `50abc` — captured whole and held to the `numField` rule, so a partial prefix cannot fabricate a stall share, `src/stats.ts` `psiAvg10`) as missing, and counters that
  overflow on sum or scaling and over-range meminfo/TCP counts likewise read
  as missing with percentages saturating (`src/stats.ts`; the browser
  `/ws/stats` consumer `sampleMachine` likewise requires both VRAM
  operands finite, so an infinite total reads missing, never a false
  0% VRAM, `web/resources.ts`;
  meminfo, sockstat and `pageKiB` readings are digit-only by regex, so a
  negative spelling reads as missing there too; a mid-line `@@end` is data,
  not framing, `src/frames.ts` `splitFrames`; the `pids` walk still
  parses negative ticks/RSS via `numField`, but `busiest` now skips a
  row whose tick reading on either side is non-finite, negative, or
  fractional (the row keeps its kill identity for a later well-formed
  pair), and negative RSS clamps downstream — display integrity only,
  threat-model T3 residual; a row whose `started` is not a non-negative safe integer is
  dropped, fractional/negative counts, negative `df` sizes and used-past-size
  rows (skipped whole) and torn `top` rows read as missing or are dropped, and per-process CPU is capped at 100% per reported core
  (`src/stats.ts`)), and
  per-call text/log work stops at its cap instead of scaling with input
  size (capped UTF-8 walks in `src/text.ts`, log-search folds at append
  on null-prototype rows in `src/log-search.ts`, so a `__proto__` log
  field is stored as data; the same null-prototype rule covers the OTLP
  summary keyed by remote agent id (`src/agent-telemetry.ts`) and the
  child-env record keyed by env name (`src/childenv.ts`), so a
  `__proto__` id or env name is data, not a prototype to mutate), and credential flag values plus nameless bare prefixes
  (`ghp_`/`sk-`/`AKIA`-shaped tokens, `SECRET_BARE` in `src/redact.ts`;
  quoted values, URL passwords and `curl -u` passwords included) are
  redacted from displayed probe/component lines, probe/component/journal/scrape/
  kill error tails, the `sortieJSON` error envelope (`fromSortie`), every
  400 `bad()` refusal (`redact(message)` — `LaunchError`/`ProfileError`/
  launch-budget messages, so a caller-supplied path or value naming a
  credential-shaped substring cannot ride a refusal verbatim),
  structured log string fields and error messages (no `stack` field is
  logged or served), fleet
  metrics label values (credential-named labels such as a `token` value
  are replaced whole by `[redacted]`, `isCredentialLabel`/`escapeOwnLabel`
  in `src/metrics.ts`) and HELP text, doctor reports, launch-copy
  results and `fromSortie` success payloads (`src/redact.ts` `redact`/
  `redactDeep`, applied in `src/server.ts`, `src/copies.ts`,
  `src/sortie.ts`, `src/log.ts`, `src/metrics.ts`). Spawn-error tails to the page are bare (`cannot run sortie`, no configured path, no exception detail) on every spawn path (`sortieJSON`, `POST /api/launch`, terminal/launch sockets, `sshProbe` probe/gauntlet tails); the log keeps path and detail auth-free via `errFields`. Spawned children never inherit `SORTIE_MANAGER_*`:
  non-terminal spawns pass `childEnv` and terminals `sessionEnv` (folded
  spellings included, `src/childenv.ts`), so the OTLP ingest bearer cannot
  reach a `sortie` shim or a remote `/proc/<pid>/environ`.
  Not redacted: terminal output
  including git `show` — the deliberate exception (T9). Redaction is
  shape-based, never a guarantee against an unlisted spelling.
- "No manager credential reaches a child env" — every non-terminal spawn
  (`sortieJSON`, `sshProbe`, collector, Paseo forwards, desktop) passes
  `childEnv` and terminals pass `sessionEnv` (`src/childenv.ts`): both strip
  every folded `SORTIE_MANAGER_*` spelling (case variant, Turkish İ,
  padded name, and — via `foldedManagerKey` — separator variant
  `SORTIE__MANAGER_PORT`/`SORTIE-MANAGER-PORT`/`SORTIE.MANAGER.PORT`);
  terminals additionally pin `TERM`.
  The OTLP ingest bearer therefore never reaches a `sortie`/`ssh` child
  from the parent env, and the per-start session token is never stamped
  into any child env (the parent-env strip memoizes by env-object
  reference, busted on a key-count change — a value mutated in place on
  a memoized env would ride stale until a key is added or removed, so
  no caller mutates one, `childEnvMemo` in `src/childenv.ts`). The folded `scrubOtlpEnv` process-env scrub in
  `startServer`/`main` (`src/childenv.ts`, `src/server.ts`) is defence in
  depth only, never the mechanism. A var
  set after a spawn starts is not retroactively stripped from that live
  child. See the threat model, §2 secrets flow.
- "History snapshots are restore-proven offline" --
  `bun src/server.ts --verify-history </abs/path>` opens a snapshot
  read-only and proves the committed store restores (the private-file
  gate, `quick_check`, `foreign_key_check` and the schema pin,
  `verifyHistoryFile` in `src/history.ts`) before it is relied on after a
  disaster -- exit 1 on any failure, 2 on a missing or relative path; it
  reads no configuration and never serves (`src/cli.ts` `parseCliArgs`, `src/server.ts` `main`).
