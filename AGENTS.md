# sortie-manager

Browser cockpit for sortie. Bun server (`src/`, entry `src/server.ts`) calls sortie via `sortieJSON` (`sortie -o json`) and direct `sortie ssh` spawns, and bundles `web/`. `CLAUDE.md` symlinks here: edit `AGENTS.md` only.

## Security

- Bind `127.0.0.1` only (`BIND_HOST`, `src/config.ts`). Never widen.
- `denied(req, acts)` (`src/server.ts`) guards routes: checks `Host` allowlist, requires the session cookie (expires after 7 days: `SESSION_MAX_MS`, cookie `Max-Age`), and refuses foreign `Origin` or `Sec-Fetch-Site: cross-site` / `same-site`. With `acts` (all `/ws/*`, and `/api/*` outside GET/HEAD), missing `Origin` is also refused. Page routes (`/`, `/flight`, chunks, fonts, `/xterm.css`, `/novnc/`) allow GET/HEAD only via `denied(req, false)`. Exceptions (never widen):
  - `GET`/`POST /login`: checks `Host`; `POST` also checks `Origin`, sets the cookie instead of requiring it, and throttles after 10 failures in 60 s (`LOGIN_MAX_FAILURES`, `LOGIN_WINDOW_MS`). After session expiry, even the valid token gets 401; only a restart issues a fresh token.
  - `GET /metrics`: without a cookie, checks `Host` and returns `selfMetrics()` only (read-only `Registry` counts in `src/registry.ts`, no SSH). With the cookie and no foreign `Origin` or cross-site stamp, adds `fleetMetrics()`.
  - `GET`/`HEAD /healthz`: checks `Host`, returns `ok`, starts no SSH, counted under `/healthz`.
  - `POST /api/otlp/v1/traces`: checks `Host` and ingest bearer (`SORTIE_MANAGER_OTLP_TOKEN`), never the session cookie. Returns 404 when unset. Foreign `Origin` or cross-site stamp is refused before counting an attempt. After 10 failures in 60 s (`OTLP_MAX_FAILURES`, `OTLP_WINDOW_MS`), every bearer gets 401. Bearer permits trace ingestion only, never reading or controlling the cockpit.
  - Unmatched paths call `denied(req, method !== GET && method !== HEAD)` before returning 404 (`/api/*` in the `/api/` branch; all others at the end of `fetch`). Early-returning routes must call `denied()` themselves.
- Redact remote and log text for display. Never parse it back as data, redacted or not.
- Pass `childEnv(...)` to spawns and `sessionEnv(...)` to terminals (`src/childenv.ts`), never raw `process.env`. Both strip `SORTIE_MANAGER_*` in every `foldedManagerKey` spelling so the OTLP bearer reaches neither a `sortie` shim nor `/proc/<pid>/environ`. `scrubOtlpEnv(process.env)` at startup (`startServer`, `main`) is defense in depth, not the primary mechanism.
- Startup token (`/login#<token>`) opens shells across the fleet. Never log, share, or expose the port beyond loopback.
- Any route or control change updates `docs/THREAT_MODEL.md` in the same change. `SECURITY.md` states only what the code backs.
- Only these pre-validated values may be spliced into a remote shell script:
  - Session id (`SESSION_ID`, `requireSessionId`): in `probeScript`, `nomadFetch`, `notOtherSessions`, `scriptRunLog` (`src/probes.ts`, checked in `probeScript`), `journalScript`, `otherSessionsRun` (`src/gauntlet.ts`), `scrapeScript` (`src/metrics.ts`, also holds `otherSessionsRun`), `componentsScript`, `paseoProbe`, `readArtifacts`, and `termArgv` (last two test `SESSION_ID` directly). `Collector` constructor also validates it (used as argv only).
  - Terminal `show` commit id (`COMMIT_ID`, checked in `termArgv`).
  - `pid` and `started` for `POST /api/sessions/<id>/kill` (checked in `src/server.ts`): `pid` is an integer in `2..4194304` (`PID_MAX`); `started` (`/proc` start time) is a non-negative safe integer or absent (absent kills by `pid` alone).
  - `intervalS` in `collectorScript`: safe integer >= 1 (also checked in `stallMsFor` and `Collector`).
  - `sock` reported by the machine (`TAILSCALE_STATUS`, `src/probes.ts`): validated absolute path or empty, always quoted `${sock:+--socket="$sock"}`.
  - VNC `port` reported by the machine (`DESKTOP_SCRIPT`, `src/desktop.ts`): validated in-script as numeric or hex from `/proc/net/tcp`.
