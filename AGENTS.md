# sortie-manager

Browser cockpit for sortie. Bun server (`src/`, entry `src/server.ts`) calls sortie via `sortieJSON` (`-o json`) and direct `ssh` spawns, and bundles `web/`. `CLAUDE.md` symlinks here; edit `AGENTS.md` only. Ledger: [docs/provenance.md](docs/provenance.md) (append-only).

## Security

- Binds `127.0.0.1` only (`BIND_HOST`, `src/config.ts`). Never widen.
- `denied()` (`src/server.ts`) gates `/api/*`, `/ws/*` and page assets including `/novnc/`: Host allowlist always, Origin allowlist for non-GET/HEAD `/api` and all `/ws`, session cookie always. Exceptions: `GET`/`POST /login` checks Host (Origin on POST) and sets the cookie instead of requiring it; cookie-free `GET /metrics` checks Host only and serves only this process's `Registry` (`src/registry.ts`) series (`selfMetrics`), no SSH fan-out — keep that page to read-only self counts; `fleetMetrics` runs only with the cookie. Unmatched paths run the same `denied()` at the fall-through before the 404 (deny by default). Remote/log text is redacted for display: never parse it (redacted or not) back as data.
- Per-start token (`/login#<token>`): bearer credential for shells on the whole fleet. Never log it, share it, or expose the port beyond loopback.
- Route or control change: update `docs/THREAT_MODEL.md` in the same change. `SECURITY.md` states only claims the code backs. Every `src/`/`web/` commit also touches `CHANGELOG.md` `[Unreleased]` in the same commit (enforced by `tests/release.test.ts` for commits since the last changelog touch); append one row to `docs/provenance.md` (append-only) per deliverable change.
- Remote shell splices — only these values, each guarded in its builder: `SESSION_ID` (`src/session.ts`; `probeScript`/`scriptRunLog` in `src/probes.ts`, `scrapeScript` in `src/metrics.ts`, `journalScript` in `src/gauntlet.ts`, `componentsScript` in `src/components.ts`), terminal `show` commit id (`COMMIT_ID`, `src/launch.ts`, guarded in `termArgv` there), `pid`+`started` (`POST .../kill`: pid integer 2..4194304 (`PID_MAX`), `started` non-negative safe-integer `/proc` starttime, both range-checked in `src/server.ts`), `intervalS` (`collectorScript` in `src/stats.ts`, positive integer), remote-derived `sock` (`src/probes.ts`, regex-validated absolute path or empty). Every other remote value is a module constant, not caller input. Pass every other value as an argv element. Browser supplies specs and kinds only; server builds argv (`launchArgv`, `termArgv`); never accept browser-supplied argv.
- Every spawn uses `GROUP_SPAWN` (`src/spawn.ts`). One-shot spawns (`sortieJSON`, `sshProbe`) collect through bounded `collectOutput` (capped output, timeout kills the group). Streaming spawns (collector, terminal, desktop) cap what they buffer inline, and at most 256 live WebSocket streams may be held at once (refused past the cap, `STREAMING_MAX` in `src/server.ts`). Never spawn or buffer unbounded.

## Gates

- Before every commit: `bun run check` (tsc strict, `bun test`, `bun audit`, `bash -n` on `scripts/demo-sortie` and `tests/fixtures/fake-sortie`, plus `shellcheck` on both when installed) and `bun run validate` (VNU on `web/index.html` + `web/style.css`, zero errors/warnings); `make verify` runs both. CI (`.github/workflows/ci.yml`) runs `make install`/`make check`/`make validate` on ubuntu-24.04/macos-26 (shellcheck 0.10.0 blocking on both, sha256-pinned tarball), so a red gate blocks merge — the `make` targets add the `check-bun`/`check-deps` prerequisites below. Bun is pinned (`.bun-version`); `make` targets refuse other versions (`check-bun`) and, for `check`/`typecheck`/`validate`, a missing `node_modules` (`check-deps`, naming `make install`). `make test`/`make test-one FILE=<file-or-pattern>`/`make typecheck` run single parts. `make verify`/`validate` and `bun run validate` all default `VNU_JAR` to `.scratch/vnu.jar` (the `make fetch-vnu` destination; CI sets `VNU_JAR=$RUNNER_TEMP/vnu.jar`); validate still exits 2 when the jar file is missing, mismatches its pin, or java is absent: report that instead of claiming a pass, and never weaken a gate to pass it — fix the code.
- Never loosen strict flags (incl. `skipLibCheck: true`: lib.dom and `@webgpu/types` declare the same GPU types) to pass typecheck.
- `tests/fixtures/fake-sortie` stands in for sortie in tests; `make demo` runs the demo fleet (`scripts/demo-sortie`).

