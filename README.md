<p align="center"><img src="docs/assets/brand/banner.svg" width="1280" alt="Sortie Manager: every borrowed machine on one page"></p>

# sortie-manager

A browser cockpit for [sortie](https://github.com/maci0/sortie), the command line tool that starts remote machines and runs jobs on them over SSH. Manage every borrowed machine from one page: watch its kernel live, attach, launch, update or release it.

![The fleet in the browser: machine list, map and the telemetry of one machine](docs/full.png)

*One of six machines selected: the list on the left, the map above, live telemetry below. To try it without a machine of your own, run `make install` and `make demo` in a checkout.*

sortie-manager runs locally and calls the `sortie` CLI with server-built arguments. It reads fleet state with `sortie -o json` and streams Linux telemetry over one `sortie ssh` connection per watched machine.

## Run it

With `sortie` installed, `sortie manager` installs the latest published release, starts it and opens your browser. From a checkout:

```sh
make install
make run
```

Needs `bun` 1.5.0 ([bun](https://bun.sh); `packageManager` in package.json, `.tool-versions` for mise/asdf, `make install` refuses any other version) and `sortie` on `PATH`. The server host is Linux or macOS (POSIX process groups, POSIX `sh` scripts); Windows is not supported. Watched machines are Linux (`/proc` telemetry). `make install` checks the Bun version, then runs `bun install --frozen-lockfile` only: a mismatch fails naming the deliberate lock regen (CI sets `MAKE_INSTALL_FROZEN_ONLY=1`). `make run` is `bun start` after the same version check.

The server logs one JSON `ready` line on stderr (`sortie_version`, `profiles`, `bindHost`, `port`, `sortie`, `intervalS`, `profilesDir`, launch limits, history, Nomad and OTLP-ingest state; never any token) and prints the login link on stdout, where `sortie manager` reads it to open your browser:

```text
open http://127.0.0.1:7777/login#<token>
```

A terminal shows a short note around that line; a pipe gets the line alone.

Open the printed link. The token changes each start and is a bearer credential for the whole fleet: anyone who holds it can open a remote shell through the cockpit routes. The server therefore binds only 127.0.0.1, rejects other `Host` headers on every route, rejects other `Origin` headers on writes and WebSockets, and requires the session cookie on `/api`, `/ws` and `/novnc` (`/metrics` without the cookie serves only this process's own `sortie_manager_*` series, `Host` check only; the fleet page requires the cookie). See [SECURITY.md](SECURITY.md) and the [threat model](docs/THREAT_MODEL.md).

## What it does

### See the fleet

- **Start page.** With no selection, the page shows machines needing attention, the fleet's token rate now and over the last six hours, its fastest and slowest machine, how the fleet divides by profile, backend, repository, label and gauntlet version, and each session as a line from its start to now. Select a group to filter the fleet or a machine to open it.

![Fleet summary under the map](docs/summary.png)

*Nothing selected: totals, throughput and groups of the whole fleet.*

- **Fleet.** Each `sortie ls` row shows a state lamp, session name or repo, tok/s (machine state unless running), profile and age. Filter by state with count chips or search by name, label, repo, profile, backend, branch, gauntlet version, host or ID. Group by repo, backend, profile or state. Sort by age, name, state or tok/s. Press `/` to search and arrows to navigate. Select machines to pull work, check or apply updates, or release up to four at a time. The progress bar tracks completion. Cancel queued work or retry failed targets. [Fleet operations](docs/operations.md)
- **Fleet activity.** The Activity strip below the fleet list records lamp changes, arrivals and departures between `sortie ls` polls. It keeps the latest 200 events in memory, newest first. Expand the single line or click an entry to select its machine. A machine that fails, or goes from running to caution (finished or unknown), also raises a toast, and a browser notification once you tick Notify. The tab title counts failed machines.
- **Topology.** Each group of machines is a station with an airway that runs past its machines, and each machine climbs from it as high as its tok/s, on one scale for the whole map. The mark on the airway tells the state by shape and color, slices on a climb are reviews in flight, and the airway is as heavy as the throughput it still carries. Automatic groups a mixed fleet by workload and a single workload by backend; choose Workloads, Backends, Repositories, Health or Connections to pin a view. Every machine is drawn at any fleet size, with less text as they grow in number. Select one to open it; the arrow keys walk the map. In Full graphics, pulses on the selected route move at its measured network rate.

![200 machines grouped by repository, failures first](docs/fleet.png)

*200 machines, grouped by repository, failures first.*

- **Layout.** Toggle Machines and Topology independently in the header. Select a dashboard heading to fold a chart or table. Folding a workload table pauses sampling until you reopen it. On desktop, drag a divider or focus it and use the arrow keys. Sizes are saved in this browser. Double-click a divider or press Home to reset it. Press / to reopen Machines and search.
- **gauntlet totals.** Fleet totals use each running gauntlet's journal for tok/s, tokens, thinking share, reviews by outcome, in-flight reviews, lines changed when recorded, and tokens per agent. Per-machine figures appear in the fleet row, on the map and on the page of the machine. The page identifies the tok/s source. It uses gauntlet's Prometheus output-token counter sampled a minute apart when available, otherwise reviews finished in the last 10 minutes. The chart beside the total counts finished reviews in spans of 10 minutes over the last six hours; point at it, or focus it and use the arrow keys, to read one span. A gap is a time before any run started, or one that a cut journal no longer covers. Above 5000 review events, the page reports that only the newest 5000 count; a run whose env file sets `GAUNTLET_HOME` or `XDG_STATE_HOME` shows that instead of stats.
- **k0s paths.** The summary counts peer observations. The filter counts workers reporting each path. A worker can appear in several categories. Idle peers with a home DERP region do not count as active DERP paths. The plan under them shows how many peers were seen on each path.
- **Render farm.** Filter the worker table by frame reporting, probe availability or machine state. The summary always covers the full visible farm. Frame progress sorts by the fraction of each assigned range started. A worker reaching the final frame may still be rendering.
- **Workload readings.** A view has a column for each reading of its workload, such as kubelet health or benchmark results; on a narrow page each machine lists them by name. A disk turns red at 90% and memory amber at 10% memory pressure, the bounds of the alerts. Click a resource heading to sort high to low, low to high, then return to fleet order. Missing readings stay last. After two completed scans, mini charts show up to 24 scan averages from left to right. Hover for values. Gaps indicate missing data. Changing the machine group or leaving the view clears the series.

### Work on one machine

- **Machine telemetry.** Live CPU, memory, network, disk I/O and NVIDIA GPU charts show averages and observed duration. Readouts include CPU iowait and steal, per-core load, swap, disk busy time, packet errors and drops, OOM kills, PSI, load, context switches, TCP sockets, filesystems, busiest processes, interfaces, kernel and OS. Missing readings show `n/a`. Toasts report disconnects, disks at 90%, memory pressure at 10% and new OOM kills. [Machine telemetry](docs/telemetry.md)
- **Session tools.** Attach to the run, follow its log, open a shell in the session directory, or watch a launch in the terminal dock. Browse session artifacts, preview UTF-8 text, or download files. [Session tools](docs/session-tools.md)
- **Desktop.** Desktop opens the machine's graphical desktop in a dock tab, beside its terminals. The start page can show live, view-only previews of the desktops of up to eight running or finished machines (the ticked ones when any are ticked, else the fleet list as filtered and sorted); the server drops RFB input on those sockets (`viewOnly=1`), so a modified client still cannot send keys or pointer to a preview. Click one to open it. It uses the VNC server Grok VMs already run on loopback, carried over `sortie ssh`: no port is opened on the machine.
- **Processes.** The busiest processes by CPU over the last window, each with a button that ends it (SIGTERM, after a confirm).
- **Diffs and kernel log.** Click a commit in the gauntlet panel to read its diff from the machine before pulling; Kernel log follows `dmesg` in a tab.
- **Profile panels.** gauntlet: commits and uncommitted work on the machine, running agents, Pull work. k0s: kubelet health and processes. nomad: client health, servers, allocations. bench and geekbench: the result JSON. blender: render progress. Script profiles: exit status and run log.
- **Component updates.** Check or update gauntlet and microagent on a machine in a terminal, or on every ticked gauntlet machine that is not stopped or failed from the bulk bar; a running gauntlet loop hot-reloads the new binary at its next review boundary.
- **Agent telemetry.** The Gauntlet panel shows recent review spans, microagent runs and linked runs from a trusted OTLP/HTTP JSON exporter or relay. [Agent telemetry](docs/agents.md)
- **Paseo.** A running Paseo session shows the daemon version and agent counts when supported. Open a loopback forward with `sortie port`. [Session tools](docs/session-tools.md#paseo)
- **Clone.** Clone opens the launch form with the machine's checkout, backend, SSH host, profile and labels (without those of `sortie compose`). For a machine that runs a script you pick the script: `sortie` does not say which one it was.

### Launch and maintain

- **Launch.** A form over `sortie run --detach` with backend, profile, env file, image, session name, labels, rendezvous and arguments (one per line, trimmed, blank lines dropped); it can attach when the machine starts. Save the form, copy count and attach preference as a named preset. Queue up to 20 detached copies per submission. The manager runs up to four provisioning processes at a time across submissions and shows per-copy results. Cancel copies while they are queued. [Fleet provisioning](docs/fleet-provisioning.md)
- **Profiles.** Write and keep your own launch scripts. They launch as the positional `PROFILE` path to `sortie run`.
- **Nomad jobs.** Enable a private catalog to submit and stop jobs, inspect placement, map workers to Sortie sessions, read allocation CPU and RSS, and fetch bounded task logs. [Nomad setup](docs/nomad.md)
- **Preflight and prune.** `sortie doctor` for a backend, profile and checkout; `sortie prune`.

### Look back

- **Resources and history.** Sort a point-in-time fleet resource view by CPU, GPU, memory or filesystem usage. Enable SQLite history to compare machines and sampled workloads over time and route alerts with the browser closed. [Fleet resources](docs/fleet-provisioning.md), [Metric history](docs/metric-history.md)
- **Manager logs and job timeline.** Search recent redacted request logs by text, level or request ID. Open a machine's timeline to see its recent lifecycle events. [Logs and timeline](docs/log-search-and-timeline.md)

## Metrics and logs

Fleet metrics for Prometheus: `http://127.0.0.1:7777/metrics` merges every running gauntlet's metrics, labeled `machine` and `repo`, plus `sortie_manager_scrape_up` per machine and this server's own `sortie_manager_http_*` / `sortie_manager_ssh_*` / `sortie_manager_sortie_*` / `sortie_manager_streams_*` / `sortie_manager_page_failures_total` / `sortie_manager_logins_total{outcome}` series (route and status class, duration histograms, probe and sortie command kind and outcome, stream kind and outcome, in-flight/waiting/live counts, page-build and login-refusal failures, login attempts by outcome) plus `sortie_manager_process_uptime_seconds`. It also carries `sortie_manager_sortie_commands_total` / `sortie_manager_sortie_command_duration_seconds` (local `sortie -o json` calls by command and outcome, timeouts named), `sortie_manager_streams_total` (finished streaming spawns by kind and outcome), `sortie_manager_streams_live` (streaming spawns alive against the 256 cap) and `sortie_manager_streams_refused_total` (cap refusals by kind), `sortie_manager_otlp_spans_total{outcome="accepted|dropped|ignored|deduped"}` (OTLP spans by ingest outcome, `ignored` for gauntlet and microagent spans that are neither a review nor an agent run; an export that drops spans warns `OTLP spans dropped` with counts) and `sortie_manager_telemetry_alerts_total{kind}` (history telemetry alerts emitted, by kind) and `sortie_manager_unhandled_total{kind}` (fatal unhandled rejections and exceptions captured by the global handlers, by kind).

```yaml
scrape_configs:
  - job_name: sortie
    static_configs: [{ targets: ["127.0.0.1:7777"] }]
```

The authenticated page also exports `sortie_manager_machine_info` for every session with the `machine`, `backend`, `profile` and `state` labels. Join `machine` to the OTLP resource attribute `sortie.session.id`.

No machine setup is required for Prometheus. Each gauntlet page is read over `sortie ssh` from gauntlet's loopback port: 9464, or the last `OTEL_EXPORTER_PROMETHEUS_PORT` in the run's env file. A machine's own `machine` or `repo` label becomes `exported_machine` or `exported_repo`; lines Prometheus would reject are dropped. Without the login cookie `/metrics` serves only this server's own `sortie_manager_*` series (no fleet data, no SSH fan-out), so point a local Prometheus at it for those; the fleet page requires the session cookie.

The manager labels trace ingestion as `/api/otlp/v1/traces` in its request metrics and access log, and logs bad-Host/bad-Origin/bad-bearer OTLP refusals as `request denied` beside that line. Cookie-free `GET /healthz` (Host check only) answers `ok` as a liveness probe (no sortie/SSH fan-out, tracked as route `/healthz`) for orchestrators that must not false-negative on a dead fleet machine.

The server log is one JSON line per event on stderr (`request`, `ssh probe failed`, `sortie command failed`, `launch copy failed`, `telemetry stream ended`, `desktop stream ended`, `terminal stream ended`, `terminal exited nonzero`, `login refused`, …); every `/api`, `/metrics`, and `/healthz` reply carries `x-request-id` (echoed when the caller sends a bounded valid one, else minted), and the request's log lines (access, error and dependency failures alike) carry the same id, so a 5xx pivots to the `sortie`/`ssh` line that caused it.

A refused login logs a `login refused` warn with only that id and the reason (`throttled`, `malformed body`, `bad token`, `query token`, `expired session`), never the presented value; a successful login logs `login accepted` at info. A cached `ls` failure re-logs under each asking request's id with `cached: true`. A `sortie command failed` line names the command, its exit code and how long it took, so a 5xx spike pivots to the dependency that failed; repeated telemetry failures carry an incrementing `attempt`.

## Graphics

**Full** draws the map with real depth and the charts with three.js on WebGPU, falling back to WebGL2. Slices rise for a few seconds after new figures, and a pulse runs on the selected route while its machine reports telemetry; terminals use xterm's WebGL renderer. **Plain** (the `potato` renderer, `web/viz/potato.ts`) skips three.js, animation and the GPU: Canvas 2D drawn once per sample, xterm's DOM renderer, same shapes, palette and information. Full falls back to Plain if both GPU APIs fail to start or the GPU device is lost.

![The same machine in Plain graphics](docs/potato.png)

*Plain graphics: the same page without WebGPU, WebGL or animation.*

## Configuration

| Variable | Default | |
| --- | --- | --- |
| `SORTIE_MANAGER_PORT` | `7777` | port on 127.0.0.1 |
| `SORTIE_MANAGER_SORTIE` | `sortie` | sortie executable, a `PATH` name or absolute path |
| `SORTIE_MANAGER_INTERVAL` | `2` | seconds between telemetry samples, 1 to 60 |
| `SORTIE_MANAGER_PROFILES_DIR` | `$XDG_CONFIG_HOME/sortie-manager/profiles` | your launch scripts (existing non-directory stops startup) |
| `SORTIE_MANAGER_NOMAD` | disabled | absolute path to a private [Nomad job catalog](docs/nomad.md) |
| `SORTIE_MANAGER_OTLP_TOKEN` | disabled | 43–128 base64url characters for [trace ingestion](docs/agents.md) |
| `SORTIE_MANAGER_HISTORY` | disabled | absolute path to a private [SQLite history file](docs/metric-history.md); snapshot/restore in [recovery](docs/recovery.md) |
| `SORTIE_MANAGER_HISTORY_WATCH` | empty | comma-separated session IDs for background history collection, up to 16 |
| `SORTIE_MANAGER_ALERT_ROUTES` | `history` with history enabled | comma-separated `history` and `log` destinations |
| `SORTIE_MANAGER_MAX_MACHINES` | disabled | integer 1 to 10,000; [launch budget](docs/launch-budgets.md) ceiling on saved sessions plus reserved copies |
| `SORTIE_MANAGER_MAX_TTL_SECONDS` | disabled | integer 1 to 2,592,000; [default workload lifetime](docs/launch-budgets.md) for detached launches |
| `XDG_CONFIG_HOME` | `$HOME/.config` | relocates the default profiles dir above; sortie inherits it and reads `config.yaml` from `$XDG_CONFIG_HOME/sortie` |

`loadConfig` (`src/config.ts`) validates these variables and the optional Nomad catalog once before binding or spawning. Invalid values and unknown `SORTIE_MANAGER_*` names abort startup and identify the variable. Names are case-sensitive and exact, including whitespace, separators and invisible characters. Misspelled or retired keys (`SORTIE_MANAGER_PROT`/`SORTIE_MANAGER_SESSION_TOKEN`), case variants (`sortie_manager_port`), padded names (` SORTIE_MANAGER_PORT`) and separator variants (`SORTIE__MANAGER_PORT`, `SORTIE-MANAGER-PORT`) all fail, as do inexact `XDG_CONFIG_HOME`/`HOME` spellings (`xdg_config_home`, ` HOME`, `XDG__CONFIG__HOME`) with a value: both names relocate the default profiles dir, so a silent ignore would leave profiles at the homedir default the operator believed relocated. Values ignore surrounding whitespace and default when unset or empty, except `SORTIE_MANAGER_ALERT_ROUTES` and `SORTIE_MANAGER_HISTORY_WATCH`: with history enabled, a present but empty/whitespace-only/separators-only value selects no destination/no session and stops startup instead of defaulting (an absent value keeps the `history` route / no-watch default), and either variable present without `SORTIE_MANAGER_HISTORY` stops startup naming it, an explicitly empty value included, never read as unset. Only an unset `SORTIE_MANAGER_PROFILES_DIR` consults `XDG_CONFIG_HOME` (and `HOME` for the `$HOME/.config` fallback). The Nomad catalog likewise admits only `port`/`managed`/`token`/`jobs`/`tlsDir`/`tokenFile` at top level (a misspelled key stops startup rather than silently meaning plaintext/external), and a catalog with an inline `token` must be mode `0600`.

The `ready` log reports the effective bind host and port, sortie, interval, profiles dir, launch limits, history file/watch/routes, Nomad jobs with target port/TLS/token-auth state and whether OTLP ingest is on (`null` when an optional is off), never the session token, OTLP token or Nomad token. `SIGTERM`, `SIGINT` and `SIGHUP` (the terminal window was closed; ignored under `nohup`, and it does not arrive when `make run` is the window's own command, as in `xterm -e`: use `bun start` there) log `shutdown signal` and stop telemetry collectors, Paseo forwards and the listener without orphaning process groups. A launch in progress is told to end: sortie (0.33.1 or later) removes the machine it was starting, which can take up to two minutes after the manager has gone. An older one leaves it, with its deploy key. Further signals wait for that cleanup. The stall watchdog allows two `SORTIE_MANAGER_INTERVAL` intervals plus 30 s, at least 60 s, so even a 60 s interval cannot trip it alone.

Precedence: the real environment wins, then `.env.<NODE_ENV>.local`, `.env.local` (not read when `NODE_ENV` is `test`), `.env.<NODE_ENV>` and `.env`, where Bun takes `BUN_ENV`, else `NODE_ENV`, and reads anything but `production` or `test` as `development`, all from the working directory into `process.env` before the server starts; `.env` is git-ignored here. A `.env` left beside the checkout therefore sets these variables silently. Configuration loads once at startup and is never re-read: changing a variable or a Nomad catalog needs a restart to take effect, and the `ready` log line above reports the values actually in force. Check for a stray `.env*` when the port, sortie or profiles dir is not what you exported. Copy the commented template in `config.example` into your shell or a `.env` beside the checkout for the defaults. Protect `SORTIE_MANAGER_OTLP_TOKEN` as an ingest secret. The separate browser session token is minted per start. Custom profile scripts and the history database live only on this host; back them up off-host and restore per [recovery](docs/recovery.md).

## Status

Works with `sortie` 0.31.0 to 0.36.0 (`sortie run` schema with `dir`, `host`, `--ttl`, `--name`, `--label` and `--rendezvous`). Panels read sortie's remote layout (`~/.sortie/<id>/run.log`, `exit-code`, `bin/`, `env`), so a sortie that moves those breaks the profile panels, not the rest. Live tok/s and gauntlet Prometheus series require a gauntlet exporter on loopback. If it is unavailable, the page uses the journal rate and `/metrics` reports `sortie_manager_scrape_up 0` for that machine. Planned work is in [docs/features.md](docs/features.md).

## Develop

Install make and Bun 1.5.0, then `make install`. Tests also need `python3`, `curl`, `openssl`, `bash`, and `git` on `PATH` (`make check`/`test`/`verify` name all five through `check-tools`; without `python3` the desktop-fallback and JSON-depth suites fail naming the missing tool, without `openssl` the Nomad mTLS suite fails naming it, without `bash` the probe/journal/scrape sections die with a bare ENOENT, without `git` the changelog/tag guards in `tests/release.test.ts` SKIP green locally while CI runs them blocking, and every remaining premise skip (no `/proc`, root, missing `setsid` or `perl`) prints a `SKIP …` line to stderr saying what did not run and why). The Chromium suite (`make test-browser`, not part of `make verify`) also needs `uv` and a Chromium executable. See [docs/browser-e2e.md](docs/browser-e2e.md). Tests use a fake Sortie executable. Typechecking, linting and formatting use Bun 1.5's built-in tools (`bun check --no-script`, `bun lint --no-script --max-warnings=0` configured in `bunfig.toml`, and `bun fmt --no-script`).

```sh
make install       # bun install --frozen-lockfile only (a mismatch fails naming the deliberate lock regen)
make check         # bun check --no-script, bun test, bun audit, bash -n and shellcheck (when installed) on the shell scripts; CI runs pinned shellcheck 0.10.0 blocking
make verify        # make check + make validate + make sbom (everything CI runs)
make test-one FILE=tests/text.test.ts   # one test file; FILE=tests/text, FILE=text, FILE=text.test or FILE=text.test.ts also matches (pure suites run before make install; page-building suites refuse naming it; a bare `bun test` names it too via tests/preload.ts; a name matching several files refuses naming them, a no-match names itself; TEST_ARGS="-t <regex>" filters within the file; `bun run check`/`test` also name missing `python3`/`curl`/`openssl`/`bash`/`git`, every `bun run` gate refuses a non-pinned bun like `make`, and `bun run verify`/`demo`/`sbom`/`start`/`test-one`/`shellcheck` mirror the make targets)
make test          # all tests (needs make install first)
make demo          # serve an invented six-machine fleet (scripts/demo-sortie)
DEMO_FLEET_SIZE=200 make demo   # the same with 200 machines in mixed states
make build         # compile the single native binary to dist/sortie-manager
make validate      # lint application code, tests and scripts with bun lint --no-script --max-warnings=0
make clean         # remove generated sbom.cdx.json, dist/sortie-manager and .scratch gate/browser state (node_modules stays)
make help          # list every target
```

Layout and rules: [AGENTS.md](AGENTS.md). Decision ledger: [docs/provenance.md](docs/provenance.md). Release history and breaking changes: [CHANGELOG.md](CHANGELOG.md).