- All other remote script text is a module constant. Scripts pass as one argv element; artifact paths pass over stdin as JSON. The browser sends specs/kinds and the server builds argv (`launchArgv`, `termArgv`): never accept argv from the browser.
- Bound all spawns and buffers. Every spawn uses `GROUP_SPAWN` (own process group). One-shot spawns (`sortieJSON`, `sshProbe`) use `collectOutput` (caps output, kills group on timeout). `sshProbe` queues (`SSH_PARALLEL`, `SSH_MAX_WAITING`) and refuses when full. Streams (collector, terminal, desktop) cap buffers and total at most 256 concurrent (`STREAMING_MAX`, `src/server.ts`). Paseo forwards are detached `sortie port` processes, not streams: max 16 (`PaseoTunnels`).

## Gates

- Run `bun run check` and `bun run validate` before every commit. `make verify` runs `make check`, `make validate`, and `make sbom` (matching CI). Never weaken a gate or loosen a strict flag (`skipLibCheck` stays `false`): fix the code.
  - `check`: `bun check --no-script` (strict types), `bun test`, `bun audit` (explicit registry), `bash -n` on `scripts/demo-sortie`, `tests/fixtures/fake-sortie`, `tests/browser/sortie`, `ast.parse` on `tests/browser/run.py`, and `shellcheck` on those three scripts (prints `SKIP` locally if missing; CI installs 0.10.0 and blocks).
  - `validate`: `bun lint --no-script --max-warnings=0` (`bunfig.toml` `[lint.rules]`).
  - CI (`.github/workflows/ci.yml`): `make install` (`MAKE_INSTALL_FROZEN_ONLY=1`), `make check`, `make validate`, `make sbom` on `ubuntu-24.04` and `macos-26`. Red gates block merge.
- Any commit touching `src/` or `web/` must also update `[Unreleased]` in `CHANGELOG.md` (verified from `HEAD` back to the last changelog commit by `tests/release.test.ts`).
- [docs/provenance.md](docs/provenance.md) is append-only: one row per deliverable change in its header format.
- Release only after green `make verify` with `[Unreleased]` empty at the tag (`tests/release.test.ts`; steps in `CONTRIBUTING.md`, Releasing).
- Single test file: `make test-one FILE=<file>` (accepts `tests/text`, `text`, `text.test`, `text.test.ts`; ambiguous names fail with matches; filter tests with `TEST_ARGS=-t <regex>`). Full suite: `make test`. Types: `make typecheck`. Shell scripts: `make shellcheck`. Chromium E2E: `make test-browser` (`tests/browser/run.py` under pinned `uv`).
- `make fmt FILE=<file>` runs `bun fmt --no-script` on one file (refuses without `FILE`, as the tree is not kept formatted). `make sbom` writes untracked `sbom.cdx.json`.
- `make` enforces `.bun-version` (`check-bun`). `check-deps` blocks `build`, `check`, `test`, `verify`, `typecheck`, `validate`, `run`, `demo`, `test-browser`, `sbom` without `node_modules` and points to `make install`. `check-tools` blocks `check`, `test`, `verify` if any of `python3`, `curl`, `openssl`, `bash`, `git` is missing. `package.json` scripts mirror these guards so bare `bun run check` enforces them too; `test-one` and `shellcheck` delegate to `make` (single owner of `FILE=` forms); `check` repeats `SHELL_SCRIPTS` (cross-checked in `tests/release.test.ts`).
- `tests/fixtures/fake-sortie` mocks `sortie` in tests.

## Layout

`web/` never imports `src/`; shared code lives in root leaf modules. Import each symbol from its owner, never re-exported via a neighbor (`tests/module-boundaries.test.ts`). Leaf modules stay small so low-level code, scripts, and tests avoid heavy graphs: never merge a leaf into its caller or import heavy modules into it.

### Root (shared by `src/` and `web/`)

