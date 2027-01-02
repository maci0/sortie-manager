# Threat model: sortie-manager

Single-operator local UI on `127.0.0.1`. Session token grants fleet-wide shells, billed launches, and profile edits—keep it in operator's browser; treat all remote output as untrusted.

Checked against the code at release 0.27.0. Every control cites its file. Route/control changes must update this file in the same change. No owner/review cadence set—assign before relying on this model. [SECURITY.md](../SECURITY.md) summarizes this file and claims nothing beyond it.

## 1. Threats by risk

Stable IDs (referenced by changelog, provenance, tests). Token is the single point of failure (T2, T4, T10 depend on it).

| # | Threat | Risk | State | Ref |
|---|---|---|---|---|
| T1 | Session token theft / same-user impersonation | High | Reduced vs other users/origins; open vs same-user | [4.1](#41-browser-and-server) |
| T2 | Single token grants full control | High | Accepted (single operator) | [4.1](#41-browser-and-server) |
| T3 | Hostile/malformed machine output parsed or shown | High | Reduced | [4.3](#43-server-and-machines) |
| T4 | Unlimited rate/spend on signed-in actions | High | Open (partially bounded by [6.6](#66-launch-budgets)) | [7](#7-compromise-impact--open-risks) |
| T4b | Duplicate request double-launches or repeats action | Med | Reduced | [5.3](#53-repeated-requests) |
| T5 | Unbounded queues/streams/buffers exhaust server | Med | Reduced by [5.1](#51-limits) | [5.1](#51-limits) |
| T6 | Unauth `/metrics` leaks fleet or starts SSH | Med | Closed (self-metrics only) | [4.1](#41-browser-and-server) |
| T7 | Spliced value causes remote shell injection | Med | Closed (validated values only) | [4.3](#43-server-and-machines) |
| T8 | Desktop preview injects remote input | Med | Closed server-side | [4.4](#44-machine-loopback-services) |
| T9 | Credentials in remote output leak to UI/logs | Med | Reduced (pattern redaction) | [5.2](#52-redaction) |
| T10 | Profile scripts hold secrets exposed to UI | Med | Reduced | [4.2](#42-server-and-local-sortie) |
| T11 | No actor attribution or action-intent audit | Low | Open (single token) | [5.4](#54-logs-metrics--secrets) |
| T12 | No HSTS | Low | Accepted (loopback HTTP) | [4.1](#41-browser-and-server) |

## 2. Protected assets

Fleet shells; machine contents (pulled work, diffs, `run.log`, processes, desktops, clipboard); billing/lifecycle (launches, release/prune); operator checkout & profile scripts; opt-in metric history (samples, command names, alerts—no args/env); fleet metadata; availability.

## 3. Entry points

Binds `127.0.0.1:<port>` (default 7777; `BIND_HOST` in `src/config.ts`, `Bun.serve` in `src/server.ts`). Optional loopback listeners: managed [Nomad](#61-nomad) & [Paseo](#62-paseo).

### Routes

**Cookie** = session cookie + allowed `Host` + no foreign `Origin`/cross-site `Sec-Fetch-Site`. **Write** also requires matching `Origin`. Unmatched routes call `denied()` before 404. Post-auth refused WS terminal upgrades send redacted reason and close 1008 without spawning (`refuseTerm`).

| Route | Auth | Behavior |
|---|---|---|
| `GET`/`HEAD` `/`, `/chunk-*`, `/fonts/*`, `/xterm.css` | Cookie | App assets; refused `/` gets `refusedVisit` 401/403 |
| `GET`/`HEAD` `/flight`, `/flight/*` | Cookie | WASM cockpit allowlist (`flight/dist/`); doc CSP adds `'wasm-unsafe-eval'` + `style-src-attr 'unsafe-inline'` |
| `GET`/`HEAD` `/novnc/*` | Cookie | Pinned noVNC modules (`NOVNC_MODULE`, `src/desktop.ts`) |
| `GET`/`POST /login` | Host (+Origin on POST) | Static sign-in (`src/loginpage.ts`); `?t=` → 401; POST validates token & sets cookie |
| `GET`/`HEAD /healthz` | Host | Returns `ok`, starts nothing |
| `GET /metrics` | Host | Self-metrics; adds fleet metrics with clean cookie (no foreign Origin/cross-site) |
| `POST /api/otlp/v1/traces` | Host, bearer | Counts trace spans ([6.5](#65-agent-traces)); 404 when bearer unset |
| `GET /api/meta` | Cookie | Schema, version, interval, limits, Nomad job IDs, history flag (no local paths) |
| `GET /api/sessions`, `/:id` | Cookie | `sortie ls` (strips `deploy_key`, keeps warnings) / `sortie status` |
| `GET /api/sessions/:id/{probe,timeline,artifacts,usage,paseo}` | Cookie | Profile probe, `sortie history` (<=100), [artifacts](#63-session-files), `sortie usage`, [Paseo](#62-paseo) |
| `GET /api/{gauntlet,history,logs,doctor,recover,profiles,provisioning,nomad}` | Cookie | Gauntlet (<=512, 36×10m trend, traces), history, logs (last 1,024), `sortie doctor`, `recover --scan`, profiles (full scripts), queue (basename only), Nomad status/log |
| `POST /api/perf` | Write | Numeric timings logged at `debug` (unpersisted) |
| `POST /api/sessions/:id/{pull,pause,resume,git-login,recover,rename,release,components,kill}` | Write | `sortie` lifecycle/rename (`SESSION_NAME`)/rm (`--force` only if `force:true`)/components/remote `kill` |
| `POST /api/prune`, `POST /api/{launch,provisioning}`, `DELETE /api/provisioning/:id` | Write | `sortie prune`, queue 1–20 copies (`/launch` awaits), cancel waiting |
| `PUT`/`DELETE /api/profiles/:name`, `POST /api/nomad`, `POST`/`DELETE /api/sessions/:id/paseo` | Write | Save/trash profile, Nomad `run`/`stop`, start/stop Paseo forward |
| `/ws/{stats,term,launch,desktop}` | Write | Shared telemetry, terminal (`attach`/`logs`/`shell`/`session-shell`/`components`/`dmesg`/`show`), interactive launch (`started` frame), VNC (`viewOnly=1`) |

**CLI/tools:** `--backup-history <dest>`, `--verify-history <source>` (no config), `--help`/`--version` (pre-config; unknown → exit 2, `src/cli.ts`), `make {sbom,demo,test-browser}`.
**Files/inputs:** Private profiles dir + `.trash/`, opt-in history DB & Nomad catalog, untrusted browser `localStorage` (unreadable presets never overwritten, `web/launch-presets.ts`), in-memory-only token/start time, env/`.env*`, local paths, `sortie schema`, remote output.

## 4. Trust boundaries

### 4.1 Browser and server

Loopback HTTP/WS (no TLS); OS user isolation.
- **Gates (`src/server.ts`):** `BIND_HOST` constant; `Host` allowlist (`127.0.0.1`/`localhost`/`[::1]`, port-matched, + bare hosts on port 80, no trailing dot → 421); `Origin` required on writes/WS, foreign refused on reads → 403; `Sec-Fetch-Site` containing `cross-site`/`same-site` in any comma item (any case) → 403 (`crossSiteFetch`); order Host→Origin→stamp→cookie (401); malformed URL → 421 (logged/counted).
- **Auth:** 32-byte per-start token (`TOKEN_BYTES`), SHA-256 `timingSafeEqual`; `sortie_manager_<port>` cookie (`HttpOnly; SameSite=Strict; Max-Age=604800; Path=/`; bare `sortie_manager` accepted; last wins via `cookieOf`); 7-day server expiry via `bootClock` (`SESSION_MAX_MS`, expired valid token → 401 until restart); fragment `/login#<token>` stdout-only (query tokens refused); throttle 10 failures / 60 s (`LOGIN_MAX_FAILURES`/`LOGIN_WINDOW_MS`, all attempts incl. valid token return 401, counted pre-body, success resets). Refused logins log `login refused` with `rid` and reason (`throttled`, `malformed body`, `bad token`, `query token`, `expired session`) into `sortie_manager_logins_total`. Path segments decoded once; route verbs undecoded.
- **Headers:** `securityHeaders(port)`: `default-src 'none'` CSP (self script/style/font; img `+ blob: data:`; worker `+ blob:`; connect self + bound `ws://`; no frame/object/base; self `form-action`; `/flight` adds `'wasm-unsafe-eval'` + `style-src-attr 'unsafe-inline'`), `nosniff`, `DENY`, `no-referrer`, `COOP: same-origin`, denying `Permissions-Policy` (`/` allows `fullscreen`, `clipboard-read`). `/login` & refused pages use static `loginHeaders(port)` (zero interpolation, `src/loginpage.ts`). `/metrics`/`/healthz`: plain text with `nosniff`, `DENY`, `no-referrer`, denying `Permissions-Policy` (no CSP). `/api/*`: `no-store` (polled reads: `private, no-cache` + ETag).
- **Page:** Remote text via `textContent`; bundled markup only for HTML insertion (`mountDialog`, `web/operations.ts`, `web/paseo.ts`, `setupLaunchBudget`); terminal links `http`/`https` + `noopener` (`web/term.ts`); presets re-validated (`parsePresets`); command palette (`web/palette.ts`) adds no route/API and only triggers page controls.
- **Tests:** `tests/{server,server-clock,fuzz-http-boundary,log,term,presets,palette,web-dialogs}.test.ts`.

### 4.2 Server and local `sortie`

- **Controls:** Server-built argv, no shell (`launchArgv`, `termArgv`); strict launch/doctor validation + schema-gated flags (`src/launch.ts`, `parseSchema` in `src/sortie.ts`); `SESSION_ID` check on every session arg (most pass after `--`; `ssh`/`port`/`attach`/`logs`/`pause`/`resume`/`rename` rely on `SESSION_ID` + non-`bc-` `SESSION_NAME`); malformed/blank schema enums or unknown/misspelled/invisible-char config abort startup (`src/config.ts`); `sortie` binary `PATH` name or abs path only; `childEnv` strips `SORTIE_MANAGER_*`; own process groups + caps (`src/spawn.ts`); SIGINT/SIGTERM/SIGHUP runs full cleanup (`stopAll`, exit 1 on failure).
- **Profiles (`src/profiles.ts`):** Private dir (`ensureUsableDir`), `#!` required, <=256 KiB, no NUL, `[a-z0-9-]{1,40}` (no Windows reserved), `0700` fsync+atomic rename; overwrites/deletes copy to `.trash/` first (keep 32/name, fail-closed); symlinks preserved (`0700` target); `GET /api/profiles` serves scripts in full.
- **Tests:** `tests/{launch,fuzz-launch,termargv,schema-sortie,config,fuzz-config,childenv,profiles,fuzz-profiles,spawn}.test.ts`.

### 4.3 Server and machines

Remote reads run server-authored POSIX `sh` (`LC_ALL=C`, BusyBox/musl safe) over `sortie ssh <id> -- <script>`. Sibling `tailscale` runs only if owned by probe user or root.
- **Only spliced values:** `SESSION_ID` (`requireSessionId`); kill `pid` (`2..4194304`, `PID_MAX`) & `started` (verifies `/proc/<pid>/stat`); `COMMIT_ID` (7–40 hex); `intervalS` (safe int >=1); validated quoted `tailscaled` `sock` (`TAILSCALE_STATUS`); in-script numeric VNC port (`DESKTOP_SCRIPT`).
- **Parsers:** `@@end` framing (`src/frames.ts`); plain-decimal telemetry, bad/negative/overflow → `null`, percentages <=100, per-process CPU <=100%×cores (`src/stats.ts`, `pct.ts`); bad processes/`df` dropped; probe lines capped 200/300 chars (`src/probes.ts`); gauntlet <=5,000 events, agent <=128 chars, >32 fold to `other` (`src/gauntlet.ts`); machine Prometheus <=2 MiB (fail, never truncate), `wget` cleans tmp, server labels override (`exported_*`), `sortie_manager_*` dropped, ms timestamps normalized (`src/metrics.ts`); shared-host other-session exclusion (`otherSessionsRun`, `scrapeScript`, `notOtherSessions`); lone surrogates → U+FFFD, controls stripped, NFC compares (`src/text.ts`, `invisible.ts`); null-prototype maps (`gauntlet`/`log-search`/`agent-telemetry`); `sortie` JSON depth <=1,000 (`MAX_JSON_DEPTH`); UI renders finite only; failed probes never cached (`ttlCached`).
- **Tests:** `tests/{fuzz-shell-splice,probes,stats,gauntlet,metrics,frames,fuzz-remote-parsers,fuzz-remote-json,server-cache}.test.ts`.

### 4.4 Machine loopback services

Queries gauntlet metrics (port from env or 9464, no env values returned), Nomad client (4646; TLS key/token stay remote, `nomadFetch`), kubelet (10248), VNC (`-rfbport` → lowest 5900–5999 loopback/wildcard → 5901; passwordless only).
- **View-only previews (T8):** `viewOnlyFilter` (`src/desktop.ts`) permits handshake once + display messages (`SetPixelFormat`, `SetEncodings`, `FramebufferUpdateRequest`, `EnableContinuousUpdates`, `ClientFence`, `SetDesktopSize`); drops keys, pointer, streamed `ClientCutText`, power; unknown type halts forwarding (<=4,096 B buffer).
- **Tests:** `tests/{desktop,fuzz-desktop,server}.test.ts`.

### 4.5 Build and runtime

Exact pins + SHA-512 `bun.lock`; `make install` wipes `node_modules` and installs frozen-only (`minimumReleaseAge` 7d, `trustedDependencies: []`, explicit npm registry); gates run `--no-env-file` with pinned Bun, `LC_ALL=C`, `TZ=UTC`, `SOURCE_DATE_EPOCH`, `skipLibCheck: false`, 0-warning lint banning `eval`; deterministic page build (`sourcemap: "none"`, fatal UTF-8), deterministic zstd-packed binaries, all with `disallowCodeGenerationFromStrings: "strict"` and without the `bun` CLI: Linux is AOT without a JIT; macOS is cross-compiled on Linux without AOT, so it keeps Bun's interpreter and JIT and its function source is readable, is signed ad hoc (no Apple identity, not notarized), and is published before any run on a Mac (`verifyMachO` checks every page hash; `macos.yml` runs it later), deterministic CycloneDX SBOM (`scripts/sbom.ts`); CI (`contents: read`, `persist-credentials: false`, SHA-pinned actions, pinned runners, SHA-256 shellcheck, 15m timeout, green-only cache save); Dependabot (`bun`, `github-actions`, `insecure-external-code-execution: deny`); browser E2E pins uv/Python/Playwright+transitives in `.scratch/` (no hashes). **Tests:** `tests/{release,embedded,assets,macho}.test.ts`.

## 5. Controls shared by the boundaries

### 5.1 Limits

| Resource | Limit | Where |
|---|---|---|
| Body & `/ws/launch` spec / head | 512 KiB / 528 KiB | `MAX_BODY_BYTES` (`httpbody.ts`) / `MAX_HEAD_BYTES` (`server.ts`) |
| Terminal dims / launch fields | 1–1,000 / 4,096 chars, 64 items, 4,000 B instr, 256 B label | `MAX_DIM` (`httpbody.ts`), `launch.ts` |
| SSH probes | 16 parallel, 1,024 queued, 60 s wait, 60 s run, 8 MiB stdout | `SSH_*` (`server.ts`) |
| `sortie` calls / components | 10 min (pull 20 min), 16 MiB stdout / 10 min | `sortie.ts`, `server.ts` |
| Streams / idle summary / stall | 256 live / 32 idle × 45 s / 30 s WS stall | `STREAMING_MAX` (`server.ts`), `desktopws.ts` |
| Orphans / silent stream / framing | 10 min update, 65 min launch / `max(60 s, 2i+30 s)` / 2 MiB | `server.ts`, `provisioning.ts`, `collector.ts` |
| Stream stderr / fleet IDs / logs / profiles | 2,048 chars / 512 / 1,024 kept (100 ret, 2,048 B field, 256 B q) / 256 KiB, 16 reads | `spawn.ts`, `server.ts`, `log-search.ts`, `profiles.ts` |

`collectOutput` caps retained stdout and kills process group on timeout; long timers split via `MAX_TIMER_MS` (`src/timers.ts`); full SSH queue returns `too many SSH reads at once, try again`. **Tests:** `tests/{spawn,fuzz-spawn,collector,desktop-backpressure,fuzz-desktopws,fuzz-concurrency,server,server-cache}.test.ts`.

### 5.2 Redaction

`redact` (`src/redact.ts`) strips terminal escapes first, then replaces sensitive key values, `Authorization`/bearer, URL passwords/`curl -u`, private keys, and bare prefixes (`SECRET_BARE`) with `[redacted]`. Always redact before truncating (`redactedTail`/`redactedHead`); `redactDeep` walks JSON. Applies to probes, components, remote errors, `fromSortie`, every 400 (`bad`), `cleanDoctorReport`, `cleanLaunchResult`, warnings, Nomad, artifact previews, history workloads/alerts, logs, and fleet Prometheus (credential-named labels via `isCredentialLabel` fully redacted, excluding `*type`); no `stack` field anywhere. Spawn failures return `cannot run sortie` only. Display-only (never re-parsed). **Not redacted:** terminals (`git show`), desktops, downloaded artifacts. **Tests:** `tests/{fuzz-redact,error-causes,server,metrics}.test.ts`.

### 5.3 Repeated requests

Same `Idempotency-Key` + same payload replays (different → 409); concurrent duplicate joins in-flight; queue vs `/ws/launch` conflict → 409 (claimed pre-await); duplicate terminal component update → 409; failed action frees key (queue keeps failed job). Retention: 10 min `DedupLedger` (512/1,024 entries), 30 min queue; attached launches stay claimed on exit 0/signal, free on 1–127/130. Browser holds key per click (`submitKey`/`releaseSubmitKey`). Unchanged profile saves are no-ops. **Tests:** `tests/{idempotency,fuzz-idempotency,provisioning,server}.test.ts`.

### 5.4 Logs, metrics & secrets

- **Logs/metrics:** Stderr JSON (`src/log.ts`); `/api/*`, `/metrics`, `/healthz` log route/status/duration/`rid` (`x-request-id`, rejecting caller IDs holding session/OTLP tokens); background omits `rid` (`bindProcessContext`). `/metrics` uses closed labels (`src/registry.ts`, `src/route.ts`). Monotonic durations, wall timestamps (`src/clock.ts`).
- **Secrets:** Session token in memory only (never child env); `SORTIE_MANAGER_OTLP_TOKEN` (43–128 base64url, separate digest even if equal to session token, ingest-only); Nomad/profile/sortie creds separate. `childEnv`/`sessionEnv` (`src/childenv.ts`) strip all folded `SORTIE_MANAGER_*` spellings (preserving `XDG_CONFIG_HOME`); `scrubOtlpEnv` scrubs `process.env` at startup.
- **Tests:** `tests/{log,fuzz-log-registry,server,childenv,config}.test.ts`.

## 6. Optional parts

### 6.1 Nomad
`readNomad` (`src/nomad.ts`): single `O_NOFOLLOW` open <=1 MiB; rejects unknown keys, dup `ID`, `Stop:true`, non-`default`/`global`, folded key variants; inline `token` needs `0600`. Loopback `127.0.0.1` only, no redirects/proxies, 8 s idle timeout, <=2 MiB (64 MiB alloc list). Managed: port 4646, no inline token, pinned `server.pem`, `0600` `cli-key.pem`/`tokenFile`, no symlinks, wakes only on writes. Max 32 allocs; task logs validate job ownership, fetch 32 KiB (skip 8 KiB on truncation), return <=16 KiB redacted. **Tests:** `tests/{nomad,nomad-replay,fuzz-artifacts-nomad}.test.ts`.

### 6.2 Paseo
Requires `paseo` profile + live machine; remote PID in `~/.sortie/paseo-bun/` on `127.0.0.1` (`paseoProbe`, `src/paseo.ts`). Max 16 forwards (1/session), 20 s start timeout; closes on stop/release/shutdown/removal; counts only. **Tests:** `tests/paseo.test.ts`.

### 6.3 Session files
`src/artifacts.ts`: remote Python opens segments below `~/.sortie/<id>/artifacts/` with `O_NOFOLLOW`, regular `nlink == 1` (`~/.sortie` may symlink); path via stdin. <=250 files, depth <=16, <=20,000 entries; 32 KiB redacted preview; 4 MiB raw download (sanitized filename, deny-all CSP). **Tests:** `tests/{artifacts,fuzz-artifacts-nomad}.test.ts`.

### 6.4 Metric history
`src/history.ts`: `0600` SQLite (user-owned, regular, `nlink == 1`); open checks integrity, FKs, `HISTORY_SCHEMA_VERSION` (adopts 1 prior); `--backup-history` (`0600`, no-clobber, verified); `--verify-history` read-only. 1 sample/15 s, <=16 watched, 7d, <=256 MiB, <=8/query. **Tests:** `tests/{history,fuzz-history-store}.test.ts`.

### 6.5 Agent traces
`POST /api/otlp/v1/traces` (`src/agent-telemetry.ts`): bearer auth only (never cookie); foreign Origin/cross-site refused pre-count; 10 bad/60 s (`OTLP_MAX_FAILURES`, `OTLP_WINDOW_MS`) → 401 all; detail-free 400. Limits: 64 resources, 64 scopes/res, 1,024 spans/req; 8,192 accepted/min; 8,192 retained × 30 min. Stores IDs/kind/session only. **Tests:** `tests/agent-telemetry.test.ts`.

### 6.6 Launch budgets
`SORTIE_MANAGER_MAX_MACHINES` (saved + pending) & `SORTIE_MANAGER_MAX_TTL_SECONDS` via `LocalLaunchBudget` (`src/launch-budget.ts`, max 16 waiting); unreadable count/warnings → 503 (fail closed). Local records only. **Tests:** `tests/{launch-budget,fuzz-provisioning-budget}.test.ts`.

### 6.7 Launch queue
4 concurrent slots (`src/provisioning.ts`): <=20 copies/req, <=80 waiting, 10m wait, <=64 retained jobs (30m), 65m setup. Cancel drops waiting only; shutdown SIGTERM triggers `sortie` rollback (<=2m; `sortie` <0.33.1 or `SIGKILL` can orphan). **Tests:** `tests/{provisioning,copies}.test.ts`.

## 7. Compromise impact & open risks

Hostile token holder: unbounded spend (throttled by queue/concurrency cap only), fleet destruction (force release, prune, kill PID >=2; confirms client-side; bulk includes filter-hidden), resource saturation up to 5.1, full read (scripts/artifacts/desktops) & interactive shell/desktop control.

**Open risks:** Same-user impersonation, cross-port local cookie exposure, local 10-attempt lockout DoS, any local process can read self `/metrics`, token rotation requires restart (T1); single token / no roles (T2); machines can fabricate plausible values (T3); no action rate/spend cap (T4); retries after retention expiry or with a new key execute again (T4b); limits capped at 5.1 (T5); unknown credential formats (T9); control over env/`PATH`/`.env` picks binary, profile scripts run with full remote privileges, off-host backup is operator's responsibility (T10); no actor/intent/WS-open audit or log rotation (T11); no HSTS (T12); unhashed E2E Python pins; remote loopback port spoofing; catalog writer controls Nomad; forwarded Paseo port host-local; stored history includes redacted command names; trace bearer holder can forge counts for any session; downloaded artifacts/terminals/desktops untrusted/unredacted.

## 8. Recurring defect checklist

Verify on every new route, probe, or parser: redact before truncate (no unredacted display/log); verify stdout not just exit status; bad machine metric never breaks fleet `/metrics`; bad/negative/overflow → `null`/`n/a` (never 0); guard `__proto__`, control/invisible chars, Unicode variants; no `await` between check and reservation; never spawn with raw `process.env`; POSIX `sh` only + LF; monotonic clocks for deadlines.