## Layout

- `src/server.ts`: entry, auth (`/login`), REST (`/api/*`), WebSockets (`/ws/stats`, `/ws/term`, `/ws/launch`, `/ws/desktop`), `/metrics`, `/novnc/`.
- `src/config.ts`: startup config from `SORTIE_MANAGER_*` env vars; an unknown `SORTIE_MANAGER_*` key aborts startup.
- `src/sortie.ts`: `sortieJSON`, error-line parsing (`parseSortieError`), schema (`parseSchema`), wire types (`SortieResult`), doctor/launch cleaning (`cleanDoctorReport`/`cleanLaunchResult`).
- `src/session.ts`: `SESSION_ID` (sortie session-id shape); `src/frames.ts`: `@@name`/`@@end` framing (`splitFrames`, `Sections`); `src/spawn.ts`: `GROUP_SPAWN`, `collectOutput`, `killGroup`.
- `src/stats.ts`: telemetry collector script (`collectorScript`), `/proc` + `df` parsing (`parseInfo`, `parseSample`, `toMetrics`), rates. `src/collector.ts`: persistent per-machine telemetry stream (`Collector`) shared by subscribers, running that script over one `sortie ssh` stream per watched machine. `src/components.ts`: `componentsScript` (gauntlet/microagent update check). `src/promlabel.ts`: Prometheus label escaping (`escLabel`) shared by `src/registry.ts` and `src/metrics.ts`.
- `src/assets.ts`: serving built page assets (`assetResponse`, `IMMUTABLE_CC`/`REVALIDATE_CC`). `src/page.ts`: building the page (`buildPage`, `BuiltPage`). `src/idempotency.ts`: bounded dedup ledger (`DedupLedger`, `validIdempotencyKey`, `idempotencyKey`) for retried launches and component updates.
- `src/probes.ts`: per-profile probe scripts (`probeScript`) and cards (`parseProbe`).
- `src/gauntlet.ts`: gauntlet journal script (`journalScript`), per-machine stats, fleet totals (served at `GET /api/gauntlet` by `server.ts`).
- `src/metrics.ts`: gauntlet Prometheus scrape (`scrapeScript`) over `sortie ssh`, fleet page merge (`addPage`/`render`/`counterSum`), live token rate (`ratePerS`).
- `src/launch.ts`: launch form validation to `sortie run` argv, or `sortie up` argv when `parseSchema` reports the pre-0.17 form; terminal argv (`termArgv`, `COMMIT_ID`).
- `src/copies.ts`: N detached copies of one argv (`POST /api/launch`, `launchCopies`/`copyCount`/`detachedArgv`), over `bounded()` from `src/concurrency.ts`, via `sortieJSON`.
- `src/desktop.ts`: remote command joining `sortie ssh` stdio to the machine's VNC port (`/ws/desktop`), noVNC module allowlist (`NOVNC_MODULE`, `/novnc/`); socket delivery in `src/desktopws.ts`.
- `src/profiles.ts`: custom profile scripts (one `.sh` per profile), read/write/delete in the profiles dir.
- `src/log.ts`: structured stderr log lines (`debug`/`info`/`warn`/`error`), request-id minting, unhandled-escape capture (`logUnhandled`, installed by `main` via `installGlobalErrorCapture` in `src/server.ts`). `src/route.ts`: bounded route labels (`routeOf`) for metrics/logs. `src/requestctx.ts`: request-scoped context (`runInRequest`/`enterRequest`, `currentRequestId`/`currentRegistry`, `ridField`) — leaf naming only the structural `SortieCounter`, so `log.ts`/`sortie.ts` never import `registry.ts`. `src/concurrency.ts`: capped-concurrency `bounded()`. `src/desktopws.ts`: desktop WebSocket backpressure delivery (`wsDesktopSend`, `DESKTOP_STALL_MS`, structural `DesktopWs`). `src/loginpage.ts`: fragment login page bytes (`LOGIN_PAGE`, presentation only; auth/CSP stay in `server.ts`). `src/redact.ts`: credential-shape redaction (`redact`/`redactDeep`) for remote/log/label text — leaf module, so low-level sinks (`log.ts`, `metrics.ts`) never import the probe domain (`src/probes.ts`). `src/registry.ts`: this process's Prometheus series (`sortie_manager_*`) on `/metrics`.
- `src/text.ts`: grapheme-/UTF-8-safe cuts of remote or user text (`tailChars`, `headChars`, `lastLines`, `truncateUtf8`, `replaceLoneSurrogates`); use it for any such cut.
- `src/time.ts`: strict instant parsing (`parseInstantMs`); browser twin `web/time.ts` (also `ServerClock`) — `web/` never imports `src/`.
- `web/`: `app.ts` page logic, `presets.ts`, `term.ts` tab dock, `desktop.ts` noVNC view, `index.html`+`style.css` (validate targets), vendored `xterm.css`/`fonts/` (byte-checked vs pinned packages in `tests/release.test.ts`), `css.d.ts`/`novnc.d.ts` ambient types. Non-obvious: `alerts.ts` fleet-change diff/toasts/notifications/title and health `troubles`, `dashboard.ts` `breakdown`, `distro.ts` OS marks, `gauntlet.ts` browser copy of `src/gauntlet.ts` `RunStats`/`FleetStats` (keep in step), `viz/` (`model.ts` shared; `gpu.ts`, `potato.ts`).

