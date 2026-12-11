# sortie-manager

A browser cockpit for [sortie](https://github.com/maci0/sortie): see every borrowed machine, watch its kernel in real time, and attach, launch, update or release it without leaving the page.

![Full graphics: fleet, topology, live telemetry](docs/full.png)

sortie is a CLI, and a fleet of six gauntlet VMs means six terminals, a `watch sortie ls`, and `sortie ssh ID top` per machine. sortie-manager runs on your computer, talks only to `sortie -o json`, and puts the fleet, a topology map, live CPU, memory, network, disk and pressure readings, profile-specific panels and terminals on one screen. It adds no agent to the machines: telemetry is one `sortie ssh` stream per watched machine reading `/proc`.

## Run it

Needs [bun](https://bun.sh) and `sortie` on `PATH`.

```sh
bun install
bun start
```

```text
sortie-manager: sortie 0.15.1+dirty, profiles bench, gauntlet, geekbench, k0s, nomad, shell
open http://127.0.0.1:7777/login?t=<token>
```

Open the printed link. The token changes on every start; the server listens on 127.0.0.1 only and refuses other Host and Origin headers, because every route can open a shell on a machine.

## What it does

- **Fleet and topology.** Every session from `sortie ls`, with state lamps; a network diagram from this computer through each backend (and each SSH host) to its machines, each labelled with its gauntlet tok/s or its profile. In full graphics, pulses on the selected route move at its measured network rate.
- **gauntlet totals.** Read from each running gauntlet machine's run journal: fleet tok/s, tokens and their thinking share, reviews by outcome, reviews in flight, lines changed when the journal records them, and tokens per agent; per machine in its fleet row, on the diagram and in a run card. tok/s is live (gauntlet's output-token counter, read a minute apart) when the machine's gauntlet serves Prometheus metrics, else it counts reviews that finished in the last 10 minutes; the page says which. A journal over 5000 review events is counted from its newest 5000, and the page says so; a run whose env file sets `GAUNTLET_HOME` or `XDG_STATE_HOME` shows that instead of stats.
- **Fleet metrics for Prometheus.** `http://127.0.0.1:7777/metrics` merges every running gauntlet's metrics, labelled `machine` and `repo`, plus `sortie_manager_scrape_up` per machine. Nothing to set up on the machines: each page is read over `sortie ssh` from gauntlet's loopback port: 9464, or the last `OTEL_EXPORTER_PROMETHEUS_PORT` in the run's env file. A machine's own `machine` or `repo` label becomes `exported_machine` or `exported_repo`; lines Prometheus would reject are dropped. It needs no login cookie, so point a local Prometheus at it:

  ```yaml
  scrape_configs:
    - job_name: sortie
      static_configs: [{ targets: ["127.0.0.1:7777"] }]
  ```
- **Telemetry.** CPU busy, iowait and steal, per-core load, memory and swap, network and disk throughput, PSI pressure, load, context switches, TCP sockets, filesystems, busiest processes, interfaces, kernel and OS. A missing reading shows `n/a`, never a zero.
- **Terminals.** Attach to the run, follow its log, open a shell, or watch a launch, in tabs.
- **Launch.** A form over `sortie run --detach` (sortie 0.17 on; `sortie up --detach` on 0.15 and 0.16, picked from `sortie schema`) with backend, profile, env file, image and arguments; it can attach when the machine starts.
- **Profile panels.** gauntlet: commits and uncommitted work on the machine, running agents, Pull work. k0s: kubelet health and processes. nomad: client health, servers, allocations. bench and geekbench: the result JSON. blender: render progress. Script profiles: exit status and run log.
- **Component updates.** Check or update gauntlet and microagent on a machine; a running gauntlet loop hot-reloads the new binary.
- **Profiles.** Write and keep your own launch scripts, then launch them with `--profile-file`.
- **Preflight and prune.** `sortie doctor` for a backend, profile and checkout; `sortie prune`.

## Graphics

**Full** draws the topology and charts with three.js on WebGPU, falling back to WebGL2, using TSL shaders for link pulses, node glow and phosphor traces; terminals use xterm's WebGL renderer. **Potato** skips three.js, animation and the GPU: Canvas 2D drawn once per sample, xterm's DOM renderer, same palette and layout. Full falls back to potato when neither GPU API starts or the GPU device is lost.

![Potato graphics](docs/potato.png)

## Configuration

| Variable | Default | |
| --- | --- | --- |
| `SORTIE_MANAGER_PORT` | `7777` | port on 127.0.0.1 |
| `SORTIE_MANAGER_SORTIE` | `sortie` | sortie executable, a `PATH` name or absolute path |
| `SORTIE_MANAGER_INTERVAL` | `2` | seconds between telemetry samples, 1 to 60 |
| `SORTIE_MANAGER_PROFILES_DIR` | `$XDG_CONFIG_HOME/sortie-manager/profiles` | your launch scripts |

A bad value stops the server at startup with the variable named.

## Status

Works against sortie 0.15, 0.16 and 0.17. The checkout column and per-host SSH hubs need `dir` and `host` in `sortie -o json ls`, which sortie 0.17 added; without them the page shows `n/a` and one SSH hub. Panels read sortie's remote layout (`~/.sortie/<id>/run.log`, `exit-code`, `bin/`, `env`), so a sortie that moves those breaks the profile panels, not the rest. Live tok/s and `/metrics` need a gauntlet that serves Prometheus metrics on loopback, which no gauntlet release has yet; until then the page uses the journal and `/metrics` reports `sortie_manager_scrape_up 0`. Planned work is in [docs/features.md](docs/features.md).

## Develop

```sh
make check         # tsc --noEmit and bun test
make demo          # serve an invented six-machine fleet (scripts/demo-sortie)
VNU_JAR=/path/to/vnu.jar make validate   # W3C validation of web/index.html and web/style.css
```

Layout and rules: [AGENTS.md](AGENTS.md). Change log of decisions: [docs/provenance.md](docs/provenance.md).
