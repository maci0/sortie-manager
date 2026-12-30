# sortie-manager

Browser cockpit for sortie. Bun server (`src/`, entry `src/server.ts`) calls `sortieJSON` (`sortie -o json`) and `sortie ssh`, and bundles `web/`. `CLAUDE.md` symlinks here: edit `AGENTS.md` only.

## Security

- Bind `127.0.0.1` only (`BIND_HOST`, `src/config.ts`). Never widen.
- `denied(req, acts)` (`src/server.ts`) checks `Host` allowlist, 7-day session cookie (`SESSION_MAX_MS`, `Max-Age`), and refuses foreign `Origin` or `Sec-Fetch-Site: cross-site`/`same-site` (with `acts`: `/ws/*` and non-GET/HEAD `/api/*` also refuse missing `Origin`). Page routes (`/`, `/flight`, chunks, fonts, `/xterm.css`, `/novnc/`) allow GET/HEAD via `denied(req, false)`. Exceptions (never widen):
  - `GET`/`POST /login`: checks `Host`; `POST` checks `Origin`, mints cookie, throttles 10 failures/60 s (`LOGIN_MAX_FAILURES`/`LOGIN_WINDOW_MS`); expired sessions return 401 until restart.
  - `GET /metrics`: unauth checks `Host` and returns `selfMetrics()` only (`src/registry.ts`, no SSH); clean cookie adds `fleetMetrics()`.
  - `GET`/`HEAD /healthz`: checks `Host`, returns `ok`, no SSH, counted under `/healthz`.
  - `POST /api/otlp/v1/traces`: checks `Host` + `SORTIE_MANAGER_OTLP_TOKEN` (never cookie; 404 when unset); foreign Origin/cross-site refused pre-count; 10 failures/60 s (`OTLP_MAX_FAILURES`/`OTLP_WINDOW_MS`) → 401 all; trace ingest only.
  - Unmatched paths call `denied(req, method !== GET && method !== HEAD)` before 404; early-returning routes call `denied()` themselves.
- Redact remote/log text for display; never re-parse as data.
- Pass `childEnv(...)` / `sessionEnv(...)` (`src/childenv.ts`), never raw `process.env`; both strip all `foldedManagerKey` `SORTIE_MANAGER_*` spellings (`scrubOtlpEnv` at startup is defense in depth).
- Never log, share, or expose `/login#<token>` beyond loopback. Update `docs/THREAT_MODEL.md` in same change as route/control edits; `SECURITY.md` states only code-backed claims.
- **Only pre-validated values spliced into remote scripts:** `SESSION_ID`/`requireSessionId` (`probeScript`, `nomadFetch`, `notOtherSessions`, `scriptRunLog`, `journalScript`, `otherSessionsRun`, `scrapeScript`, `componentsScript`, `paseoProbe`, `readArtifacts`, `termArgv`, `Collector`); `COMMIT_ID` (`termArgv`); `pid` (`2..4194304`, `PID_MAX`) & optional non-negative safe int `started` (`POST /api/sessions/<id>/kill`); `intervalS` (safe int >=1 in `collectorScript`/`stallMsFor`/`Collector`); validated quoted `sock` (`TAILSCALE_STATUS`); in-script numeric/hex VNC `port` (`DESKTOP_SCRIPT`). All other script text is constant; artifact paths pass over stdin JSON; server builds argv (`launchArgv`, `termArgv`)—never accept argv from browser.
- Bound all spawns/buffers: `GROUP_SPAWN`, `collectOutput`, `sshProbe` (`SSH_PARALLEL`, `SSH_MAX_WAITING`), max 256 streams (`STREAMING_MAX`), max 16 Paseo forwards (`PaseoTunnels`).

## Gates