## Invariants

- Missing telemetry is `null` end to end (`src/stats.ts`: `parseSample`/`toMetrics`) and `n/a` on screen (`web/app.ts`, `const na`). Never coerce missing to zero.
- A visual change lands in both renderers: `TopologyView` and `ScopeView` (`web/viz/model.ts`) implemented by `gpu.ts` (`createGpuTopology`/`createGpuScope`) and `potato.ts` (`PotatoTopology`/`PotatoScope`).
- Remote paths follow sortie's layout under `~/.sortie/<id>/`: `run.log` and `exit-code` in `scriptRunLog` (`src/probes.ts`), `bin/` in `componentsScript` (`src/components.ts`), `env` read by `src/metrics.ts` and `src/gauntlet.ts`. Grep `~/.sortie/` before assuming. Remote scripts are POSIX `sh` only (login shell may be dash/BusyBox/musl: no `pipefail`/GNU-only flags) — see `collectorScript` (`src/stats.ts`), `scrapeScript` (`src/metrics.ts`).
- Failed probes are answers for the caller, not cache entries: in `src/server.ts`, `journal`/`scrape` evict every failure at once (`ttlCached` evict predicates), `lsCached` evicts only spawn failures, and `sshProbe` never rejects (spawn/timeout/error come back as results; a full probe queue returns a spawn-shaped refusal). One dead machine must not poison a fleet answer.
- Per-server state lives in `startServer` (metrics `Registry`, asset cache, dedup ledgers, collector map, TTL caches, stream counters). Do not move shared mutable state back to module scope.

## Documentation

Remove redundancy and unnecessary qualifiers. Preserve constraints, invariants, requirements, prohibitions, exceptions, paths, commands, references and decisions; keep machine-readable directives and functional code unchanged; combine rules only when meaning, scope and precedence stay exact; lose no actionable detail.

## Maintenance

Recurring review: this file's checkable claims (paths, symbols, commands, caps, auth/cache invariants) — re-verify against the tree each pass; `bun run check` must stay green.
