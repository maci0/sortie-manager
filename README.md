<p align="center"><img src="docs/assets/brand/banner.svg" width="1280" alt="Sortie Manager: every borrowed machine on one page"></p>

# sortie-manager

Browser cockpit for [sortie](https://github.com/maci0/sortie), the CLI for starting remote machines and running jobs over SSH. Shows every machine's workload, load, and health on one page, and lets you launch, attach, pull, update, and release them.

![The fleet in the browser: machine list, map and the telemetry of one machine](docs/full.png)

*One of six machines selected: list left, map above, live telemetry below.*

The local server executes all actions through `sortie` (building every argv itself), reads fleet state via `sortie -o json`, and streams telemetry over one `sortie ssh` connection per watched machine—no remote agent needed.

## Run it

With `sortie` installed, `sortie manager` downloads the latest published release, starts it, and opens your browser.

From a checkout:

```sh
make install
make demo    # synthetic 6-machine fleet, no sortie required
make run     # your own machines
```

Requirements:

- Linux or macOS for the server (needs POSIX process groups and `sh`; Windows unsupported).
- `sortie` 0.31.0–0.36.0 on `PATH`. Moving remote paths (`run.log`, `exit-code`, `bin/`, `env` under `~/.sortie/<id>/`) breaks profile panels only.
- [Bun](https://bun.sh) exact version 1.5.0 for a checkout (`make install` rejects others).
- Linux on watched machines (telemetry reads `/proc`).

### Sign in

The server prints a per-start sign-in link on stdout (read by `sortie manager`):

```text
open http://127.0.0.1:7777/login#<token>
```

Interactive terminals wrap a short note around it; pipes receive the line alone.

Anyone holding this link can open shells across your fleet. Each start generates a new token valid until shutdown (max 7 days). The server binds `127.0.0.1` only and exposes no machine data without the session cookie. See [SECURITY.md](SECURITY.md) and [docs/THREAT_MODEL.md](docs/THREAT_MODEL.md).

### Stop it

Press Ctrl-C, send `SIGTERM`, or close the terminal window. Streams, terminals, desktops, and Paseo forwards close, and `sortie` rolls back in-progress launches ([the queue](docs/fleet-provisioning.md#the-queue); requires `sortie` 0.33.1+, older versions leak the VM and deploy key).

Closing the window will not stop a server under `nohup` or when `make run` is the window command (e.g. `xterm -e`); use `bun start` there.

## What it does

### Start page

With no machine selected, shows **Needs attention**, fleet token rate (current and 6-hour trend), fastest/slowest machines, breakdowns by profile/backend/repository/label/gauntlet version, and session lifelines. Click a group to filter or a machine to open it.

![Fleet summary under the map](docs/summary.png)

*Nothing selected: fleet totals, throughput, and group breakdowns.*

Token rate comes from gauntlet's output counter sampled >=1 minute apart, falling back to reviews finished in the last 10 minutes. Non-gauntlet profiles have no token rate.

### Machine list

Each row displays state, name/repo, token rate, origin, and age; values shared by all rows appear once in the header. Search matches name, label, repo, profile, backend, branch, state, gauntlet version, host, and ID (`/` focuses search; arrow keys navigate). State counts under the map filter by state.

`Ctrl+K` (`⌘K` on macOS), or the button in the search field, opens the command palette: type a machine, an action, or both (`logs ledger`), or any dialog, filter, order or view of the page. Arrow keys choose, Enter runs, Esc closes. Inside a terminal the keys go to the shell.

![The command palette over the fleet: a machine found by name, and what can be done on it](docs/palette.png)

Select multiple machines to pull work, check/install updates, or release four at a time ([Fleet operations](docs/operations.md)).

**Activity** (below the list) retains the last 200 fleet changes. Failed or ended machines raise notices and optional browser notifications (**Notify when a run ends**); the tab title shows the failure count.

### Map

Groups render as stations with airways; each machine climbs proportionally to its token rate on a single fleet scale. State marks encode status by shape and color, climb slices show active reviews, and airway stroke reflects remaining throughput. Every machine renders at any fleet size with progressive label compaction. Click or use arrow keys to navigate.

![200 machines grouped by repository, failures first](docs/fleet.png)

*200 machines, grouped by repository, failures first.*

**Automatic** groups mixed fleets by workload and single-workload fleets by backend; override with **Workloads**, **Backends**, **Repositories**, **States**, or **Connections**.

### Workloads

Select a profile above the list or on the start page for a workload-specific table (gauntlet reviews, k0s kubelet/peer paths, Nomad allocations, Blender frames, benchmark results, Paseo agents) with fleet totals above and sortable resource columns.

### One machine

Ordered top-to-bottom: alerts, run stats, live telemetry, workload panel.

- [Telemetry](docs/telemetry.md): CPU, memory, network, disk, GPU, filesystems, interfaces, and top processes (killable). Notices fire at 90% disk, 10% memory pressure, OOM kills, and disconnects.
- Terminals dock beside the list: attach, run/kernel logs, [shells](docs/session-tools.md), and commit diffs before pulling.
- **Desktop**: VNC access for passwordless loopback VNC servers (e.g. Grok VMs) over `sortie ssh` (no open remote ports). Start page supports up to 8 view-only live previews.
- [Artifacts](docs/session-tools.md#artifacts): list, preview, and download run files.
- Check/update gauntlet and microagent (running gauntlet hot-reloads after a review); with [agent telemetry](docs/agents.md), displays recent review/microagent trace counts.
- [Paseo](docs/operations.md#paseo) machines show agent counts and support loopback port forwarding.
- **Clone** prefills the launch form from the selected machine.

### Launch and look back

- **Launch machine**: form over `sortie run --detach` (up to 20 copies, saved presets). **Queue** tracks copies ([Fleet provisioning](docs/fleet-provisioning.md)); [launch budgets](docs/launch-budgets.md) cap count and TTL.
- **Profiles**: editor for custom launch scripts.
- **Preflight**: runs `sortie doctor` for backend, profile, and checkout.
- **Nomad**: submits/stops jobs from a private catalog and tracks placements ([Nomad setup](docs/nomad.md)).
- **Resources**: live fleet load comparison. **History** (opt-in): 7-day SQLite retention and headless alerts ([Metric history](docs/metric-history.md)).
- **Job timeline** and **Manager logs** ([Logs and timeline](docs/log-search-and-timeline.md)).

### Graphics and layout

**Full** renders depth and charts via three.js (WebGPU/WebGL2); **Plain** renders identical data on 2D canvas with no GPU or animation (and serves as automatic fallback).

![The same machine in Plain graphics](docs/potato.png)

*Plain graphics: identical layout without WebGPU, WebGL, or animation.*

Header toggles hide the list or map; drag or arrow-key dividers to resize (double-click or Home resets; sizes persist in browser storage).

## Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `SORTIE_MANAGER_PORT` | `7777` | Loopback port on `127.0.0.1` |
| `SORTIE_MANAGER_SORTIE` | `sortie` | `sortie` executable (`PATH` name or absolute path) |
| `SORTIE_MANAGER_INTERVAL` | `2` | Telemetry interval in seconds (1–60) |
| `SORTIE_MANAGER_PROFILES_DIR` | `$XDG_CONFIG_HOME/sortie-manager/profiles` | Custom launch scripts (existing non-dir aborts startup) |
| `SORTIE_MANAGER_NOMAD` | disabled | Absolute path to private [Nomad catalog](docs/nomad.md) |
| `SORTIE_MANAGER_OTLP_TOKEN` | disabled | 43–128 base64url chars for [trace ingestion](docs/agents.md) |
| `SORTIE_MANAGER_HISTORY` | disabled | Absolute path to private [SQLite history DB](docs/metric-history.md) |
| `SORTIE_MANAGER_HISTORY_WATCH` | empty | Comma-separated session IDs for background history (max 16) |
| `SORTIE_MANAGER_ALERT_ROUTES` | `history` (when history enabled) | Comma-separated `history`, `log` destinations |
| `SORTIE_MANAGER_MAX_MACHINES` | disabled | Integer 1–10,000; [launch budget](docs/launch-budgets.md) cap (saved + pending) |
| `SORTIE_MANAGER_MAX_TTL_SECONDS` | disabled | Integer 1–2,592,000; [default workload TTL](docs/launch-budgets.md) for detached launches |
| `XDG_CONFIG_HOME` | `$HOME/.config` | Relocates default profiles dir; inherited by `sortie` (`$XDG_CONFIG_HOME/sortie/config.yaml`) |

See [config.example](config.example). Settings (and Nomad catalog) are read once at startup—changes require a restart. The `ready` log line prints active settings (excluding tokens).

Invalid values, unknown/retired/misspelled `SORTIE_MANAGER_*` names, or case/separator/whitespace variants (`SORTIE_MANAGER_PROT`, `SORTIE_MANAGER_SESSION_TOKEN`, `sortie_manager_port`, `SORTIE__MANAGER_PORT`, `xdg_config_home`) with a value abort startup naming the variable.

Empty values count as unset, except `SORTIE_MANAGER_HISTORY_WATCH` and `SORTIE_MANAGER_ALERT_ROUTES`, which require `SORTIE_MANAGER_HISTORY` and abort if set without it or empty. `XDG_CONFIG_HOME` and `HOME` apply only when `SORTIE_MANAGER_PROFILES_DIR` is unset.

Bun auto-loads cwd `.env` files in precedence order: real env > `.env.<NODE_ENV>.local` > `.env.local` (skipped when `NODE_ENV=test`) > `.env.<NODE_ENV>` > `.env` (`BUN_ENV` takes precedence over `NODE_ENV`; values other than `production`/`test` map to `development`). Check for stray `.env` files if settings differ from exported values.

Profiles and history are local-only; see [Recovery](docs/recovery.md) for backups and restore.

## Metrics and logs

`http://127.0.0.1:7777/metrics` exposes Prometheus metrics:

```yaml
scrape_configs:
  - job_name: sortie
    static_configs: [{ targets: ["127.0.0.1:7777"] }]
```

Unauthenticated requests return only `sortie_manager_*` self-metrics (no SSH). Authenticated requests add fleet metrics:

- Running gauntlet metrics labeled `machine` and `repo`, scraped over `sortie ssh` from loopback port 9464 (or last `OTEL_EXPORTER_PROMETHEUS_PORT` in the run's env file). Conflicting remote labels become `exported_machine` / `exported_repo`; invalid lines are dropped.
- `sortie_manager_scrape_up` (`0` on scrape failure).
- `sortie_manager_machine_info` per session (`machine`, `backend`, `profile`, `state`; `machine` matches trace `sortie.session.id`).

Full server series list: [docs/features.md](docs/features.md#metrics-and-logs).

`GET /healthz` returns `ok` without a cookie regardless of fleet health.

Logs emit JSON lines to stderr. Every `/api`, `/metrics`, and `/healthz` response includes `x-request-id` (honoring valid caller-supplied IDs), matching the `rid` field on all log lines for that request. Refused sign-ins log only the reason (`throttled`, `malformed body`, `bad token`, `query token`, `expired session`), never the presented token.

## Develop

```sh
make install       # frozen install from bun.lock
make demo          # synthetic fleet (DEMO_FLEET_SIZE=200 for 200 mixed-state machines)
make check         # types, tests, audit, shell lint
make verify        # all CI gates
make build         # single native binary: dist/sortie-manager
make clean         # remove sbom.cdx.json, dist/sortie-manager and .scratch test artifacts
make help          # list all targets
```

See [CONTRIBUTING.md](CONTRIBUTING.md) (setup/tests), [docs/browser-e2e.md](docs/browser-e2e.md) (Chromium E2E), [AGENTS.md](AGENTS.md) (layout/rules), [docs/features.md](docs/features.md) (built/planned), [DESIGN.md](DESIGN.md) (design), [docs/provenance.md](docs/provenance.md) (decisions), and [CHANGELOG.md](CHANGELOG.md) (releases/breaks).