- `codepoint.ts`: `codepoint()` code-point string ordering (never `localeCompare`).
- `defined.ts`: `defined()` non-null/defined assertion.
- `duration.ts`: `duration()` formats spans as two largest units (`n/a` when missing).
- `grapheme.ts`: `graphemeSegmenter` (`null` if unsupported); `web/` only (`src/text.ts` owns its own).
- `instant.ts`: strict `parseInstantMs`, `DATE_MAX_MS`.
- `invisible.ts`: `hasInvisible` detects control chars, lone surrogates, and invisible format chars.
- `launchlimits.ts`: `LaunchLimits`, `MAX_TTL_SECONDS`, `NO_ARGS_PROFILES` (built-in no-arg profiles matching latest sortie).
- `machinestate.ts`: `sortie ls` state predicates: `isGone` (unreachable), `isUp` (pollable).
- `pct.ts`: `pctOf` (0–100 clamped, `null` on missing operand) and alert/bar thresholds `DISK_FULL_PCT`, `MEMORY_PRESSURE_PCT`.
- `trend.ts`: run-rate spans (`TREND_SPANS`, `TREND_SPAN_S`) and `sumTrends`.

### `src/` (server)

- `agent-telemetry.ts`: OTLP trace counts (`AgentTraces`, `AgentTelemetry`) and request parser.
- `argv.ts`: `expandSeparator`, `rawArgv` (restores `--` Bun drops), `suggestedFlag`. Leaf for entry and scripts.
- `artifacts.ts`: `readArtifacts` lists, previews, downloads session artifacts over SSH.
- `assets.ts`: `assetResponse` serves built assets with cache policies (`IMMUTABLE_CC`, `FONT_CC`, `REVALIDATE_CC`).
- `childenv.ts`: `childEnv`, `sessionEnv` (adds fixed `TERM`), `scrubOtlpEnv`, `foldedManagerKey` over `foldedKey` (shared with `loadConfig`). Leaf.
- `cli.ts`: CLI parsing/helpers (`parseCliArgs`, `CliParse`, `CLI_HELP`, `packageVersion`, `readyFields`, `installGlobalErrorCapture`, `--backup-history`, `--verify-history`). Loadable without server.
- `clock.ts`: injectable clocks (`wallClock`, `monoClock`, `bootClock`) and non-negative `ageOf`, `pastMs`, `durationMsOf` (clock rollback yields 0). Leaf: `sortie.ts`, `collector.ts`, `copies.ts` accept clock + config slice (`SortieConfig`, `CollectorConfig`), never `config.ts`.
- `collector.ts`: `Collector` shares one `sortie ssh` telemetry stream per watched machine across viewers.
- `components.ts`: `componentsScript` checks/updates gauntlet and microagent.
- `concurrency.ts`: `bounded()` bounded-concurrency task runner.
- `config.ts`: `loadConfig` parses `SORTIE_MANAGER_*` (aborts on unknown keys). Must not import `log.ts`.
- `copies.ts`: `launchCopy` runs one detached launch via `sortieJSON` (`copyCount`, `detachedArgv`), invoked per copy by `Provisioning`.
- `desktop.ts`: `DESKTOP_SCRIPT` bridges `sortie ssh` to VNC for `/ws/desktop` (bash `/dev/tcp`, fallback `python3`/`python` via `command -v`), `/novnc/` allowlist (`NOVNC_MODULE`), and `viewOnlyFilter`.
- `desktopws.ts`: `wsDesktopSend` (backpressured WS send) and `termStall` (kills terminal idle for `TERM_STALL_MS`).
- `embedded.ts`: compiled-binary asset loader (`IS_EMBEDDED`, `EMBEDDED_VERSION`, `loadEmbeddedAssets`) using deterministic zstd-19 pack (`packEmbeddedAssets`, `unpackEmbeddedPack`); `scripts/compile.ts` patches stubs.
- `errno.ts`: `errnoCode` from filesystem errors. Leaf.
- `error.ts`: `errMessage` from caught values. Leaf.
- `frames.ts`: `splitFrames`, `Sections` for `@@name`..`@@end` framed script output.
- `gauntlet.ts`: `journalScript`, `RunStats`, `FleetStats` for `GET /api/gauntlet`.
- `history.ts`: optional SQLite metric history (`MetricHistory`, `historyConfig`, `parseHistoryQuery`, read-only `verifyHistoryFile`).
- `httpbody.ts`: `parseBody` (JSON <= `MAX_BODY_BYTES`), `cookieOf` (last cookie of name), `dim` (terminal size <= `MAX_DIM`). Loadable without server; must not import `launch.ts` or `log.ts`.
- `idempotency.ts`: `DedupLedger`, `validIdempotencyKey`, `idempotencyKey` deduplicate retried launches, updates, and actions.
- `launch-budget.ts`: `LocalLaunchBudget.reserve` enforces `SORTIE_MANAGER_MAX_MACHINES` (passed by `reserveLaunch` in `server.ts`).
- `launch.ts`: `launchArgv` converts launch spec to `sortie run` argv and caps lifetime at `SORTIE_MANAGER_MAX_TTL_SECONDS`. `--name`, `--label`, `--rendezvous` (`tailcat`, `ntfy`, `gitref`; grok also `tailnet`, `boot`) require schema support. Shares `PROVIDER_NAME`, `validateHost` with `/api/doctor`. Must not import remote script builders.
- `launcherror.ts`: `LaunchError` user-facing refusal. Leaf.
- `log-search.ts`: `LogSearch`, `logQuery` over recent redacted logs; its `fold` must match `web/app.ts`.
- `log.ts`: `logLine` (stderr JSON lines: `debug`, `info`, `warn`, `error`), `logUnhandled`.
- `loginpage.ts`: `LOGIN_PAGE` and `refusedPage` markup/style only (auth and CSP stay in `server.ts`).
- `logtypes.ts`: `LogField`, `LogLevel`, `LogEntry`. Cycle-breaking leaf.
- `metrics.ts`: `scrapeScript` scrapes gauntlet Prometheus over `sortie ssh`; `addPage`, `render`, `counterSum` merge fleet pages; `ratePerS` computes live token rate.
- `nomad.ts`: managed/external Nomad catalog (`readNomad`, `nomad`, `nomadLog`).
- `page.ts`: `buildPage` bundles `web/` into `BuiltPage`.
- `paseo.ts`: `paseoProbe` locates machine Paseo daemon (`parsePaseoProbe`, `parsePaseoAgents`), `PaseoTunnels` manages loopback forwards, `validPort`.
- `pid.ts`: `PID_MAX` for kill route and process list. Leaf.
- `probes.ts`: per-profile `probeScript` and `parseProbe`.
- `profiles.ts`: custom `.sh` profiles; replaced/deleted files move to `.trash/` (keeps newest 32 per name).
- `promlabel.ts`: `escLabel` Prometheus label escaping. Leaf for both metric pages.
- `provisioning.ts`: `Provisioning` detached-launch queue (`submit`, `list`, `cancel`, `PROVISION_RUNTIME_MS`) for `POST /api/launch` and `/ws/launch` (`terminalSlot`).
- `redact.ts`: `redact`, `redactDeep` for remote/log/label text. Truncate only via `redactedTail`/`redactedHead` (never cut before redacting). Leaf: log/metric modules must not load `probes.ts`.
- `registry.ts`: process metrics (`sortie_manager_*`). `log.ts` and `sortie.ts` must not import it.
- `requestctx.ts`: request context (`runInRequest`, `enterRequest`, `currentRequestId`, `currentRegistry`, `ridField`) and background context (`bindProcessContext`, `clearProcessContext`). Sole `AsyncLocalStorage` owner; callers use `snapshotRequestContext`. Leaf referencing registry as `SortieCounter`.
- `requestid.ts`: `requestId`, `withRequestId` (`x-request-id`). Leaf.
- `route.ts`: `routeOf` closed route label set for metrics and logs.
- `server.ts`: entry point (auth, `/login`, `/flight`, `/api/*`, `/ws/stats`, `/ws/term`, `/ws/launch`, `/ws/desktop`, `/metrics`, `/healthz`, `/novnc/`). Preloads first-page chunks at low priority by unique marker strings (e.g. `Needs attention`); update markers in both places (`tests/server.test.ts`).
- `session.ts`: `SESSION_ID`, `requireSessionId`. Leaf.
- `sortie.ts`: `sortieJSON`, `SortieResult`, `parseSortieError`, `parseSchema`, `cleanDoctorReport`, `cleanLaunchResult`.
- `spawn.ts`: `GROUP_SPAWN`, `collectOutput`, `killGroup`, `drainStderr`, `releaseReader`, `cancelReader`, `endStdin`, `STDERR_KEEP`.
- `stats.ts`: `collectorScript`, `/proc` and `df` parsers (`parseInfo`, `parseSample`), `toMetrics`.
- `termargv.ts`: `termArgv` builds argv per terminal kind.
- `text.ts`: safe text slicing (never split characters): `tailChars`/`headChars` (UTF-16), `headGraphemes` (graphemes), `truncateUtf8`/`utf8ByteLengthCapped` (bytes), `lastLines`, `hasLoneSurrogate`, `replaceLoneSurrogates`.
- `timeline.ts`: `timelineItems` session history events.
- `timers.ts`: `CollectTimers`, `REAL_TIMERS`, `MAX_TIMER_MS`, `everyMs` injectable timers. Leaf so non-spawn deadlines avoid `spawn.ts`.

