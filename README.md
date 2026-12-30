<p align="center"><img src="docs/assets/brand/banner.svg" width="1280" alt="Sortie Manager: every borrowed machine on one page"></p>

# sortie-manager

Browser cockpit for [sortie](https://github.com/maci0/sortie). Displays fleet workloads, load, and health on one page; launches, attaches, pulls, updates, and releases via server-built `sortie` argv, `sortie -o json`, and one `sortie ssh` telemetry stream per watched machine (no remote agent).

![Fleet cockpit](docs/full.png)

## Run

`sortie manager` downloads and starts the latest release. From a checkout:

```sh
make install && make demo   # synthetic 6-machine fleet (DEMO_FLEET_SIZE=200 for 200)
make run                    # live fleet
```

Requirements: Linux/macOS server (POSIX process groups + `sh`; no Windows), `sortie` 0.31.0–0.36.0 on `PATH` (moving `~/.sortie/<id>/{run.log,exit-code,bin/,env}` breaks profile panels only), Bun `1.5.0` (exact), Linux on watched machines (`/proc`).

**Sign in:** Stdout prints `open http://127.0.0.1:7777/login#<token>` (raw line on pipes). Token grants fleet-wide shells, rotates per start, expires after 7 days; binds `127.0.0.1` only ([SECURITY.md](SECURITY.md), [threat model](docs/THREAT_MODEL.md)).

**Stop:** Ctrl-C, `SIGTERM`, or window close (does not stop under `nohup` or when `make run` is the window command e.g. `xterm -e`; use `bun start` there). Closes streams/terminals/desktops/Paseo forwards; `sortie` 0.33.1+ rolls back in-progress launches (older leaks VM/deploy key).

## Capabilities

- **Start page** ([summary](docs/summary.png)): **Needs attention**, fleet token rate (gauntlet counter delta >=1 min apart, fallback 10 min reviews; non-gauntlet = none) + 6h trend, fastest/slowest, breakdowns, lifelines.
- **Machine list & palette** ([palette](docs/palette.png)): State, name/repo, rate, origin, age (shared values in header); `/` search (name/label/repo/profile/backend/branch/state/version/host/ID); `Ctrl+K`/`⌘K` command palette (machines, actions e.g. `logs ledger`, dialogs/filters/views; stays in shell inside terminals). Multi-select bulk pull/update/release 4 at a time ([operations](docs/operations.md)). **Activity** keeps 200 changes; notices/optional notifications; tab title failure count.
- **Map** ([200-machine fleet](docs/fleet.png)): Group stations, airways, rate climbs, state marks, active-review slices, progressive label compaction; **Automatic** or manual grouping (**Workloads/Backends/Repositories/States/Connections**).
- **Workloads:** Per-profile tables (gauntlet, k0s, Nomad, Blender, bench, Paseo) with totals and sortable metrics.
- **Machine view:** Alerts, run stats, [telemetry](docs/telemetry.md) (CPU/mem/net/disk/GPU/FS/interfaces/killable processes; alerts at 90% disk, 10% mem pressure, OOM, disconnect), docked terminals (attach, logs, kernel log, [shells](docs/session-tools.md), commit diffs), passwordless loopback VNC **Desktop** over `sortie ssh` (+ up to 8 start-page previews), [artifacts](docs/session-tools.md#artifacts), gauntlet/microagent updates + [agent traces](docs/agents.md), [Paseo](docs/operations.md#paseo) forwards, **Clone**.
- **Tools:** **Launch machine** (`sortie run --detach`, <=20 copies, presets, [queue](docs/fleet-provisioning.md), [budgets](docs/launch-budgets.md)), **Profiles** editor, **Preflight** (`sortie doctor`), [Nomad](docs/nomad.md), **Resources**, opt-in 7-day SQLite [History](docs/metric-history.md), [timeline & logs](docs/log-search-and-timeline.md).
- **Graphics & layout:** **Full** (three.js WebGPU/WebGL2) and **Plain** ([Canvas 2D](docs/potato.png), no GPU/animation, automatic fallback). Toggleable/resizable panes persisted in `localStorage`.

## Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `SORTIE_MANAGER_PORT` | `7777` | Loopback port (`127.0.0.1`) |
| `SORTIE_MANAGER_SORTIE` | `sortie` | `PATH` name or absolute path |
| `SORTIE_MANAGER_INTERVAL` | `2` | Telemetry interval, 1–60 s |
| `SORTIE_MANAGER_PROFILES_DIR` | `$XDG_CONFIG_HOME/sortie-manager/profiles` | Custom launch scripts (non-dir aborts) |
| `SORTIE_MANAGER_NOMAD` | off | Absolute path to private [Nomad catalog](docs/nomad.md) |
| `SORTIE_MANAGER_OTLP_TOKEN` | off | 43–128 base64url chars ([traces](docs/agents.md)) |
| `SORTIE_MANAGER_HISTORY` | off | Absolute path to private [SQLite DB](docs/metric-history.md) |
| `SORTIE_MANAGER_HISTORY_WATCH` | empty | <=16 comma-separated session IDs for headless history |
| `SORTIE_MANAGER_ALERT_ROUTES` | `history` (if history on) | `history`, `log` comma-separated |
| `SORTIE_MANAGER_MAX_MACHINES` | off | 1–10,000 [launch budget](docs/launch-budgets.md) (saved + pending) |
| `SORTIE_MANAGER_MAX_TTL_SECONDS` | off | 1–2,592,000 [default/max TTL](docs/launch-budgets.md) |
| `XDG_CONFIG_HOME` | `$HOME/.config` | Default profiles dir base; inherited by `sortie` (`$XDG_CONFIG_HOME/sortie/config.yaml`) |

See [config.example](config.example). Read once at startup (restart after changes); `ready` logs active settings minus tokens. Invalid values, unknown/retired/variant `SORTIE_MANAGER_*` or `XDG_CONFIG_HOME`/`HOME` spellings with a value abort startup. Empty = unset except `SORTIE_MANAGER_HISTORY_WATCH`/`SORTIE_MANAGER_ALERT_ROUTES` (require `SORTIE_MANAGER_HISTORY`, abort if empty or unset-history). `XDG_CONFIG_HOME`/`HOME` apply only when `SORTIE_MANAGER_PROFILES_DIR` is unset. Bun auto-loads cwd `.env*` (`real > .env.<ENV>.local > .env.local [skipped if test] > .env.<ENV> > .env`; `BUN_ENV > NODE_ENV`, other values → `development`). Backups: [Recovery](docs/recovery.md).

## Metrics & logs

`GET /metrics` (`127.0.0.1:7777/metrics`, scrape `job_name: sortie`, `targets: ["127.0.0.1:7777"]`): unauthenticated returns `sortie_manager_*` self-metrics only (no SSH); authenticated adds running gauntlet metrics (`machine`/`repo` labels; conflicts → `exported_*`; port 9464 or last `OTEL_EXPORTER_PROMETHEUS_PORT` in run env), `sortie_manager_scrape_up` (`0` on failure), `sortie_manager_machine_info` (`machine`, `backend`, `profile`, `state`; `machine` matches trace `sortie.session.id`). Full list: [docs/features.md](docs/features.md#metrics-and-logs). `GET /healthz` returns `ok` unauthenticated.

Stderr emits JSON lines. `/api`, `/metrics`, `/healthz` carry `x-request-id` (honors valid caller ID) matching `rid`. Refused logins log reason only (`throttled`, `malformed body`, `bad token`, `query token`, `expired session`), never token.

## Develop

```sh
make install   # frozen install from bun.lock
make demo      # synthetic fleet (DEMO_FLEET_SIZE=200)
make check     # types, tests, audit, shell lint
make verify    # all CI gates
make build     # standalone AOT binary for this host: dist/sortie-manager
make build-macos  # Apple silicon binary from any host, without AOT: dist/sortie-manager-darwin-arm64
make clean     # remove sbom.cdx.json, dist/sortie-manager*, .scratch artifacts
make help      # list targets
```

Docs: [CONTRIBUTING.md](CONTRIBUTING.md), [docs/browser-e2e.md](docs/browser-e2e.md), [AGENTS.md](AGENTS.md), [docs/features.md](docs/features.md), [DESIGN.md](DESIGN.md), [docs/provenance.md](docs/provenance.md), [CHANGELOG.md](CHANGELOG.md).
