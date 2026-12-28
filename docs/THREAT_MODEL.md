# Threat model: sortie-manager

Single-operator local web UI binding `127.0.0.1`. The session token grants shell access on every fleet machine, billed machine launches, and profile script edits—so the token must stay in the operator's browser, and all remote machine output is untrusted.

Checked against the code at release 0.25.0. Every control cites its implementing file for re-verification. Any route or control change must update this file in the same change. No owner or review cadence is set in this repository—assign both before relying on this model. [SECURITY.md](../SECURITY.md) is the external summary and claims nothing beyond this file.

| Section | Covers |
|---|---|
| [1](#1-threats-by-risk) | Threat register, risk levels, current state |
| [2](#2-what-is-protected) | Protected assets |
| [3](#3-entry-points) | Routes, CLI commands, files, external inputs |
| [4](#4-trust-boundaries) | Per-boundary threats, controls, tests, open risks |
| [5](#5-controls-shared-by-the-boundaries) | Limits, redaction, idempotency, logs/metrics, secrets |
| [6](#6-optional-parts) | Nomad, Paseo, artifacts, history, traces, budgets, queue |
| [7](#7-what-a-hostile-token-holder-can-do) | Impact of token compromise |
| [8](#8-open-risks) | Accepted/unmitigated risks |
| [9](#9-defects-that-came-back) | Recurring defect checklist |

## 1. Threats by risk

IDs are stable (referenced by changelog, provenance, and tests).

| # | Threat | Risk | State | Section |
|---|---|---|---|---|
| T1 | Session token theft or same-user process impersonation | High | Reduced vs other users/web origins; open vs same-user processes | [4.1](#41-browser-and-server) |
| T2 | Single token grants full control (launch, kill, release, prune, update, profile edit) | High | Accepted (single operator) | [4.1](#41-browser-and-server) |
| T3 | Hostile/malformed machine output parsed by server or displayed in UI | High | Reduced | [4.3](#43-server-and-machines) |
| T4 | Unlimited rate/spend on signed-in actions | High | Open (partially bounded if [launch budgets](#66-launch-budgets) set) | [7](#7-what-a-hostile-token-holder-can-do) |
| T4b | Duplicate request launches extra billed machine or repeats action | Medium | Reduced | [5.3](#53-repeated-requests) |
| T5 | Unbounded queues, streams, or buffers exhaust server | Medium | Reduced by fixed limits | [5.1](#51-limits) |
| T6 | Unauthenticated `/metrics` leaks fleet data or starts SSH | Medium | Closed (serves process self-metrics only) | [4.1](#41-browser-and-server) |
| T7 | Spliced value becomes shell injection in remote script | Medium | Closed (only pre-validated values spliced) | [4.3](#43-server-and-machines) |
| T8 | Desktop preview injects input into remote machine | Medium | Closed server-side | [4.4](#44-services-on-the-machines-own-loopback) |
| T9 | Credentials in remote output leak to UI or logs | Medium | Reduced (pattern-based redaction) | [5.2](#52-redaction) |
| T10 | Profile scripts hold secrets/code exposed to UI | Medium | Reduced | [4.2](#42-server-and-the-local-sortie) |
| T11 | No actor attribution or action-intent audit | Low | Open (single shared token) | [5.4](#54-logs-and-metrics) |
| T12 | No HSTS | Low | Accepted (loopback HTTP) | [4.1](#41-browser-and-server) |

The session token is the single point of failure (T2, T4, T10 depend on it).

## 2. What is protected

- **Fleet shells:** Token holder executes commands as the remote user across all machines.
- **Machine contents:** Pulled work, diffs, `run.log`, process lists, desktop screens, and sent clipboard (`src/probes.ts`, `src/desktop.ts`, `web/desktop.ts`).
- **Billing & lifecycle:** Launches bill cloud accounts; release/prune destroy machines and deploy keys.
- **Operator checkout & scripts:** Launches upload chosen directory and profile script (`src/launch.ts`, `src/profiles.ts`).
- **Metric history** (opt-in): Samples, command names, alerts; no args or env (`src/history.ts`).
- **Fleet metadata:** Session IDs, repos, hosts, token counts.
- **Availability:** UI, streams, and probes.

## 3. Entry points

Binds `127.0.0.1:<port>` (default 7777; `BIND_HOST` in `src/config.ts`, `Bun.serve` in `src/server.ts`). Optional extra loopback listeners: managed [Nomad](#61-nomad) and [Paseo](#62-paseo) forwards.

### Routes

"Cookie" = session cookie + allowed `Host` (and no foreign `Origin` / cross-site `Sec-Fetch-Site`). "Write" also requires matching `Origin` ([4.1](#41-browser-and-server)).

| Route | Auth | Behavior |
|---|---|---|
| `GET`, `HEAD` `/`, `/chunk-*`, `/fonts/*`, `/xterm.css` | Cookie | App assets; refused `/` gets prose 401/403 (`refusedVisit`) |
| `GET`, `HEAD` `/flight`, `/flight/*` | Cookie | Experimental egui/WASM cockpit allowlist (`flight/dist/`); document CSP adds `'wasm-unsafe-eval'` and `style-src-attr 'unsafe-inline'` only on `/flight` and `/flight/` (refused document visits get `refusedVisit`) |
| `GET`, `HEAD` `/novnc/*` | Cookie | Pinned noVNC modules matching `NOVNC_MODULE` allowlist (`src/desktop.ts`) |
| `GET /login` | Host | Sign-in page (`src/loginpage.ts`); `?t=` returns 401 |
| `POST /login` | Host, Origin | Validates token, sets session cookie |
| `GET`, `HEAD /healthz` | Host | Returns `ok`, starts nothing |
| `GET /metrics` | Host | Self-metrics; adds fleet metrics with valid cookie and no foreign `Origin`/cross-site stamp |
| `POST /api/otlp/v1/traces` | Host, bearer | Counts trace spans ([6.5](#65-agent-traces)); 404 when bearer unset |
| `GET /api/meta` | Cookie | Schema, manager version, interval, launch limits, Nomad job IDs, history flag (no local paths) |
| `GET /api/sessions`, `/api/sessions/:id` | Cookie | `sortie ls` (strips `deploy_key`, keeps corrupt-record warnings) or `sortie status` |
| `GET /api/sessions/:id/probe` | Cookie | Profile probe on machine (`src/probes.ts`) |
| `GET /api/sessions/:id/timeline` | Cookie | `sortie history`, newest 100 events (`src/timeline.ts`) |
| `GET /api/sessions/:id/artifacts` | Cookie | List/preview/download artifacts ([6.3](#63-session-files)) |
| `GET /api/sessions/:id/usage` | Cookie | `sortie usage -- <id>` |
| `GET /api/gauntlet` | Cookie | Review stats (<=512 sessions), 36×10-min token-rate trend (`number \| null`), trace counts |
| `GET /api/history` | Cookie | Stored metrics/alerts (when history enabled) |
| `GET /api/logs` | Cookie | Searches last 1,024 log lines |
| `GET /api/doctor` | Cookie | `sortie doctor` for validated backend, profile, host, provider, dir, optional `--all` |
| `GET /api/recover` | Cookie | `sortie recover --scan` for untracked Grok agents |
| `GET /api/profiles` | Cookie | Built-in names and all custom scripts in full |
| `GET /api/provisioning` | Cookie | Launch queue (checkout basename only, never full path); polled every 5 s while pending |
| `GET /api/nomad` | Cookie | Catalog job status or task log |
| `GET /api/sessions/:id/paseo` | Cookie | Paseo daemon version, agent counts, forward status |
| `POST /api/perf` | Write | Numeric page timings logged at `debug` (not stored/returned) |
| `POST /api/sessions/:id/pull` | Write | `sortie pull` (<=20 min) |
| `POST /api/sessions/:id/pause` | Write | `sortie pause` (ends active Grok turn, marks no-hold) |
| `POST /api/sessions/:id/resume` | Write | `sortie resume` (cloud session) |
| `POST /api/sessions/:id/recover` | Write | `sortie recover -- <id>` |
| `POST /api/sessions/:id/rename` | Write | `sortie rename <id> <name>` (validated name) |
| `POST /api/sessions/:id/release` | Write | `sortie rm` (`--force` only when `force: true`) |
| `POST /api/sessions/:id/components` | Write | Check/update gauntlet and microagent on machine |
| `POST /api/sessions/:id/kill` | Write | `kill` one remote process |
| `POST /api/prune` | Write | `sortie prune` (missing removed list treated as error) |
| `POST /api/launch`, `/api/provisioning` | Write | Queues 1–20 machines (`/api/launch` awaits completion) |
| `DELETE /api/provisioning/:id` | Write | Cancels waiting copies |
| `PUT`, `DELETE /api/profiles/:name` | Write | Saves script or moves to `.trash/` |
| `POST /api/nomad` | Write | `run` or `stop` for a catalog job |
| `POST`, `DELETE /api/sessions/:id/paseo` | Write | Starts or stops loopback Paseo forward |
| `/ws/stats` | Write | Shared machine telemetry stream |
| `/ws/term` | Write | Terminal (`attach`, `logs`, `shell`, `session-shell`, `components`, `dmesg`, `show`) |
| `/ws/launch` | Write | Interactive launch terminal (`started` frame signals `sortie` spawned; form stays open until then) |
| `/ws/desktop` | Write | VNC stream (`viewOnly=1` for previews) |
| Unmatched routes | Cookie/Write | 404 after `denied()` |

Post-auth refused terminal upgrades open briefly to transmit the redacted reason and close with 1008 without spawning (`refuseTerm`), because browsers hide HTTP upgrade error bodies.

### Non-listening commands

- `bun src/server.ts --backup-history <dest>`: writes verified history snapshot.
- `bun src/server.ts --verify-history <source>`: read-only restore verification (reads no config).
- `--help`, `--version`: exit before reading config; unknown/empty flags exit 2 (`src/cli.ts`, `src/argv.ts`).
- `make sbom`, `make demo`, `make test-browser`: dev tools (`scripts/demo-sortie`, `tests/fixtures/fake-sortie` start no machines).

### Files

| File | Contents | Rule |
|---|---|---|
| Profiles dir (`SORTIE_MANAGER_PROFILES_DIR`) | Scripts + `.trash/` | Group/other permissions abort startup |
| Metric history (`SORTIE_MANAGER_HISTORY`), opt-in | SQLite DB | [6.4](#64-metric-history) |
| Nomad catalog (`SORTIE_MANAGER_NOMAD`), opt-in | Jobs, optional token | [6.1](#61-nomad) |
| Browser `localStorage` | Presets, preset trash, launch draft, UI state, seen queue failures | Treated as untrusted; unreadable presets never overwritten (`web/launch-presets.ts`) |

No server-side session store: token and start timestamp live in memory only.

### Other inputs

`SORTIE_MANAGER_*` env vars, `XDG_CONFIG_HOME`/`HOME` (for default profiles dir), cwd `.env` files loaded by Bun (real env wins), local paths in launch/doctor (`dir`, `envFile`, `profileFile`), `sortie schema`, and all remote machine output.

## 4. Trust boundaries

### 4.1 Browser and server

Loopback HTTP/WS (no TLS); OS user isolation separates local programs.

**Threats:** Cross-site requests/reads, DNS rebinding, token theft/guessing/fixation (T1), unauthenticated fleet reads on `/metrics` (T6), clickjacking/MIME sniffing.

**Controls** (`src/server.ts` unless noted):

| Control | Mechanism |
|---|---|
| Loopback only | Constant `BIND_HOST` (`src/config.ts`) |
| `Host` allowlist | Every route: `127.0.0.1:<port>`, `localhost:<port>`, `[::1]:<port>` (+ bare hosts on port 80; `loopbackHosts`). Case-insensitive, trailing dot rejected → 421 |
| `Origin` allowlist | Required on writes/WS; optional on reads, foreign rejected → 403 |
| Cross-site stamp | `Sec-Fetch-Site` containing `cross-site` or `same-site` in any comma-separated item (any case) → 403 (`crossSiteFetch`) |
| Check order | `denied(req, acts)`: Host → Origin → stamp → cookie (401); unmatched paths run `denied()` before 404 |
| Malformed URL | 421, logs method only, increments `/metrics` |
| Token | 32 random bytes per start (`TOKEN_BYTES`), SHA-256 `timingSafeEqual` |
| Cookie | `sortie_manager_<port>` (`HttpOnly; SameSite=Strict; Max-Age=604800; Path=/`; bare `sortie_manager` also accepted; no `Secure` for loopback HTTP). Last matching cookie wins (`cookieOf`, `src/httpbody.ts`) |
| Session expiry | 7 days (`SESSION_MAX_MS`) via sleep-inclusive `bootClock` (`src/clock.ts`); expired valid token returns 401 until restart |
| Sign-in link | Printed once to stdout (never stderr/logs); fragment `/login#<token>` stripped and POSTed by page; query tokens refused even if valid |
| Throttling | 10 failures / 60 s (`LOGIN_MAX_FAILURES`, `LOGIN_WINDOW_MS`) → all attempts return 401 (including valid token); counted before body read to block races; success resets |
| Path segments | Session/profile segments decoded once before validation; route verbs not decoded |

Refused logins log `login refused` with `rid` and reason (`throttled`, `malformed body`, `bad token`, `query token`, `expired session`), never the value; counted in `sortie_manager_logins_total`.

**Response headers:** `securityHeaders(port)` on pages, assets, API, errors, `POST /login`:
- CSP: `default-src 'none'`; self-only script/style/font; images `+ blob: data:`; workers `+ blob:`; `connect-src` self + bound `ws://127.0.0.1:<port>` & `ws://localhost:<port>`; no frames/objects/base; self-only `form-action` (`/flight` and `/flight/` documents override via `flightCspFor`, adding `'wasm-unsafe-eval'` and `style-src-attr 'unsafe-inline'`).
- `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, `Cross-Origin-Opener-Policy: same-origin`.
- `Permissions-Policy` denies camera, mic, geolocation, payment, USB, serial, sensors, clipboard, fullscreen, wake-lock (`/` allows `fullscreen` and `clipboard-read` for desktop tab).

`GET /login` and refused `/`, `/flight`, `/flight/` use `loginHeaders(port)` (`'unsafe-inline'` script/style, `data:` images, self connect, no framing); both are static constants with zero request interpolation (`src/loginpage.ts`). `/metrics` and `/healthz` carry `nosniff`, `DENY`, `no-referrer`, and denying `Permissions-Policy` (no CSP).

`/api/*` responses use `no-store`, except polled reads (`private, no-cache` + ETag).

**Page:** Remote text uses `textContent`. HTML insertion (`mountDialog` in `web/dialog.ts`, `web/operations.ts`, `web/paseo.ts`, `setupLaunchBudget` in `web/presets.ts`) uses bundled markup only. Terminals pass to xterm, desktops to noVNC. Terminal links open only `http`/`https` in a new tab with `noopener` (`openTerminalLink`, `web/term.ts`). Stored presets are re-validated on every read (`parsePresets`, `web/presets.ts`). The command palette (`web/palette.ts`) adds no route and calls no API: it presses the page's own controls, so confirmations, idempotency keys and refusals apply unchanged; remote names enter it as text only.

**Tests:** `tests/server.test.ts`, `tests/server-clock.test.ts`, `tests/fuzz-http-boundary.test.ts`, `tests/log.test.ts`, `tests/term.test.ts`, `tests/presets.test.ts`, `tests/palette.test.ts`, `tests/web-dialogs.test.ts`.

**Open risks:** Same-user processes can forge headers/steal token; another local web server on a different port receives the cookie (cannot act due to Origin/stamp, but sees cookie value); any local process can trigger 60 s login/OTLP lockout (no access gained); any local process can read self `/metrics` with valid Host; token rotation requires restart.

### 4.2 Server and local `sortie`

Server spawns `sortie`, which holds cloud/SSH credentials.

**Threats:** Argument injection, untrusted binary path, server secret leakage to child env, profile script loss/tampering/exposure (T10).

**Controls:**

| Control | Mechanism | Where |
|---|---|---|
| Server-built argv | Browser sends spec/kind only; no shell | `launchArgv` (`src/launch.ts`), `termArgv` (`src/termargv.ts`) |
| Launch validation | Type/length/char checks, schema enum membership, existing absolute paths, strict booleans | `src/launch.ts` |
| Schema-gated flags | `name`, `labels`, `rendezvous`, `holdMode` (`--no-hold`/`--hold`), TTL accepted only if in `sortie schema` | `parseSchema` (`src/sortie.ts`) |
| Session IDs | Must match `SESSION_ID`. `status`, `history`, `pull`, `rm`, `usage`, `recover` pass after `--`; `ssh`, `port`, `attach`, `logs`, `pause`, `resume`, `rename` (with validated non-`bc-` `SESSION_NAME`) take ID directly so `SESSION_ID` check in route/`termArgv`/`Collector`/`PaseoTunnels` is the sole guard | `src/session.ts`, `src/launch.ts` |
| Doctor | `host` (`validateHost`) only for `ssh`; `provider` (`PROVIDER_NAME`) only for `provider`; existing `dir`; `all` only if schema lists `doctor --all` | `src/server.ts`, `src/launch.ts` |
| Schema sanity | Blank version or unlaunchable profile/backend (blank, padded, invisible chars, too long, duplicate) aborts startup | `enumOf` (`src/sortie.ts`) |
| Config strictness | Unknown/misspelled `SORTIE_MANAGER_*`, relative paths, invisible chars abort startup | `src/config.ts` |
| `sortie` binary | `PATH` name or absolute path only (no flags/command lines) | `src/config.ts` |
| Child env | Strips all `SORTIE_MANAGER_*` spellings ([5.5](#55-secrets)) | `src/childenv.ts` |
| Process groups | Own group + time/output caps ([5.1](#51-limits)) | `src/spawn.ts` |
| Shutdown | SIGINT/SIGTERM/SIGHUP (ignored under `nohup`) runs all cleanup steps ignoring re-signals; failure logs `shutdown cleanup failed` and exits 1 | `stopAll`, `main` (`src/server.ts`) |

**Profile scripts (`src/profiles.ts`):**
- Profiles dir must have no group/other bits (`ensureUsableDir`, `src/config.ts`).
- Scripts require `#!`, <=256 KiB, no NUL; names 1–40 lowercase `[a-z0-9-]`, no Windows reserved names; written `0700`, fsynced, atomic rename.
- Overwrites/deletes copy prior script to `.trash/` first (retains newest 32 per name); trash failure aborts save/delete.
- Symlinked scripts preserve the symlink (target updated with mode `0700`).
- `GET /api/profiles` serves scripts in full; token holder sees any secrets inside. Launch form warns against secrets in provider-visible instructions.

**Tests:** `tests/launch.test.ts`, `tests/fuzz-launch.test.ts`, `tests/termargv.test.ts`, `tests/schema-sortie.test.ts`, `tests/config.test.ts`, `tests/fuzz-config.test.ts`, `tests/childenv.test.ts`, `tests/profiles.test.ts`, `tests/fuzz-profiles.test.ts`, `tests/spawn.test.ts`.

**Open risks:** Control over env/`PATH`/`.env` controls executed binary; profile scripts run with full remote machine privileges; off-host backup is operator's responsibility ([recovery](recovery.md)).

### 4.3 Server and machines

Every machine read runs `sortie ssh <id> -- <script>` with server-authored POSIX `sh` scripts. Remote output is untrusted.

**Threats:** Shell injection (T7), hostile/malformed/unbounded output breaking parsers/UI/metrics (T3), credential leakage (T9), hung machines (T5).

**Only spliced values** (everything else is constant, separate argv, or stdin):

| Value | Validation | Where |
|---|---|---|
| Session ID | `SESSION_ID` (digits + one hyphen) | `src/session.ts`, `requireSessionId` per builder |
| Kill `pid` & `started` | Integers; `pid` in `2..4194304` (`PID_MAX`). With `started`, script verifies `/proc/<pid>/stat` start time before killing (prevents PID reuse race) | `src/server.ts`, `src/pid.ts` |
| `show` commit | `COMMIT_ID` (7–40 hex digits) | `src/termargv.ts` |
| Sampling interval | Safe integer >= 1 s | `collectorScript` (`src/stats.ts`) |
| `tailscaled` socket | Machine-reported; plain-char absolute path or omitted, always quoted | `TAILSCALE_STATUS` (`src/probes.ts`) |
| VNC port | Machine-reported; validated numeric in-script | `DESKTOP_SCRIPT` (`src/desktop.ts`) |

A sibling `tailscale` binary runs only if owned by the probe user or root. Scripts are POSIX `sh`, verify tools, and pin `LC_ALL=C` for text matching (BusyBox/musl safe).

**Parser defenses:**

| Input | Rule | Where |
|---|---|---|
| Framing | Sections close only on lines starting with `@@end` | `src/frames.ts` |
| Telemetry | Plain decimals only; negative/torn/overflow/impossible → `null` (never 0). Percentages <=100; per-process CPU <=100%×cores | `src/stats.ts`, `pct.ts` |
| Processes | Truncated rows, out-of-range PIDs (`2..PID_MAX`), or non-integer start times dropped | `src/stats.ts` |
| Disks | `df` requires valid data row; impossible rows dropped | `src/stats.ts` |
| Probes | Remote lines truncated (200 chars; 300 for Blender) | `src/probes.ts` |
| Gauntlet journal | <=5,000 events; agent names <=128 chars; >32 agents fold into `other` | `src/gauntlet.ts` |
| Machine Prometheus | <=2 MiB (oversize fails, never truncated); `wget` fallback cleans temp file on exit; invalid samples dropped; server labels override (machine labels become `exported_…`); `sortie_manager_*` dropped; timestamps normalized to ms, negative/ambiguous/>2100 stripped | `src/metrics.ts` |
| Shared hosts | Journals, metrics ports, and processes from other sessions/users excluded | `otherSessionsRun` (`src/gauntlet.ts`), `scrapeScript` (`src/metrics.ts`), `notOtherSessions` (`src/probes.ts`) |
| Text | Lone surrogates → U+FFFD; controls stripped in history/Nomad/previews; Unicode-normalized comparisons | `src/text.ts`, `invisible.ts` |
| Untrusted keys | Null-prototype maps prevent `__proto__` pollution | `src/gauntlet.ts`, `src/log-search.ts`, `src/agent-telemetry.ts` |
| `sortie` JSON | Max depth 1,000 (`MAX_JSON_DEPTH`), else protocol error | `src/sortie.ts` |
| UI readings | Rendered only when finite | `web/resources.ts`, `web/telemetry.ts`, `web/mean.ts`, `web/bytes.ts` |

Failed probes are never cached; one dead machine cannot poison fleet results (`ttlCached`, `src/server.ts`). Missing telemetry stays `null` / `n/a`.

**Tests:** `tests/fuzz-shell-splice.test.ts`, `tests/probes.test.ts`, `tests/stats.test.ts`, `tests/gauntlet.test.ts`, `tests/metrics.test.ts`, `tests/frames.test.ts`, `tests/fuzz-remote-parsers.test.ts`, `tests/fuzz-remote-json.test.ts`, `tests/server-cache.test.ts`.

**Open risks:** Machines can fabricate plausible values; terminals and desktops display raw machine output.

### 4.4 Services on the machine's own loopback

Remote scripts query loopback services assuming expected port ownership: gauntlet metrics (port from `~/.sortie/<id>/env` or 9464), Nomad client (4646), kubelet health (10248), VNC. Outputs pass normal parser checks.

- **Nomad:** TLS workers use remote client key/token locally without returning either (`nomadFetch`, `src/probes.ts`).
- **Gauntlet metrics:** Extracts only port number from env file; no env values returned.
- **VNC:** Uses `-rfbport`, else lowest listener in 5900–5999 on `127.0.0.1`, `[::1]`, `::ffff:127.0.0.1`, or wildcard, else 5901. Expects passwordless VNC (SSH protects it); closes with error if password requested.

**View-only previews (T8):** `viewOnly=1` activates `viewOnlyFilter` (`src/desktop.ts`) server-side: permits handshake once and display-only client messages (`SetPixelFormat`, `SetEncodings`, `FramebufferUpdateRequest`, `EnableContinuousUpdates`, `ClientFence`, `SetDesktopSize`); drops keys, pointer, clipboard (`ClientCutText` streamed-discarded regardless of length), and power commands; unknown message type halts forwarding (buffering <=4,096 B, never forwarded). Interactive desktops allow input by design.

**Tests:** `tests/desktop.test.ts`, `tests/fuzz-desktop.test.ts`, `tests/server.test.ts`.

**Open risk:** Another remote local process on an expected port can spoof data.

### 4.5 Build and runtime

**Threats:** Compromised dependency/tool/CI step, build divergence from source.

| Control | Where |
|---|---|
| Exact dependency pins + SHA-512 lockfile hashes | `package.json`, `bun.lock` |
| `make install` wipes `node_modules`, installs frozen lockfile only; 7-day `minimumReleaseAge`; `trustedDependencies: []` (no install scripts) | `Makefile`, `bunfig.toml`, `package.json` |
| Explicit npm registry in install and audit | `Makefile`, `bunfig.toml` |
| Gates run `--no-env-file` with pinned Bun, `LC_ALL=C`, `TZ=UTC`, `SOURCE_DATE_EPOCH`; fail fast on missing tools | `Makefile`, `package.json`, `.bun-version` |
| `make check`: `skipLibCheck: false`, tests, audit, shell lint; `make validate`: 0 warnings, bans `eval` and equivalents | `package.json`, `tsconfig.json`, `bunfig.toml` |
| Deterministic in-memory page build (no sourcemaps, fatal UTF-8 reads) | `src/page.ts` |
| Optional single binary (`make build`) embeds deterministic zstd pack with `disallowCodeGenerationFromStrings: "strict"` | `scripts/compile.ts`, `src/embedded.ts` |
| `make sbom`: deterministic CycloneDX inventory from `bun.lock` | `scripts/sbom.ts` |
| CI: `contents: read`, `persist-credentials: false`, SHA-pinned actions, pinned runners, SHA-256-verified shellcheck, 15 min timeout, cache saved only on green install | `.github/workflows/ci.yml` |
| Dependabot (`bun`, `github-actions`) with `insecure-external-code-execution: deny`; Bun/uv/Python/Playwright bumped manually | `.github/dependabot.yml`, `.tool-versions` |
| Browser E2E pins uv, Python, and Playwright + transitives using public PyPI and local `.scratch/` caches | `tests/browser/run.py`, `Makefile` |

**Tests:** `tests/release.test.ts`, `tests/embedded.test.ts`, `tests/assets.test.ts`.

**Open risks:** Browser E2E Python packages pin versions without hashes; gauntlet/microagent update checksums are verified by those tools (`src/components.ts`).

## 5. Controls shared by the boundaries

### 5.1 Limits

Limits reject excess input, evict oldest entries, or cap output—nothing waits unbounded.

| Resource | Limit | Constant / file |
|---|---|---|
| Request body & `/ws/launch` query spec | 512 KiB | `MAX_BODY_BYTES`, `src/httpbody.ts` |
| Request line + headers | 528 KiB | `MAX_HEAD_BYTES`, `src/server.ts` |
| Terminal dimensions | 1–1,000 rows/cols | `MAX_DIM`, `src/httpbody.ts` |
| Launch fields | 4,096 chars; 64 list items; 4,000 B instructions; 256 B label value | `src/launch.ts` |
| SSH probes | 16 concurrent, 1,024 queued, 60 s wait, 60 s run | `SSH_PARALLEL`, `SSH_MAX_WAITING`, `SSH_WAIT_TIMEOUT_MS`, `SSH_PROBE_TIMEOUT_MS`, `src/server.ts` |
| SSH probe stdout | 8 MiB | `SSH_STDOUT_KEEP_BYTES`, `src/server.ts` |
| `sortie` calls | 10 min (pull 20 min), 16 MiB stdout | `CALL_TIMEOUT_MS`, `STDOUT_KEEP_BYTES` (`src/sortie.ts`); `PULL_TIMEOUT_MS` (`src/server.ts`) |
| Component check/update | 10 min | `COMPONENTS_TIMEOUT_MS`, `src/server.ts` |
| Live streams (telemetry/term/desktop) | 256 concurrent total | `STREAMING_MAX`, `src/server.ts` |
| Idle summary telemetry streams | 32 kept 45 s (evicted for new streams) | `src/server.ts` |
| Stalled WS reader | 30 s then close | `DESKTOP_STALL_MS`, `TERM_STALL_MS`, `src/desktopws.ts` |
| Orphaned work after tab close | Component update 10 min; launch 65 min | `ORPHAN_MS` (`src/server.ts`); `PROVISION_RUNTIME_MS` (`src/provisioning.ts`) |
| Silent telemetry stream | `max(60 s, 2*interval + 30 s)` then restart | `stallMsFor`, `src/collector.ts` |
| Unframed telemetry buffer | 2 MiB | `FRAME_TAIL_KEEP`, `src/collector.ts` |
| Stream stderr kept | 2,048 chars (from <=18,433) | `STDERR_KEEP`, `src/spawn.ts` |
| `/api/gauntlet` & cache sessions | 512 | `MAX_FLEET_IDS`, `src/server.ts` |
| Log search | 1,024 stored, 100 returned, 2,048 B/field, 256 B query | `src/log-search.ts` |
| Custom profiles | 256 KiB each, 16 concurrent reads | `src/profiles.ts` |

Optional feature limits: [section 6](#6-optional-parts).

`collectOutput` drains stdout capping retained bytes and kills the process group on timeout. Long timers split across `MAX_TIMER_MS` (`src/timers.ts`). `/api/*` and `/metrics` rely on underlying call timeouts. Full SSH queue responds `too many SSH reads at once, try again`.

**Tests:** `tests/spawn.test.ts`, `tests/fuzz-spawn.test.ts`, `tests/collector.test.ts`, `tests/desktop-backpressure.test.ts`, `tests/fuzz-desktopws.test.ts`, `tests/fuzz-concurrency.test.ts`, `tests/server.test.ts`, `tests/server-cache.test.ts`.

### 5.2 Redaction

`redact` (`src/redact.ts`) strips terminal escapes first (preventing key/value splitting), then replaces credentials with `[redacted]`:
- Values after sensitive keys (`token`, `secret`, `password`, `key`, `credential`, etc.) in flags, assignments, JSON, YAML, quoted lists;
- `Authorization` headers and bearer tokens;
- URL passwords and `curl -u`;
- Single- and multi-line private keys;
- Known bare prefixes (`ghp_`, `github_pat_`, `sk-`, `xoxb-`, `AKIA`, `glpat-`, `npm_`, etc. in `SECRET_BARE`).

Always redact before truncating (`redactedTail`, `redactedHead`). `redactDeep` traverses JSON responses.

Applies to: probe cards, component output, remote errors, `sortie` answers/errors (`fromSortie`), every 400 (`bad`), doctor reports (`cleanDoctorReport`), launch results (`cleanLaunchResult`), warnings, Nomad responses/logs, artifact previews, history workloads/alerts, log fields, and fleet Prometheus labels/help. No stack traces are logged or sent (no `stack` field). Spawn failures return only `cannot run sortie` to the browser (path/cause stay in logs).

Fleet Prometheus labels with credential-like names (`isCredentialLabel` in `src/metrics.ts`: `token`, `secret`, `password`, `passwd`, `passphrase`, `credential(s)`, `authorization`, `api`/`access`/`private`/`auth` key, including underscore-delimited compounds like `openai_api_key`, `aws_access_key_id`; excluding `*type` like `gauntlet_token_type`) have their entire value redacted.

Redacted text is display-only—never re-parsed as data.

**Not redacted:** terminals (including `git show`), desktops, and downloaded artifacts.

**Tests:** `tests/fuzz-redact.test.ts`, `tests/error-causes.test.ts`, `tests/server.test.ts`, `tests/metrics.test.ts`.

**Open risk:** Unknown credential shapes pass unredacted.

### 5.3 Repeated requests

Prevents duplicate billed launches or repeated actions after dropped responses (T4b):

| Scenario | Behavior |
|---|---|
| Same `Idempotency-Key` + same payload | Replays first result without re-running |
| Same `Idempotency-Key` + different payload | 409 |
| Duplicate action while first runs (with or without key) | Joins in-flight run |
| Launch conflicting between queue and `/ws/launch` | 409 (both claim key before awaiting) |
| Duplicate terminal component update on same machine | 409 |
| Failed action | Key freed for retry (queue retains failed job result) |

Retention: 10 min in `DedupLedger` (`src/idempotency.ts`, max 512/1,024 entries), 30 min in launch queue (`src/provisioning.ts`). Attached launches stay claimed after exit 0 or signal, and free on exit 1–127 or 130 (`sortie` launch failure).

Browser generates one key per click and keeps it while outcome is uncertain (`submitKey`, `releaseSubmitKey`, `web/app.ts`). Unchanged profile saves are no-ops.

**Tests:** `tests/idempotency.test.ts`, `tests/fuzz-idempotency.test.ts`, `tests/provisioning.test.ts`, `tests/server.test.ts`.

**Open risk:** Retries after retention expiry or with a new key execute again.

### 5.4 Logs and metrics

Stderr emits JSON lines (`src/log.ts`). `/api/*`, `/metrics`, and `/healthz` log route, status, duration, and `rid` (mirrored in `x-request-id`; caller-supplied IDs containing session token or OTLP bearer are rejected). Refusals (`request denied`, `login refused`), failed calls/streams, uncaught errors, and start/stop are logged. Background work omits `rid` (`bindProcessContext`, `src/requestctx.ts`).

`/metrics` tracks requests, SSH probes, `sortie` calls, streams, logins, page failures, OTLP spans, and alerts (`src/registry.ts`) using closed route/outcome label sets (`src/route.ts`) to prevent cardinality explosion.

Durations use monotonic clocks and timestamps use wall clocks so wall-clock jumps never break deadlines (`src/clock.ts`).

**Tests:** `tests/log.test.ts`, `tests/fuzz-log-registry.test.ts`, `tests/server.test.ts`.

**Open risks (T11):** No actor identity, no WebSocket open logs, no action-intent details, no built-in log rotation.

### 5.5 Secrets

| Secret | Lifecycle |
|---|---|
| Session token | Generated in memory at start, printed once to stdout, carried in cookie; never in child env |
| Trace bearer (`SORTIE_MANAGER_OTLP_TOKEN`) | 43–128 base64url chars from env; trace ingest only (separate digest even if equal to session token); rotated by restart ([agents.md](agents.md)) |
| Nomad token & key | [6.1](#61-nomad) |
| Cloud & SSH credentials | Owned by `sortie`; never read by manager |
| Profile script secrets | [4.2](#42-server-and-the-local-sortie) |

Spawns receive `childEnv`, terminals `sessionEnv` (+ fixed `TERM`) (`src/childenv.ts`). Both strip every `SORTIE_MANAGER_*` spelling after folding case, padding, invisible chars, and separators so workloads cannot read the bearer from `/proc/<pid>/environ`; `XDG_CONFIG_HOME` is preserved for `sortie`. `scrubOtlpEnv` also strips the bearer from `process.env` at startup as defense in depth.

**Tests:** `tests/childenv.test.ts`, `tests/config.test.ts`.

## 6. Optional parts

### 6.1 Nomad

Catalog-restricted job submit/stop/status/logs ([nomad.md](nomad.md)):
- **Catalog (`readNomad`, `src/nomad.ts`):** Single `O_NOFOLLOW` open, <=1 MiB; rejects unknown top-level keys, duplicate `ID`, `Stop: true`, non-`default` namespace, non-`global` region, and folded variants of `ID`/`Stop`/`Namespace`/`Region`/`Token`. Catalog with inline `token` requires `0600`.
- **Transport:** `127.0.0.1` only, no redirects/proxies, 8 s idle timeout, <=2 MiB body (64 MiB for allocation list).
- **Managed server:** Port 4646, no inline token. With `tlsDir`, pins exact `server.pem` cert; `cli-key.pem` and `tokenFile` require `0600`; no symlinks. `sortie nomad start` runs only on writes (reads never wake a stopped server).
- **Status:** Max 32 allocations; links worker to session only if present in fleet.
- **Task logs:** Allocation/task must belong to catalog job; fetches 32 KiB, skips leading 8 KiB when truncated (avoiding partial secrets), returns <=16 KiB with ACL token and credentials redacted.

Tests: `tests/nomad.test.ts`, `tests/nomad-replay.test.ts`, `tests/fuzz-artifacts-nomad.test.ts`. Open risk: catalog writer controls cluster workloads.

### 6.2 Paseo

Forwards loopback Paseo daemon ([operations.md](operations.md#paseo)). Requires `paseo` profile and non-stopped/failed/refused machine; remote PID must run Paseo from `~/.sortie/paseo-bun/` listening on `127.0.0.1` (`paseoProbe`, `src/paseo.ts`). Max 16 forwards (1/session), 20 s startup timeout. Closes on stop, release, server shutdown, or session disappearance. Agent list returns counts only.

Tests: `tests/paseo.test.ts`. Open risk: any local process on the manager host can access the forwarded port.

### 6.3 Session files

Reads `~/.sortie/<id>/artifacts/` (`src/artifacts.ts`) via Python opening path segments below session dir with `O_NOFOLLOW`, regular files with `nlink == 1` only (`~/.sortie` itself may be a symlink). Path travels over stdin, never spliced.

Limits: <=250 files, depth <=16, <=20,000 entries scanned; 32 KiB UTF-8 redacted preview; 4 MiB raw download (`application/octet-stream`, sanitized filename, deny-all CSP).

Tests: `tests/artifacts.test.ts`, `tests/fuzz-artifacts-nomad.test.ts`. Open risk: downloaded files are untrusted and unredacted.

### 6.4 Metric history

Opt-in SQLite DB ([metric-history.md](metric-history.md)), created `0600`. Existing file must be user-owned, regular, `nlink == 1`, mode `0600` (keep parent dir private for `-wal`/`-shm`).

Every open checks integrity, foreign keys, and `HISTORY_SCHEMA_VERSION` (adopts one prior version; rejects others). `--backup-history` writes `0600` non-clobbering verified copy; `--verify-history` verifies read-only.

Limits: 1 sample/15 s, <=16 watched sessions, 7-day retention, <=256 MiB (evicts oldest 10 min when full), <=8 sessions per query.

Tests: `tests/history.test.ts`, `tests/fuzz-history-store.test.ts`. Open risk: redacted command names are stored.

### 6.5 Agent traces

`POST /api/otlp/v1/traces` counts gauntlet/microagent spans ([agents.md](agents.md)) using bearer auth (never cookie). Foreign `Origin` or cross-site stamp is rejected before counting failures. 10 bad bearers / 60 s (`OTLP_MAX_FAILURES`, `OTLP_WINDOW_MS`) → 401 for all bearers. Invalid payloads return detail-free 400 (cause logged).

| Limit | Value |
|---|---|
| Per request | 64 resources, 64 scopes/resource, 1,024 spans |
| Accepted per minute | 8,192 spans |
| Retained in memory | 8,192 spans, 30 min |

Stores only span/trace/parent IDs, kind, and session ID—no other attributes or content; UI receives counts (`src/agent-telemetry.ts`). Tests: `tests/agent-telemetry.test.ts`. Open risk: bearer holder can forge counts for any session.

### 6.6 Launch budgets

`SORTIE_MANAGER_MAX_MACHINES` caps saved sessions + pending copies; `SORTIE_MANAGER_MAX_TTL_SECONDS` sets/caps workload TTL ([launch-budgets.md](launch-budgets.md)). Serialized via `LocalLaunchBudget` (`src/launch-budget.ts`, max 16 waiting). Unreadable session counts or `sortie` corrupt-record warnings return 503 (fail closed).

Counts only local `sortie` records (blind to external launches and total spend; TTL enforcement relies on `sortie` supervisor). Tests: `tests/launch-budget.test.ts`, `tests/fuzz-provisioning-budget.test.ts`.

### 6.7 Launch queue

Queue and `/ws/launch` share 4 concurrent slots (`src/provisioning.ts`, [fleet-provisioning.md](fleet-provisioning.md)): <=20 copies/request, <=80 waiting, 10 min wait cap, <=64 retained jobs (30 min), 65 min setup timeout.

Cancel drops waiting copies only. Shutdown sends SIGTERM so `sortie` rolls back in-flight VMs and deploy keys (up to 2 min after exit). Tests: `tests/provisioning.test.ts`, `tests/copies.test.ts`. Open risk: `sortie` <0.33.1 or `SIGKILL` can leave orphaned VMs/keys.

## 7. What a hostile token holder can do

Intended for the operator, illustrating compromise impact:
- **Unbounded spend:** Repeat launches with fresh keys (throttled by queue; `SORTIE_MANAGER_MAX_MACHINES` caps concurrency, not cumulative cost).
- **Destroy fleet:** Force release, prune, kill PID >=2 (browser confirms are client-side only; bulk actions include filter-hidden checked rows).
- **Resource exhaustion:** Saturate streams/probes up to [5.1](#51-limits).
- **Full read access:** Profile scripts, repos, hosts, directories, artifacts, desktops.
- **Full interactive control:** Keyboard/mouse on desktops and shells on every machine.

## 8. Open risks

| Risk | Rationale |
|---|---|
| Same-user process impersonation (T1) | OS grants same-user processes identical privileges |
| Cross-port local web server receives cookie (T1) | Browsers share cookies across ports on one host |
| Local DoS against 10-attempt login/OTLP lockout (T1) | Single-host loopback shares source address |
| Single token, no roles (T2) | Single-operator model |
| No rate/spend cap on signed-in actions (T4) | Optional budgets cap concurrency/TTL only |
| No limits beyond 5.1 (T5) | Sufficient for single operator |
| Unrecognized credential formats unredacted (T9) | Pattern-based redaction |
| No actor attribution, action intent, or log rotation (T11) | Single token; operator owns stderr |
| No HSTS (T12) | Inapplicable to loopback HTTP |

## 9. Defects that came back

Checklist for every new route, probe, or parser:
- Unredacted display/log path, or truncating before redacting.
- Trusting exit status when only stdout proves a tool worked.
- One machine's bad metric line breaking fleet `/metrics`.
- Negative/torn/overflow reading rendered as number, or missing rendered as zero.
- `__proto__`, control/invisible chars, or Unicode variants splitting/merging keys.
- `await` between check and reservation/record.
- Spawning child with raw `process.env`.
- Bash-only syntax in remote scripts or CRLF in remote files.
- Deadlines broken by wall-clock jumps.