### `scripts/`

- `compile.ts`: `make build` single binary `dist/sortie-manager` (Bun 1.5 AOT: `aot: true`, `trim`, `disallowCodeGenerationFromStrings: "strict"`) embedding page, fonts, `xterm.css`, noVNC, and `flight/dist/`.
- `demo-sortie`: synthetic `sortie` for `make demo`.
- `flight.ts`: builds experimental Rust/egui WASM cockpit (`flight/`) into `flight/dist/` (`--quick` for dev, default release LTO + `wasm-opt`).
- `sbom.ts`: `make sbom` CycloneDX inventory from `bun.lock` (`Bun.JSONC.parse`).

### `web/` (first load)

Statically imported by `app.ts` within `tests/assets.test.ts` size budgets; all other modules are types or lazy chunks.

- `app.ts`: entry (no chunk imports it). Owns custom profile list (`readCustoms`) and pre-load `hideWall()`.
- `alerts.ts`: poll diffs, toasts, notifications, tab title, `troubles`.
- `bytes.ts`: `formatBytes`, `formatCount`.
- `dashboard.ts`: fleet summary/sort (`breakdown`, `compareCreated`) and lamps (`LAMP_ORDER`, `LAMP_NAME`).
- `disclosure.ts`: state-persisting `<details>`.
- `dom.ts`: `el`, `natural`, `meter`, `share`, focus preservation over rebuilds, `adoptStyles`.
- `rows.ts`: machine list row text and shared header line.
- `time.ts`: re-exports `parseInstantMs`; owns `ServerClock` and `when` (sole UI time formatter).
- `timers.ts`: `BrowserTimers`, `REAL_BROWSER_TIMERS`, `everyMs`, `withDeadline`. Polls await `released` before rebuilding lists so pressed buttons keep clicks.
- `viz/model.ts`: `COLORS`, `ScopeView`, `scopeHeaderInset`, `canvasScale`, `watchScale` (shared with history).
- `index.html`: `.deck` directly contains list, map, machine pane, `#toasts`, and `.dock`.

