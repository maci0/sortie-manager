# sortie-manager

Manage every borrowed [sortie](https://github.com/maci0/sortie) machine from one page. Watch its kernel live, attach, launch, update or release it.

![Full graphics: fleet, topology, live telemetry](docs/full.png)

sortie-manager runs locally and calls the `sortie` CLI with server-built arguments. It reads fleet state with `sortie -o json` and streams Linux telemetry over one `sortie ssh` connection per watched machine.

## Run it

Needs `bun` 1.4.5 ([bun](https://bun.sh); `packageManager` in package.json, `.tool-versions` for mise/asdf, `make install` refuses any other version) and `sortie` on `PATH`. The server host is Linux or macOS (POSIX process groups, POSIX `sh` scripts); Windows is not supported. Watched machines are Linux (`/proc` telemetry).

```sh
make install         # bun install --frozen-lockfile, after the version check
make run             # bun start, after the same version check
```

The server logs one JSON `ready` line on stderr (`sortie_version`, `profiles`, `port`, `sortie`, `intervalS`, `profilesDir`; never the token) and prints the login link on stdout:

```text
open http://127.0.0.1:7777/login#<token>
```

Open the printed link. The token changes each start and is a bearer credential for the whole fleet: anyone who holds it can open a remote shell. Every route can open a remote shell, so the server binds only 127.0.0.1, rejects other `Host` headers on every route, rejects other `Origin` headers on writes and WebSockets, and requires the session cookie on `/api`, `/ws` and `/novnc` (`/metrics` without the cookie serves only this process's own `sortie_manager_*` series, `Host` check only; the fleet page requires the cookie). See [SECURITY.md](SECURITY.md) and the [threat model](docs/THREAT_MODEL.md).

## What it does

- **Start page.** With no selection, the detail panel lists machines needing attention, the fastest gauntlet machines and the longest-running machines. Counts by backend, profile, repo and gauntlet version include bars split by state. Select a count to filter the fleet or a machine to open it.

  ![Fleet summary under the map](docs/summary.png)
- **Fleet.** Each `sortie ls` row shows a state lamp, session name or repo, tok/s (machine state unless running), profile and age. Filter by state with count chips or search by name, label, repo, profile, backend, branch, gauntlet version, host or ID. Group by repo, backend, profile or state. Sort by age, name, state or tok/s. Press `/` to search and arrows to navigate. Select machines to pull work, check or apply updates, or release up to four at a time. The progress bar tracks completion. Cancel queued work or retry failed targets. [Fleet operations](docs/operations.md)
- **Fleet activity.** The Activity strip below the fleet list records lamp changes, arrivals and departures between `sortie ls` polls. It keeps the latest 200 events in memory, newest first. Expand the single line or click an entry to select its machine. A machine that fails, or goes from running to caution (finished or unknown), also raises a toast, and a browser notification once you tick Notify. The tab title counts failed machines.
- **Topology.** A network diagram from this computer through each backend (and each SSH host) to its machines. Machines occupy labelled rows while they fit, then state-coloured dot grids per backend with names on hover. In full graphics, pulses on the selected route move at its measured network rate.

  ![200 machines grouped by repo, failures first](docs/fleet.png)
- **gauntlet totals.** Fleet totals use each running gauntlet's journal for tok/s, tokens, thinking share, reviews by outcome, in-flight reviews, lines changed when recorded, and tokens per agent. Per-machine figures appear in the fleet row, diagram and run card. The page identifies the tok/s source. It uses gauntlet's Prometheus output-token counter sampled a minute apart when available, otherwise reviews finished in the last 10 minutes. Above 5000 review events, the page reports that only the newest 5000 count; a run whose env file sets `GAUNTLET_HOME` or `XDG_STATE_HOME` shows that instead of stats.
- **Fleet metrics for Prometheus.** `http://127.0.0.1:7777/metrics` merges every running gauntlet's metrics, labelled `machine` and `repo`, plus `sortie_manager_scrape_up` per machine and this server's own `sortie_manager_http_*` / `sortie_manager_ssh_*` / `sortie_manager_sortie_*` / `sortie_manager_streams_*` / `sortie_manager_page_failures_total` / `sortie_manager_logins_total{outcome}` series (route and status class, duration histograms, probe and sortie command kind and outcome, stream kind and outcome, in-flight/waiting/live counts, page-build and login-refusal failures, login attempts by outcome) plus `sortie_manager_process_uptime_seconds`. It also carries `sortie_manager_sortie_commands_total` / `sortie_manager_sortie_command_duration_seconds` (local `sortie -o json` calls by command and outcome, timeouts named), `sortie_manager_streams_total` (finished streaming spawns by kind and outcome), `sortie_manager_streams_live` (streaming spawns alive against the 256 cap) and `sortie_manager_streams_refused_total` (cap refusals by kind). The authenticated page also exports `sortie_manager_machine_info` for every session with the `machine`, `backend`, `profile` and `state` labels. Join `machine` to the OTLP resource attribute `sortie.session.id`. The manager labels trace ingestion as `/api/otlp/v1/traces` in its request metrics and access log. No machine setup is required for Prometheus. Each gauntlet page is read over `sortie ssh` from gauntlet's loopback port: 9464, or the last `OTEL_EXPORTER_PROMETHEUS_PORT` in the run's env file. A machine's own `machine` or `repo` label becomes `exported_machine` or `exported_repo`; lines Prometheus would reject are dropped. Without the login cookie `/metrics` serves only this server's own `sortie_manager_*` series (no fleet data, no SSH fan-out), so point a local Prometheus at it for those; the fleet page requires the session cookie. The server log is one JSON line per event on stderr (`request`, `ssh probe failed`, `sortie command failed`, `launch copy failed`, `telemetry stream ended`, `desktop stream ended`, `terminal stream ended`, `terminal exited nonzero`, `login refused`, …); every `/api` and `/metrics` reply carries `x-request-id` (echoed when the caller sends a bounded valid one, else minted), and the request's log lines — access, error and dependency failures alike — carry the same id, so a 5xx pivots to the `sortie`/`ssh` line that caused it. A refused login logs a `login refused` warn with only that id and the reason (`throttled`, `malformed body`, `bad token`), never the presented value; a successful login logs `login accepted` at info. A cached `ls` failure re-logs under each asking request's id with `cached: true`. A `sortie command failed` line names the command, its exit code and how long it took, so a 5xx spike pivots to the dependency that failed; repeated telemetry failures carry an incrementing `attempt`:

  ```yaml
  scrape_configs:
    - job_name: sortie
      static_configs: [{ targets: ["127.0.0.1:7777"] }]
  ```
- **Desktop.** Desktop opens the machine's graphical desktop in a dock tab, beside its terminals. The start page can show up to eight running machines' desktops live as view-only previews (the ticked machines when any are ticked, else the fleet list as filtered and sorted); the server drops RFB input on those sockets (`viewOnly=1`), so a modified client still cannot send keys or pointer to a preview. Click one to open it. It uses the VNC server Grok VMs already run on loopback, carried over `sortie ssh`: no port is opened on the machine.
- **Processes.** The busiest processes by CPU over the last window, each with a button that ends it (SIGTERM, after a confirm).
- **Diffs and kernel log.** Click a commit in the gauntlet panel to read its diff from the machine before pulling; Kernel log follows `dmesg` in a tab.
- **Clone.** Clone opens the launch form with the machine's checkout, backend, host and profile.
- **Machine telemetry.** Live CPU, memory, network, disk I/O and NVIDIA GPU charts show averages and observed duration. Readouts include CPU iowait and steal, per-core load, swap, disk busy time, packet errors and drops, OOM kills, PSI, load, context switches, TCP sockets, filesystems, busiest processes, interfaces, kernel and OS. Missing readings show `n/a`. Toasts report disconnects, disks at 90%, memory pressure at 10% and new OOM kills. [Machine telemetry](docs/telemetry.md)
- **Agent telemetry.** The Gauntlet panel shows recent review spans, microagent runs and linked runs from a trusted OTLP/HTTP JSON exporter or relay. [Agent telemetry](docs/agents.md)
- **Nomad jobs.** Enable a private catalog to submit and stop jobs, inspect placement, map workers to Sortie sessions, read allocation CPU and RSS, and fetch bounded task logs. [Nomad setup](docs/nomad.md)
- **Paseo.** A running Paseo session shows the daemon version and agent counts when supported. Open a loopback forward with `sortie port`. [Session tools](docs/session-tools.md#paseo)
- **Session tools.** Attach to the run, follow its log, open a shell in the session directory, or watch a launch in the terminal dock. Browse session artifacts, preview UTF-8 text, or download files. [Session tools](docs/session-tools.md)
- **Manager logs and job timeline.** Search recent redacted request logs by text, level or request ID. Open a machine's timeline to see its recent lifecycle events. [Logs and timeline](docs/log-search-and-timeline.md)
- **Resources and history.** Sort a point-in-time fleet resource view by CPU, GPU, memory or filesystem usage. Enable SQLite history to compare machines and sampled workloads over time and route alerts with the browser closed. [Fleet resources](docs/fleet-provisioning.md), [Metric history](docs/metric-history.md)
- **Launch.** A form over `sortie run --detach` (sortie 0.17 on; `sortie up --detach` on 0.15 and 0.16, picked from `sortie schema`) with backend, profile, env file, image and arguments (one per line, trimmed, blank lines dropped); it can attach when the machine starts. Save the form, copy count and attach preference as a named preset. Queue up to 20 detached copies per submission. The manager runs up to four provisioning processes at a time across submissions and shows per-copy results. Cancel copies while they are queued. [Fleet provisioning](docs/fleet-provisioning.md)
- **Profile panels.** gauntlet: commits and uncommitted work on the machine, running agents, Pull work. k0s: kubelet health and processes. nomad: client health, servers, allocations. bench and geekbench: the result JSON. blender: render progress. Script profiles: exit status and run log.
- **Component updates.** Check or update gauntlet and microagent on a machine in a terminal, or on every ticked running gauntlet machine from the bulk bar; a running gauntlet loop hot-reloads the new binary at its next review boundary.
- **Profiles.** Write and keep your own launch scripts. On sortie 0.17 on they launch as the positional `PROFILE` path to `sortie run`; on 0.15 and 0.16 with `--profile-file` to `sortie up`.
- **Preflight and prune.** `sortie doctor` for a backend, profile and checkout; `sortie prune`.

## Graphics

**Full** draws the topology and charts with three.js on WebGPU, falling back to WebGL2, using TSL shaders for link pulses, node glow and phosphor traces; terminals use xterm's WebGL renderer. **Potato** skips three.js, animation and the GPU: Canvas 2D drawn once per sample, xterm's DOM renderer, same palette and layout. Full falls back to potato if both GPU APIs fail to start or the GPU device is lost.

![Potato graphics](docs/potato.png)

## Configuration

| Variable | Default | |
| --- | --- | --- |
| `SORTIE_MANAGER_PORT` | `7777` | port on 127.0.0.1 |
| `SORTIE_MANAGER_SORTIE` | `sortie` | sortie executable, a `PATH` name or absolute path |
| `SORTIE_MANAGER_INTERVAL` | `2` | seconds between telemetry samples, 1 to 60 |
| `SORTIE_MANAGER_PROFILES_DIR` | `$XDG_CONFIG_HOME/sortie-manager/profiles` | your launch scripts (existing non-directory stops startup) |
| `SORTIE_MANAGER_NOMAD` | disabled | absolute path to a private [Nomad job catalog](docs/nomad.md) |
| `SORTIE_MANAGER_OTLP_TOKEN` | disabled | 43–128 base64url characters for [trace ingestion](docs/agents.md) |
| `SORTIE_MANAGER_HISTORY` | disabled | absolute path to a private [SQLite history file](docs/metric-history.md) |
| `SORTIE_MANAGER_HISTORY_WATCH` | empty | comma-separated session IDs for background history collection, up to 16 |
| `SORTIE_MANAGER_ALERT_ROUTES` | `history` with history enabled | comma-separated `history` and `log` destinations |
| `XDG_CONFIG_HOME` | `$HOME/.config` | only relocates the default profiles dir above |

Invalid values stop startup and name the variable, and so does any other `SORTIE_MANAGER_*` name in any spelling (a misspelled or retired key `SORTIE_MANAGER_PROT`/`SORTIE_MANAGER_SESSION_TOKEN`, a case variant `sortie_manager_port`, or a padded ` SORTIE_MANAGER_PORT`): variable names are case-sensitive, so a variant aborts startup instead of being silently ignored while the server runs on defaults. Unset and empty both mean the default; surrounding whitespace is ignored. `XDG_CONFIG_HOME` (and `HOME`, when it falls back to `$HOME/.config`) is only consulted when `SORTIE_MANAGER_PROFILES_DIR` is unset. These variables and the optional Nomad catalog are validated once at startup (`src/config.ts`, `loadConfig`) before anything binds or spawns. The effective values (port, sortie, interval, profiles dir; never the session token) are in the `ready` line of the startup log. `SIGTERM`/`SIGINT` stop the telemetry collectors, Paseo forwards and listener (a `shutdown signal` log line) instead of orphaning their process groups; a second signal forces exit. The telemetry stall watchdog derives from `SORTIE_MANAGER_INTERVAL` (at least 60 s, two intervals plus 30 s), so a 60 s interval cannot trip its own watchdog.

Precedence: the real environment wins, but Bun auto-loads `.env` files (`.env`, `.env.production`, …) from the working directory into `process.env` before the server starts, and `.env` is git-ignored here. A `.env` left beside the checkout therefore sets these variables silently. Check for one when the port, sortie or profiles dir is not what you exported. Copy the commented template in `config.example` into your shell or a `.env` beside the checkout for the defaults. Protect `SORTIE_MANAGER_OTLP_TOKEN` as an ingest secret. The separate browser session token is minted per start.

## Status

Works against sortie 0.15, 0.16 and 0.17. The checkout column and per-host SSH hubs need `dir` and `host` in `sortie -o json ls`, which sortie 0.17 added; without them the page shows `n/a` and one SSH hub. Panels read sortie's remote layout (`~/.sortie/<id>/run.log`, `exit-code`, `bin/`, `env`), so a sortie that moves those breaks the profile panels, not the rest. Live tok/s and gauntlet Prometheus series require a gauntlet exporter on loopback. If it is unavailable, the page uses the journal rate and `/metrics` reports `sortie_manager_scrape_up 0` for that machine. Planned work is in [docs/features.md](docs/features.md).

## Develop

Needs bun (pinned in `packageManager`, `engines.bun` and `.bun-version`: 1.4.5), `make`, and, only for `validate`/`fetch-vnu`, `curl` plus `sha256sum`/`shasum`, a JRE 21 plus `vnu.jar` from the [Nu Html Checker](https://github.com/validator/validator/releases). `make fetch-vnu` downloads it to `.scratch/vnu.jar` and verifies sha256 `92b0cb708e011d7e3267f53746291a56149b1b355d6eca209b5252fdae534191` (the Makefile `VNU_SHA256` pin; CI runs the same target, so local and CI validate identically). `validate`/`verify` (and `bun run validate`) default `VNU_JAR` to `.scratch/vnu.jar` (override with `VNU_JAR=/path make validate`); `make check-vnu` re-verifies that jar against the pin before `validate` (including via `bun run validate`, which calls it first), so a hand-fetched or stale jar fails fast instead of validating under a different checker. CI runs `make install`/`make check`/`make validate`, the same entry points as local. `make check`/`typecheck`/`validate`/`run`/`demo` refuse a tree with no `node_modules` naming `make install` instead of dying as `tsc: command not found` or serving a 503 page build. Tests need Python 3 for the artifact reader. You do not need `sortie`. Tests use `tests/fixtures/fake-sortie` and `make demo` uses `scripts/demo-sortie`.

```sh
make install       # bun install --frozen-lockfile
make fetch-vnu     # download the pinned vnu.jar to .scratch/vnu.jar (sha256-checked)
make check         # tsc --noEmit, bun test, bash -n on the shell scripts
make verify        # make check + VNU validate: the full pre-commit gate (uses .scratch/vnu.jar unless VNU_JAR set; needs a JRE)
make test-one FILE=tests/text.test.ts   # one test file; FILE=text also matches by name
make demo          # serve an invented six-machine fleet (scripts/demo-sortie)
DEMO_FLEET_SIZE=200 make demo   # the same with 200 machines in mixed states
VNU_JAR=/path/to/vnu.jar make validate   # W3C validation of web/index.html and web/style.css
make help          # list every target
```

Layout and rules: [AGENTS.md](AGENTS.md). Decision ledger: [docs/provenance.md](docs/provenance.md). Release history and breaking changes: [CHANGELOG.md](CHANGELOG.md).