- Run `bun run check` and `bun run validate` before every commit (`make verify` = `check` + `validate` + `sbom`, matching `ci.yml` on `ubuntu-24.04` with `MAKE_INSTALL_FROZEN_ONLY=1`; `macos.yml` runs them on `macos-26` for `main`, tags and Mac build changes, and nothing waits for it). Never weaken gates or `skipLibCheck: false`.
  - `check`: `bun check --no-script`, `bun test`, `bun audit`, `bash -n` + `shellcheck` (0.10.0 in CI, `SKIP` locally if missing) on `scripts/demo-sortie`, `tests/fixtures/fake-sortie`, `tests/browser/sortie`, `ast.parse` on `tests/browser/run.py`.
  - `validate`: `bun lint --no-script --max-warnings=0` (`bunfig.toml`).
- `src/`/`web/` commits must update `[Unreleased]` in `CHANGELOG.md` (`tests/release.test.ts`). `docs/provenance.md` is append-only (1 row/change). Release only on green `make verify` with empty `[Unreleased]` at tag (`CONTRIBUTING.md`).
- Single test: `make test-one FILE=<file> [TEST_ARGS="-t <re>"]`; full: `make test`; types: `make typecheck`; shell: `make shellcheck`; E2E: `make test-browser`; format 1 file: `make fmt FILE=<file>`; SBOM: `make sbom` → `sbom.cdx.json`. `make` and `package.json` enforce `.bun-version`, `node_modules`, and `python3`/`curl`/`openssl`/`bash`/`git`. Tests mock `sortie` via `tests/fixtures/fake-sortie`.

## Layout

`web/` never imports `src/`; shared leaves live at root. Import from owner, never re-export via neighbor (`tests/module-boundaries.test.ts`); never merge a leaf into its caller or import heavy modules into a leaf. No chunk imports `app.ts`. Use `codepoint()` (never `localeCompare`), `snapshotRequestContext` for context capture, and `when` (`web/time.ts`) as the sole UI time formatter. `instrument.ts` loads on machine pick, `telemetry.ts` on machine pick, `history.ts` on History open.