### `web/` (lazy chunks)

Loaded via `import()` from `app.ts` or each other.

- `artifacts.ts`: session artifacts dialog.
- `bulk.ts`: `runBulk` multi-machine actions.
- `desktop.ts`: noVNC desktop tab.
- `dialog.ts`: shared dialog helpers (`mountDialog`, `ask`, `stateBar`, `lamp`, `bindDialogKey`).
- `distro.ts`: OS icons.
- `doctor.ts`: **Preflight** dialog.
- `history.ts`: metric history dialog (imports no renderer).
- `insights.ts`: start page.
- `instrument.ts`: state bars, time axis, figures, `outcomes`, `sparkline`, `calling` (start page, machine, workloads, map, history; never entry).
- `lanes.ts`: map machine layout buttons/roving focus.
- `launch.ts`: launch form; `launch-presets.ts` preset bar; `presets.ts` storage/validation.
- `machine.ts`: single-machine view.
- `mean.ts`: `meanStep` overflow-safe running mean.
- `nomad.ts`: Nomad dialog.
- `operations.ts`: log search and job timeline.
- `palette.ts`: command palette (`Ctrl+K`, `#open-palette`); `find` ranks machines, their actions, and page controls. Runs a command by pressing the page's own control, never by calling the API.
- `panes.ts`: panel splitters; writes terminal height to `--dock` and the width of the machine page's scroll bar to `--bar`.
- `paseo.ts`: Paseo forward controls.
- `profile-views.ts`: workload views; `stopSampling` halts polls.
- `profiles.ts`: `mountProfiles` script profile editor.
- `provisioning.ts`: launch queue dialog.
- `queue.ts`: `QueueWatch` polls queue while copies are pending (badge count, toast, status line).
- `resources.ts`: **Resources** dialog and `sampleMachine` (shared with workload views).
- `telemetry.ts`: machine instruments (loaded with machine view by `app.ts`, never via start page or map).
- `term.ts`: `Dock` terminal tabs.
- `viz/flow.ts`: map geometry/drawing data (`layout`, `picture`, `pickMachine`, `TopologyView`).
- `viz/trace.ts`: scope chart drawing.
- `viz/gpu.ts`: Full graphics renderer (three.js).
- `viz/potato.ts`: Plain graphics renderer (Canvas 2D); paints first in Full (`mountPotato` in entry) and serves as fallback.
- `wall.ts`: start-page desktop preview wall.
- `win2k.ts`: lazy Windows 2000 theme loader (`win2k.css` + vendored `win2k/`).

