# sortie-manager

Browser cockpit for sortie. A Bun server (`src/`, entry `src/server.ts`) calls sortie through `sortieJSON` (`sortie -o json`) and direct `sortie ssh` spawns, and bundles the page (`web/`). `CLAUDE.md` is a symlink to this file: edit `AGENTS.md` only.

## Security

- Bind `127.0.0.1` only (`BIND_HOST`, `src/config.ts`). Never widen it.
- `denied(req, acts)` (`src/server.ts`) guards the routes. It always checks the Host against the allowlist and requires the session cookie, which ends after 7 days (`SESSION_MAX_MS`, also the cookie's `Max-Age`). It refuses a foreign Origin and a cross-site stamp (`Sec-Fetch-Site: cross-site` or `same-site`). With `acts` (all `/ws/*`, and `/api/*` with a method other than GET and HEAD) a missing Origin is refused too. The page routes (`/`, chunks, fonts, `/xterm.css`, `/novnc/`) take GET and HEAD only and call `denied(req, false)`. These are the exceptions. Never widen them:
  - `GET` and `POST /login` check the Host, `POST` also the Origin. `POST` sets the cookie instead of requiring it, and refuses after 10 failures in 60 s (`LOGIN_MAX_FAILURES`, `LOGIN_WINDOW_MS`). Once the session is over, the right token gets the 401 of a wrong one: only a restart gives a fresh token.
  - `GET /metrics` without a cookie checks the Host and answers `selfMetrics()` only: read-only counts of this process (`Registry`, `src/registry.ts`), no SSH. With the cookie, and without a foreign Origin or cross-site stamp, it adds `fleetMetrics()`.
  - `GET` and `HEAD /healthz` check the Host and answer `ok`. They tell that the process lives, start no SSH, and are counted under the route `/healthz`.
  - `POST /api/otlp/v1/traces` checks the Host and the ingest bearer (`SORTIE_MANAGER_OTLP_TOKEN`), never the session cookie. While none is set it answers 404. A foreign Origin or cross-site stamp is refused before the attempt counts. After 10 failures in 60 s (`OTLP_MAX_FAILURES`, `OTLP_WINDOW_MS`) every bearer gets the 401 of a bad one. The bearer allows sending traces, never reading or controlling the cockpit.
  - Unmatched paths call `denied(req, method !== GET && method !== HEAD)` before they answer 404: `/api/*` at the `/api/` branch, the rest at the end of `fetch`. A route that answers earlier must call `denied()` itself.
- Remote and log text is redacted for display. Never parse it back as data, redacted or not.
- A spawn gets `childEnv(...)` as its environment, a terminal `sessionEnv(...)` (`src/childenv.ts`), never the raw `process.env`. Both strip `SORTIE_MANAGER_*` in every spelling that `foldedManagerKey` knows, so the OTLP bearer reaches neither a `sortie` shim nor `/proc/<pid>/environ`. `scrubOtlpEnv(process.env)` at the start (`startServer` and `main`) is defense in depth, not the mechanism.
- The token of a start (`/login#<token>`) opens shells on the whole fleet. Never log it, share it, or expose the port beyond loopback.
- A changed route or control updates `docs/THREAT_MODEL.md` in the same change. `SECURITY.md` states only what the code backs.
- Only these values may be spliced into a remote shell script, each checked before that:
  - The session id (`SESSION_ID`, `requireSessionId`), in `probeScript`, `nomadFetch`, `notOtherSessions` and `scriptRunLog` (`src/probes.ts`, checked in `probeScript`), `journalScript` and `otherSessionsRun` (`src/gauntlet.ts`), `scrapeScript` (`src/metrics.ts`, which also holds `otherSessionsRun`), `componentsScript`, `paseoProbe`, `readArtifacts` and `termArgv` (the last two test `SESSION_ID` themselves). The `Collector` constructor checks it too, though there it is only an argv element.
  - The commit id of the terminal's `show` (`COMMIT_ID`, tested in `termArgv`).
  - `pid` and `started` of `POST /api/sessions/<id>/kill`, checked in `src/server.ts`: `pid` is an integer from 2 to 4194304 (`PID_MAX`). `started`, the start time in `/proc`, is a non-negative safe integer or absent, and without it the kill goes by the pid alone.
  - `intervalS` in `collectorScript`: a safe integer from 1, also checked in `stallMsFor` and `Collector`.
  - `sock`, which the machine reports (`TAILSCALE_STATUS`, `src/probes.ts`): an absolute path that passed the pattern, or empty, and always quoted as `${sock:+--socket="$sock"}`.
  - `port` of the VNC server, which the machine reports (`DESKTOP_SCRIPT`, `src/desktop.ts`): tested in the script as a number, or as hex from `/proc/net/tcp`.
- Everything else in a remote script is a module constant. The script is passed as one argv element, an artifact path over stdin as JSON. The browser sends specs and kinds, and the server builds the argv (`launchArgv`, `termArgv`): never accept an argv from the browser.
- Never spawn or buffer without a bound. Every spawn uses `GROUP_SPAWN` (its own process group). One-shot spawns (`sortieJSON`, `sshProbe`) read through `collectOutput`, which caps the output and kills the group at the timeout. `sshProbe` also queues (`SSH_PARALLEL`, `SSH_MAX_WAITING`) and refuses when the queue is full. Streams (collector, terminal, desktop) cap their own buffers, at most 256 at a time (`STREAMING_MAX`, `src/server.ts`). A Paseo forward is a detached `sortie port` process, not a stream: at most 16 (`PaseoTunnels`).

## Gates

- Before every commit run `bun run check` and `bun run validate`. `make verify` runs `make check`, `make validate` and `make sbom`, as CI does. Never weaken a gate to pass it, and never loosen a strict flag (`skipLibCheck` stays `false`): fix the code.
  - `check`: `bun check --no-script` (strict types), `bun test`, `bun audit` with an explicit registry, `bash -n` on `scripts/demo-sortie`, `tests/fixtures/fake-sortie` and `tests/browser/sortie`, `ast.parse` of `tests/browser/run.py`, and `shellcheck` on the three scripts. Without `shellcheck` it prints `SKIP`; CI installs 0.10.0 and blocks on it.
  - `validate`: `bun lint --no-script --max-warnings=0`, with the rules in `bunfig.toml` (`[lint.rules]`).
  - CI (`.github/workflows/ci.yml`): `make install` (`MAKE_INSTALL_FROZEN_ONLY=1`), `make check`, `make validate` and `make sbom` on `ubuntu-24.04` and `macos-26`. A red gate blocks the merge.
- A commit that touches `src/` or `web/` also touches `[Unreleased]` in `CHANGELOG.md`. `tests/release.test.ts` checks the commits from HEAD back to the last one that did.
- [docs/provenance.md](docs/provenance.md) is append-only: one row for each change to a deliverable, in the form its header gives.
- Release only after a green `make verify`, with `[Unreleased]` empty at the tag (`tests/release.test.ts`; steps in `CONTRIBUTING.md`, Releasing).
- One test file: `make test-one FILE=<file>`, also as `tests/text`, `text`, `text.test` or `text.test.ts`. A name that fits several files is refused with the matches. `TEST_ARGS=-t <regex>` picks tests in it. All tests: `make test`. Types: `make typecheck`. The shell scripts: `make shellcheck`. Chromium: `make test-browser` (`tests/browser/run.py` under the pinned `uv`).
- `make fmt FILE=<file>` runs `bun fmt --no-script` on that file. Without one it refuses, as the tree is not kept in that format. `make sbom` writes `sbom.cdx.json`, which is not tracked.
- `make` refuses a Bun other than `.bun-version` (`check-bun`). `check-deps` stops `build`, `check`, `test`, `verify`, `typecheck`, `validate`, `run`, `demo`, `test-browser` and `sbom` without `node_modules` and names `make install`. `check-tools` stops `check`, `test` and `verify` and names the missing one of `python3`, `curl`, `openssl`, `bash` and `git`. The scripts in `package.json` repeat these checks, so a bare `bun run check` cannot run on another Bun. `test-one` and `shellcheck` there call `make`, the one home of the `FILE=` forms. `check` there repeats `SHELL_SCRIPTS`, and `tests/release.test.ts` compares the two.
- `tests/fixtures/fake-sortie` stands in for sortie in the tests.

## Layout

`web/` never imports `src/`: what both need is a leaf in the root. Import a symbol from the module that owns it, never through a neighbor (`tests/module-boundaries.test.ts`). A module called a leaf is small on purpose, so that a low-level module, a script or a test does not load a large one for it: do not merge it into its user, and import nothing large there.

### Root, shared by `src/` and `web/`

- `codepoint.ts`: `codepoint()`, the order of strings by code point. Never `localeCompare`.
- `defined.ts`: `defined()` asserts that a value is there.
- `duration.ts`: `duration()`, a span as its two largest units, `n/a` for a missing one.
- `grapheme.ts`: `graphemeSegmenter`, `null` where the browser has none. For `web/` only: `src/text.ts` has its own.
- `instant.ts`: `parseInstantMs`, strict, and `DATE_MAX_MS`.
- `invisible.ts`: `hasInvisible` finds controls, lone surrogates and invisible format characters.
- `launchlimits.ts`: `LaunchLimits`, `MAX_TTL_SECONDS`, and `NO_ARGS_PROFILES`, the built-in profiles without arguments, as in the latest sortie.
- `machinestate.ts`: what the state of a machine in `sortie ls` allows: `isGone` (no machine is left to reach), `isUp` (a poll may read it).
- `pct.ts`: `pctOf`, a percentage clamped to 0 to 100, `null` for a missing operand, and the bounds of trouble, `DISK_FULL_PCT` and `MEMORY_PRESSURE_PCT`, for the alerts and every bar.
- `trend.ts`: the spans of a run's rate over time (`TREND_SPANS`, `TREND_SPAN_S`) and `sumTrends` over machines.

### `src/`, the server

- `agent-telemetry.ts`: counts of OTLP traces (`AgentTraces`, `AgentTelemetry`), and the parser of the posts.
- `argv.ts`: `expandSeparator` and `rawArgv` put back the `--` that Bun drops, `suggestedFlag` names the flag a typo meant. A leaf for the entry and the scripts.
- `artifacts.ts`: `readArtifacts` lists, previews and downloads the artifacts of a session over SSH.
- `assets.ts`: `assetResponse` serves the built files, each kind under its cache rule (`IMMUTABLE_CC`, `FONT_CC`, `REVALIDATE_CC`).
- `childenv.ts`: `childEnv`, `sessionEnv` (the same, with a fixed `TERM`), `scrubOtlpEnv`, and `foldedManagerKey` over `foldedKey`, which `loadConfig` uses too. A leaf.
- `cli.ts`: the command line of the entry: `parseCliArgs`, `CliParse`, `CLI_HELP`, `packageVersion`, `readyFields`, `installGlobalErrorCapture`, and the offline modes `--backup-history` and `--verify-history`. Tests load it without the server.
- `clock.ts`: clocks a test can replace (`wallClock`, `monoClock`, `bootClock`), and `ageOf`, `pastMs` and `durationMsOf`, for which a clock set back gives age 0, never a negative one. A leaf: `sortie.ts`, `collector.ts` and `copies.ts` take it and their slice of the settings (`SortieConfig`, `CollectorConfig`), never `config.ts`.
- `collector.ts`: `Collector`, one telemetry stream over `sortie ssh` for each watched machine, shared by all who watch it.
- `components.ts`: `componentsScript` checks or updates gauntlet and microagent.
- `concurrency.ts`: `bounded()` runs a number of tasks, a few at a time.
- `config.ts`: `loadConfig` reads the `SORTIE_MANAGER_*` settings. An unknown one stops the start. Must not import `log.ts`.
- `copies.ts`: `launchCopy` runs one detached copy of a launch through `sortieJSON`, with `copyCount` and `detachedArgv`. `Provisioning` calls it once per copy.
- `desktop.ts`: `DESKTOP_SCRIPT` joins `sortie ssh` to the VNC port for `/ws/desktop`, through `/dev/tcp` of bash, else through `python3` or `python`, found by `command -v`. Also the files `/novnc/` may serve (`NOVNC_MODULE`) and the filter of a view-only desktop (`viewOnlyFilter`).
- `desktopws.ts`: `wsDesktopSend` sends to a WebSocket with backpressure. `termStall` ends a terminal whose reader takes nothing for `TERM_STALL_MS`.
- `embedded.ts`: the page and static files inside the compiled binary (`IS_EMBEDDED`, `EMBEDDED_VERSION`, `loadEmbeddedAssets`), in one zstd-19 pack that is the same for the same input (`packEmbeddedAssets`, `unpackEmbeddedPack`). `scripts/compile.ts` replaces the stubs in its text.
- `errno.ts`: `errnoCode` of a filesystem error. A leaf.
- `error.ts`: `errMessage` of a caught value. A leaf.
- `frames.ts`: `splitFrames` and `Sections`, for script output in parts from `@@name` to `@@end`.
- `gauntlet.ts`: `journalScript`, the figures of a run (`RunStats`) and of the fleet (`FleetStats`), for `GET /api/gauntlet`.
- `history.ts`: the optional metric history in SQLite (`MetricHistory`, `historyConfig`, `parseHistoryQuery`). `verifyHistoryFile` proves a backup without writing to it.
- `httpbody.ts`: `parseBody` (JSON up to `MAX_BODY_BYTES`), `cookieOf` (the last cookie of a name), `dim` (a terminal size up to `MAX_DIM`). Tests load it without the server. Must not import `launch.ts` or `log.ts`.
- `idempotency.ts`: `DedupLedger`, with `validIdempotencyKey` and `idempotencyKey`: a retried launch, update or action joins the first one instead of running again.
- `launch-budget.ts`: `LocalLaunchBudget.reserve` holds launches to `SORTIE_MANAGER_MAX_MACHINES`. Its caller, `reserveLaunch` in the server, passes the number.
- `launch.ts`: `launchArgv` turns the launch form into the argv of `sortie run`, and holds the lifetime to `SORTIE_MANAGER_MAX_TTL_SECONDS`. `--name`, `--label` and `--rendezvous` (`tailcat`, `ntfy`, `gitref`, and only for grok `tailnet` and `boot`) need a sortie whose schema lists them. `/api/doctor` shares `PROVIDER_NAME` and `validateHost`. Must not import a builder of remote scripts.
- `launcherror.ts`: `LaunchError`, a refusal with a message for the user. A leaf.
- `log-search.ts`: `LogSearch` and `logQuery` over the last log lines, redacted. Its `fold` and the one of the machine list in `web/app.ts` stay in step.
- `log.ts`: `logLine` writes a line of fields to stderr (`debug`, `info`, `warn`, `error`), `logUnhandled` an error that nobody caught.
- `loginpage.ts`: the sign-in page (`LOGIN_PAGE`) and the page for a refused visit to `/` (`refusedPage`). Looks only: auth and CSP stay in the server.
- `logtypes.ts`: `LogField`, `LogLevel`, `LogEntry`. A leaf that keeps the log modules free of a cycle.
- `metrics.ts`: `scrapeScript` reads gauntlet's Prometheus page over `sortie ssh`; `addPage`, `render` and `counterSum` merge the pages of the fleet, `ratePerS` gives the live token rate.
- `nomad.ts`: the managed Nomad catalog (`readNomad`, `nomad`, `nomadLog`).
- `page.ts`: `buildPage` bundles `web/` into a `BuiltPage`.
- `paseo.ts`: `paseoProbe` finds the Paseo daemon of a machine (`parsePaseoProbe`, `parsePaseoAgents`), `PaseoTunnels` holds the forwards to loopback, `validPort`.
- `pid.ts`: `PID_MAX`, for the kill route and the process list. A leaf.
- `probes.ts`: the probe script of each profile (`probeScript`) and its card (`parseProbe`).
- `profiles.ts`: custom profiles, one `.sh` file each. A deleted or replaced script goes to `.trash/`, which keeps the newest 32 of each profile.
- `promlabel.ts`: `escLabel` escapes a Prometheus label. A leaf for both metric pages.
- `provisioning.ts`: `Provisioning`, the queue of detached launches behind `POST /api/launch` (`submit`, `list`, `cancel`, `PROVISION_RUNTIME_MS`), and the slot of a launch on `/ws/launch` (`terminalSlot`).
- `redact.ts`: `redact` and `redactDeep` for remote, log and label text. Shorten such text with `redactedTail` or `redactedHead`, never cut it first. A leaf: the log and metric modules must not load `probes.ts`.
- `registry.ts`: the series of this process (`sortie_manager_*`). `log.ts` and `sortie.ts` must not import it.
- `requestctx.ts`: the context of a request (`runInRequest`, `enterRequest`, `currentRequestId`, `currentRegistry`, `ridField`) and of work outside one (`bindProcessContext`, `clearProcessContext`). The only module that uses `AsyncLocalStorage`: others call `snapshotRequestContext`. A leaf that knows the registry as `SortieCounter`.
- `requestid.ts`: `requestId` and `withRequestId`, for `x-request-id`. A leaf.
- `route.ts`: `routeOf`, the closed set of route labels for metrics and logs.
- `server.ts`: the entry: auth, `/login`, `/api/*`, `/ws/stats`, `/ws/term`, `/ws/launch`, `/ws/desktop`, `/metrics`, `/healthz`, `/novnc/`. It preloads the chunks of the first page at low priority and knows each by a text that only it holds, such as `Needs attention`: change such a text in both places (`tests/server.test.ts`).
- `session.ts`: `SESSION_ID` and `requireSessionId`, the form of a session id. A leaf.
- `sortie.ts`: `sortieJSON` and `SortieResult`, the error line (`parseSortieError`), the schema (`parseSchema`), and what the page gets of a preflight or launch (`cleanDoctorReport`, `cleanLaunchResult`).
- `spawn.ts`: `GROUP_SPAWN`, `collectOutput`, `killGroup`, `drainStderr`, `releaseReader`, `cancelReader`, `endStdin`, `STDERR_KEEP`.
- `stats.ts`: `collectorScript`, the parsers of `/proc` and `df` (`parseInfo`, `parseSample`), and `toMetrics` with the rates.
- `termargv.ts`: `termArgv`, the argv of each kind of terminal.
- `text.ts`: use it for every cut of remote or user text, so that no character is split: `tailChars` and `headChars` count UTF-16 units, `headGraphemes` characters, `truncateUtf8` and `utf8ByteLengthCapped` bytes, `lastLines` lines. Also `hasLoneSurrogate` and `replaceLoneSurrogates`.
- `timeline.ts`: `timelineItems`, the life of a machine as sortie tells it.
- `timers.ts`: `CollectTimers`, `REAL_TIMERS`, `MAX_TIMER_MS`, `everyMs`, the timers a test can replace. A leaf: a deadline outside `spawn.ts` does not import that module.

### `scripts/`

- `compile.ts`: `make build`, the single binary `dist/sortie-manager` (Bun 1.5 AOT: `aot: true`, `trim`, `disallowCodeGenerationFromStrings: "strict"`), with the page, fonts, `xterm.css` and noVNC inside.
- `demo-sortie`: stands in for sortie in `make demo`.
- `sbom.ts`: `make sbom`, a CycloneDX inventory from `bun.lock` (`Bun.JSONC.parse`).

### `web/`, the first load

`app.ts` imports these statically, within the limits of `tests/assets.test.ts`. Everything else is a type or a chunk.

- `app.ts`: the entry. No chunk imports it back. It owns the list of script profiles (`readCustoms`) and a `hideWall()` that works before the wall is loaded.
- `alerts.ts`: changes between two polls, notices, notifications, the tab's title, and `troubles`.
- `bytes.ts`: `formatBytes`, `formatCount`.
- `dashboard.ts`: figures and order of the fleet (`breakdown`, `compareCreated`) and the lamps (`LAMP_ORDER`, `LAMP_NAME`).
- `disclosure.ts`: a folded `<details>` that stays as the user left it.
- `dom.ts`: `el`, `natural`, `meter`, `share`, the focus kept over a rebuild, and `adoptStyles`.
- `rows.ts`: what a row of the machine list says, and what the line above says for all.
- `time.ts`: hands on `parseInstantMs`, and owns `ServerClock` and `when`, the one way the page writes a time.
- `timers.ts`: `BrowserTimers`, `REAL_BROWSER_TIMERS`, `everyMs`, `withDeadline`. A poll awaits `released` before it rebuilds a list, or a pressed button loses its click.
- `viz/model.ts`: `COLORS`, `ScopeView`, `scopeHeaderInset`, and `canvasScale` and `watchScale` for every canvas, the history's too.
- `index.html`: the list, the map, the machine, the notices (`#toasts`) and the terminals (`.dock`) are all children of `.deck`.

### `web/`, loaded later

`app.ts` loads these with `import()`, or one of them imports another.

- `artifacts.ts`: the artifacts of a session.
- `bulk.ts`: `runBulk`, an action on many machines.
- `desktop.ts`: a desktop through noVNC.
- `dialog.ts`: what the dialogs share: `mountDialog`, `ask`, `stateBar`, `lamp`, `bindDialogKey`.
- `distro.ts`: the marks of operating systems.
- `doctor.ts`: **Preflight**.
- `history.ts`: the metric history. It imports no renderer.
- `insights.ts`: the start page.
- `instrument.ts`: state bars, time axis, figures, `sparkline` and `calling`, for the start page, the machine page, the workload views, the map and the history. Never for the entry.
- `lanes.ts`: places the machines on the map and holds their buttons.
- `launch.ts`: the launch form. `launch-presets.ts` is its row of presets, `presets.ts` the stored list and its checks.
- `machine.ts`: the page of one machine.
- `mean.ts`: `meanStep`, a running mean that cannot overflow.
- `nomad.ts`: the Nomad panel.
- `operations.ts`: log search and timeline.
- `panes.ts`: the dividers between the panels. It writes the height of the terminals to `--dock`.
- `paseo.ts`: the Paseo forward of a machine.
- `profile-views.ts`: the workload views. `stopSampling` ends their polls.
- `profiles.ts`: `mountProfiles`, the dialog of script profiles.
- `provisioning.ts`: the dialog of the launch queue.
- `queue.ts`: `QueueWatch` reads the queue while a copy is pending, for the count on its button, the notice and the result line.
- `resources.ts`: **Resources**, and `sampleMachine`, one reading of a machine, for the workload views too.
- `telemetry.ts`: the instruments of a machine. `app.ts` loads it with the machine page, never through the start page or the map.
- `term.ts`: `Dock`, the terminals.
- `viz/flow.ts`: what the map draws: `layout`, `picture`, `pickMachine`, `TopologyView`.
- `viz/trace.ts`: what the charts draw.
- `viz/gpu.ts`: the renderer of Full graphics, three.js.
- `viz/potato.ts`: the renderer of Plain graphics, Canvas 2D. In Full it paints first (`mountPotato` in the entry) and stays if the other fails.
- `wall.ts`: the desktops on the start page.
- `win2k.ts`: lazy loader for the optional Windows 2000 theme (`win2k.css` and vendored `win2k/`).

### `web/`, types and styles

- `types.ts`: the answers of the server: `Item`, `Card`, `Run`.
- `gauntlet.ts`: `RunStats` and `FleetStats`, copied from the server. Keep both in step (`tests/wire-types.test.ts`).
- `agent-telemetry.ts`: the answer about traces, a copy too.
- `css.d.ts`, `novnc.d.ts`: types of what ships none.
- `style.css`: the first load, with `index.html`.
- `shell.css`, `branches.css`, `insights.css`, `machine.css`, `history.css`, `panels.css` (dialogs and terminals), `desktop.css`, `win2k.css` (scoped to `[data-theme="win2k"]`): attached by their modules through `adoptStyles`. A sheet stays on the page, so every rule names its area (`tests/ux.test.ts`).
- `win2k/`: vendored `win2kcss` 0.10.1 stylesheets (`win2k.min.css`, `native.min.css`, MIT `LICENSE`), bundled only into the lazy `win2k.ts` chunk.
- `xterm.css`, `fonts/`: copies of the pinned packages, compared byte for byte in `tests/release.test.ts`.

## Invariants

- Missing telemetry is `null` from end to end (`parseSample` and `toMetrics` in `src/stats.ts`) and `n/a` on screen (`const na` in `web/app.ts`, `web/machine.ts` and `web/telemetry.ts`). Never turn it into zero.
- A visual change lands in both renderers: `TopologyView` and `ScopeView` are implemented by `createGpuTopology` and `createGpuScope` in `web/viz/gpu.ts`, and by `PotatoTopology` and `PotatoScope` in `web/viz/potato.ts`.
- Remote paths follow sortie's layout under `~/.sortie/<id>/`: `run.log` and `exit-code` (`scriptRunLog`), `profile.pid` (`src/paseo.ts`, `src/probes.ts`), `nomad-tls/` (`nomadFetch`), `bin/` (`componentsScript`), `env` (`src/metrics.ts`, `src/gauntlet.ts`), and `.gauntlet.lock` in the checkout (`src/gauntlet.ts`). Search for `~/.sortie/` before you assume one.
- Remote scripts are POSIX `sh`: the login shell can be dash, BusyBox or on musl, so no `pipefail` and no flags that only GNU tools have (examples: `collectorScript`, `scrapeScript`). A script that tries what a tool can do looks for a row of data in its output and never trusts the exit status alone (`pslist` in `src/probes.ts`, `df` in `collectorScript`). `df` on BSD and macOS puts a long device name on a line of its own, which `src/stats.ts` joins again.
- A failed probe is an answer for the caller and never stays in the cache. In `src/server.ts`, `journal` and `scrape` drop every failure (`ttlCached`, with `"error" in r` and `!r.ok`), `lsCached` only a failed spawn (`!r.ok && r.kind === "spawn"`). `sshProbe` never rejects: a full queue is a failed probe too. One dead machine must not poison the answer for the fleet.
- The state of a server lives in `startServer`: the `Registry`, the asset cache, the dedup ledgers, the collectors, the TTL caches, the stream counters. Never move shared mutable state to module scope.

## Documentation

For every change of a document: be concise and exact, and cut repetition and needless qualifiers. Merge rules only if meaning, scope and precedence stay exact. Keep every intent, constraint, invariant, prohibition, exception, verification step, path, command, reference, status and decision. Add no assumptions. Leave machine-readable directives and behavior as they are.

## Maintenance

This is the only rule file that every task loads, and its caps, auth exceptions and gate commands go stale. `prompt-review` owns a recurring review of it, which is not set up here. Each pass checks every path, symbol, cap (256 streams, 16 Paseo tunnels, the pid range), route, auth exception and gate command against `src/`, `web/`, `scripts/`, `package.json`, `Makefile` and `.github/workflows/ci.yml`, confirms that every module of `src/` and `web/` is in Layout and that `CLAUDE.md` still links here, and keeps `bun run check` green.