- **Root:** `codepoint.ts` (`codepoint`), `defined.ts`, `duration.ts`, `grapheme.ts` (`web/` only), `instant.ts` (`parseInstantMs`, `DATE_MAX_MS`), `invisible.ts` (`hasInvisible`), `launchlimits.ts` (`LaunchLimits`, `MAX_TTL_SECONDS`, `NO_ARGS_PROFILES`), `machinestate.ts` (`isGone`, `isUp`), `pct.ts` (`pctOf`, `DISK_FULL_PCT`, `MEMORY_PRESSURE_PCT`), `trend.ts` (`TREND_SPANS`, `TREND_SPAN_S`, `sumTrends`).
- **`src/`:** `agent-telemetry.ts` (OTLP), `argv.ts` (leaf), `artifacts.ts`, `assets.ts` (`IMMUTABLE_CC`/`FONT_CC`/`REVALIDATE_CC`), `childenv.ts` (leaf), `cli.ts` (server-free CLI), `clock.ts` (leaf clocks/spans), `collector.ts`, `components.ts`, `concurrency.ts` (`bounded`), `config.ts` (no `log.ts`), `copies.ts`, `desktop.ts` (`DESKTOP_SCRIPT`/`NOVNC_MODULE`/`viewOnlyFilter`), `desktopws.ts`, `embedded.ts` (zstd-19 pack), `errno.ts` (leaf), `error.ts` (leaf), `frames.ts`, `gauntlet.ts`, `history.ts` (SQLite), `httpbody.ts` (no `launch.ts`/`log.ts`), `idempotency.ts` (`DedupLedger`), `launch-budget.ts`, `launch.ts` (no script builders), `launcherror.ts` (leaf), `log-search.ts` (`fold` matches `web/app.ts`), `log.ts`, `loginpage.ts`, `logtypes.ts` (leaf), `metrics.ts`, `nomad.ts`, `page.ts`, `paseo.ts`, `pid.ts` (leaf `PID_MAX`), `probes.ts`, `profiles.ts` (`.trash/` keeps 32), `promlabel.ts` (leaf), `provisioning.ts`, `redact.ts` (leaf, redact before truncate), `registry.ts` (not imported by `log.ts`/`sortie.ts`), `requestctx.ts` (sole `AsyncLocalStorage`), `requestid.ts` (leaf), `route.ts`, `server.ts` (entry; preloads chunks by unique markers e.g. `Needs attention`), `session.ts` (leaf), `sortie.ts`, `spawn.ts`, `stats.ts`, `termargv.ts`, `text.ts`, `timeline.ts`, `timers.ts` (leaf).
- **`scripts/`:** `compile.ts` (AOT `dist/sortie-manager`; `--target=bun-darwin-arm64` cross-compiles without AOT), `macho.ts` (Mach-O signature check), `demo-sortie`, `flight.ts` (WASM cockpit), `sbom.ts`.
- **`web/` first load:** `app.ts` (entry, `readCustoms`, `hideWall`), `alerts.ts`, `bytes.ts`, `dashboard.ts`, `disclosure.ts`, `dom.ts`, `rows.ts`, `time.ts`, `timers.ts`, `viz/model.ts`, `index.html`, `style.css`.
- **`web/` lazy:** `artifacts.ts`, `bulk.ts`, `desktop.ts`, `dialog.ts`, `distro.ts`, `doctor.ts`, `history.ts`, `insights.ts`, `instrument.ts`, `lanes.ts`, `launch.ts`, `launch-presets.ts`, `presets.ts`, `machine.ts`, `mean.ts`, `nomad.ts`, `operations.ts`, `palette.ts` (triggers page controls only), `panes.ts` (`--dock`, `--bar`), `paseo.ts`, `profile-views.ts`, `profiles.ts`, `provisioning.ts`, `queue.ts`, `resources.ts`, `telemetry.ts`, `term.ts`, `viz/{flow,trace,gpu,potato}.ts`, `wall.ts`, `win2k.ts`.
- **`web/` types & styles:** `types.ts`, `gauntlet.ts` (`tests/wire-types.test.ts`), `agent-telemetry.ts`, `css.d.ts`, `novnc.d.ts`; lazy adopted scoped sheets `shell.css`, `branches.css`, `insights.css`, `machine.css`, `history.css`, `panels.css`, `desktop.css`, `win2k.css` (`[data-theme="win2k"]`, `tests/ux.test.ts`), vendored `win2k/` (`win2kcss` 0.15.0), byte-exact `xterm.css`/`fonts/`.

## Invariants

- Missing telemetry stays `null` → `n/a` (never 0). Visual changes land in both `web/viz/gpu.ts` and `web/viz/potato.ts`.
- Remote paths follow `~/.sortie/<id>/{run.log,exit-code,profile.pid,nomad-tls/,bin/,env}` and `.gauntlet.lock`; search `~/.sortie/` before assuming.
- Remote scripts are POSIX `sh` (no `pipefail`/GNU-only flags); verify data rows not exit code alone; `src/stats.ts` rejoins wrapped `df` lines.
- Failed probes never cache (`ttlCached`: `"error" in r` / `!r.ok`; `lsCached`: `!r.ok && r.kind === "spawn"`); `sshProbe` never rejects; dead machines never poison fleet.
- All server state lives in `startServer`; zero shared mutable module state.

## Documentation & comments

On affected docs/comments only: maximize information density without altering semantic meaning, functional code, machine-readable/tooling directives, normative rules (`MUST`/`SHOULD`/`MAY`), constraints, invariants, paths, or commands. Leave unchanged if already concise or equivalence is uncertain.

## Maintenance

Verify caps (256 streams, 16 Paseo tunnels, PID range), routes, auth exceptions, gates, module Layout, `CLAUDE.md` symlink, and `bun run check` against `src/`, `web/`, `scripts/`, `package.json`, `Makefile`, `.github/workflows/ci.yml`.