### `web/` (types and styles)

- `types.ts`: server response types (`Item`, `Card`, `Run`).
- `gauntlet.ts`: `RunStats`, `FleetStats` mirrored from server (checked by `tests/wire-types.test.ts`).
- `agent-telemetry.ts`: trace response types mirrored from server.
- `css.d.ts`, `novnc.d.ts`: ambient module declarations.
- `style.css`: first-load stylesheet (with `index.html`).
- `shell.css`, `branches.css`, `insights.css`, `machine.css`, `history.css`, `panels.css` (dialogs/terminals), `desktop.css`, `win2k.css` (scoped `[data-theme="win2k"]`): adopted via `adoptStyles`. Sheets persist, so every rule must scope to its area (`tests/ux.test.ts`).
- `win2k/`: vendored `win2kcss` 0.15.0 (`win2k-core.min.css`, `displays.min.css`, `native.min.css`, MIT `LICENSE`), bundled only in lazy `win2k.ts`.
- `xterm.css`, `fonts/`: byte-for-byte copies of pinned packages (`tests/release.test.ts`).

## Invariants

- Missing telemetry stays `null` end-to-end (`parseSample`, `toMetrics` in `src/stats.ts`) and renders `n/a` (`const na` in `web/app.ts`, `web/machine.ts`, `web/telemetry.ts`). Never convert to zero.
- Visual changes land in both renderers: `TopologyView`/`ScopeView` in `web/viz/gpu.ts` (`createGpuTopology`, `createGpuScope`) and `web/viz/potato.ts` (`PotatoTopology`, `PotatoScope`).
- Remote paths follow sortie's `~/.sortie/<id>/` layout: `run.log`/`exit-code` (`scriptRunLog`), `profile.pid` (`src/paseo.ts`, `src/probes.ts`), `nomad-tls/` (`nomadFetch`), `bin/` (`componentsScript`), `env` (`src/metrics.ts`, `src/gauntlet.ts`), and checkout `.gauntlet.lock` (`src/gauntlet.ts`). Search `~/.sortie/` before assuming a path.
- Remote scripts are POSIX `sh` (targets include dash, BusyBox, musl): no `pipefail`, no GNU-only flags (see `collectorScript`, `scrapeScript`). Probe scripts verify a data row rather than trusting exit status alone (`pslist` in `src/probes.ts`, `df` in `collectorScript`). `src/stats.ts` rejoins BSD/macOS wrapped `df` lines.
- Failed probes return to callers and are never cached: in `src/server.ts`, `journal`/`scrape` drop all failures (`ttlCached`: `"error" in r` and `!r.ok`); `lsCached` drops failed spawns (`!r.ok && r.kind === "spawn"`). `sshProbe` never rejects (full queue is a failed probe). One dead machine must not poison fleet responses.
- All server state lives in `startServer` (`Registry`, asset cache, dedup ledgers, collectors, TTL caches, stream counters). Never put shared mutable state at module scope.

## Documentation and comments

Before completing any task that adds or modifies Markdown files or code comments, evaluate all affected documentation, comments, and relevant cross-file dependencies against these rules (do not run repository-wide reviews for unrelated files):

- Maximize information density: remove redundancy, filler, unnecessary qualifiers, and verbose phrasing; consolidate overlapping statements without altering meaning, scope, applicability, or precedence.
- Preserve exact semantic meaning, intent, technical precision, normative distinctions (`MUST`/`SHOULD`/`MAY`), constraints, invariants, prohibitions, exceptions, verification steps, conditions, ordering, dependencies, paths, commands, references, statuses, and decisions.
- Never alter functional code, machine-readable directives, annotations, or tooling-sensitive comments, and never introduce assumptions or weaken requirements.
- Prioritize semantic accuracy, completeness, and clarity over brevity; leave text unchanged if already concise or if semantic equivalence is uncertain.

## Maintenance

This is the only rule file loaded by every task; caps, auth exceptions, and gate commands can drift. `prompt-review` owns its recurring audit (not enabled here). Each review verifies every path, symbol, cap (256 streams, 16 Paseo tunnels, pid range), route, auth exception, and gate command against `src/`, `web/`, `scripts/`, `package.json`, `Makefile`, and `.github/workflows/ci.yml`, checks that all `src/` and `web/` modules appear in Layout, verifies the `CLAUDE.md` symlink, and keeps `bun run check` green.
