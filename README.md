<p align="center"><img src="docs/assets/brand/banner.svg" width="1280" alt="Sortie Manager: every borrowed machine on one page"></p>

# sortie-manager

A page in your browser for [sortie](https://github.com/maci0/sortie), the command line tool that starts remote machines and runs jobs on them over SSH. It shows all your machines on one page: what each one runs, how loaded it is, and whether it needs attention. From there you start machines, attach to them, pull their work, update them and release them.

![The fleet in the browser: machine list, map and the telemetry of one machine](docs/full.png)

*One of six machines selected: the list on the left, the map above, live telemetry below.*

The server runs on your own computer and does everything through the `sortie` command, whose arguments it builds itself. It reads the fleet with `sortie -o json`, and streams the telemetry of each machine you watch over one `sortie ssh` connection. Telemetry needs no software on the machines.

## Run it

If you have `sortie`, `sortie manager` installs the latest published release, starts it and opens your browser.

From a checkout:

```sh
make install
make demo    # six made-up machines, to try the page without sortie
make run     # your own machines
```

You need:

- Linux or macOS for the server. It needs POSIX process groups and `sh`, so Windows is not supported.
- `sortie` 0.31.0 to 0.36.0 on `PATH`. A `sortie` that moves its files on the machine (`run.log`, `exit-code`, `bin/` and `env` in `~/.sortie/<id>/`) breaks the profile panels, not the rest.
- [Bun](https://bun.sh) in exactly version 1.5.0 for a checkout. `make install` refuses any other.
- Linux on the machines you watch: telemetry comes from `/proc`.

### Sign in

The server prints its sign-in link on stdout, where `sortie manager` reads it to open your browser:

```text
open http://127.0.0.1:7777/login#<token>
```

A terminal shows a short note around that line. A pipe gets the line alone.

The link is the key to all your machines: whoever has it can open a shell on each of them. Every start makes a new one, which works until the server stops, for 7 days at most. The server listens on 127.0.0.1 only, and answers nothing about a machine without the session cookie that the link gives. [SECURITY.md](SECURITY.md) lists what the server promises and what it does not, and the [threat model](docs/THREAT_MODEL.md) has the details.

### Stop it

Press Ctrl-C, send `SIGTERM`, or close the terminal window. The server ends its telemetry streams, terminals, desktops and Paseo forwards, and `sortie` rolls back the launches in progress ([the queue](docs/fleet-provisioning.md#the-queue)). That needs `sortie` 0.33.1 or later: an older one leaves the machine it was starting, with its deploy key.

Closing the window does not stop a server that runs under `nohup`, nor one where `make run` is the window's own command, as in `xterm -e`. Use `bun start` there.

## What it does

### The start page

With no machine open, the page shows what needs attention, the fleet's token rate now and over the last six hours, its fastest and slowest machine, how the fleet divides by profile, backend, repository, label and gauntlet version, and each session as a line from its start to now. Press a group to see only its machines, or a machine to open it.

![Fleet summary under the map](docs/summary.png)

*Nothing selected: totals, throughput and groups of the whole fleet.*

The token rate comes from the output counter of gauntlet, read about a minute apart. Where a machine has no counter to read, it is worked out from the reviews that finished in the last 10 minutes. Other profiles have no token rate.

### The machine list

A row shows the state of a machine, its name or repository, its token rate, where it runs and its age. What all rows share stands once above them. The search covers names, labels, repositories, profiles, backends, branches, states, gauntlet versions, hosts and IDs. Press `/` to get there, and use the arrow keys to move through the list. The counts under the map filter by state.

Tick several machines to pull their work, check or install updates, or release them, four at a time ([Fleet operations](docs/operations.md)).

**Activity**, below the list, keeps the latest 200 changes: machines that came, went or changed their state. A machine that fails, or that stops running because it finished or no longer answers, also raises a notice, and a browser notification if you tick **Notify when a run ends**. The title of the browser tab counts the failed machines.

### The map

Each group of machines is a station with an airway that runs past its machines, and each machine climbs from it as high as its token rate, on one scale for the whole map. The mark on the airway tells the state by shape and color, slices on a climb are reviews in flight, and the airway is as heavy as the throughput it still carries. Every machine is drawn at any fleet size, with less text as they grow in number. Press one to open it, or walk the map with the arrow keys.

![200 machines grouped by repository, failures first](docs/fleet.png)

*200 machines, grouped by repository, failures first.*

**Automatic** groups a mixed fleet by workload, and a single workload by backend. Choose **Workloads**, **Backends**, **Repositories**, **States** or **Connections** to keep one view.

### Workloads

Choose a profile above the machine list, or press it on the start page, for one table of its machines. The columns are the readings of that workload: reviews for gauntlet, the kubelet and the peer paths for k0s, allocations for Nomad, frames for Blender, results for benchmarks, agents for Paseo. The figures above the table sum up the fleet, and the headings of its resource columns sort it.

### One machine

The page of a machine shows, from top to bottom, what needs attention, the figures of its run, live telemetry, and what its workload says.

- [Telemetry](docs/telemetry.md) covers processor, memory, network, disk and GPU, with filesystems, network interfaces and the busiest processes, each of which you can end. A disk that is 90% full, memory pressure of 10%, a process killed for lack of memory and a lost connection raise a notice.
- Terminals open beside the machine list: attach to the run, follow its log or the kernel log, or [open a shell](docs/session-tools.md). A press on a commit shows its diff before you pull it.
- **Desktop** opens the graphical desktop of a machine that runs a VNC server without a password on loopback, as Grok VMs do. No port is opened on the machine. The start page can show up to eight desktops as live previews that take no input.
- [Artifacts](docs/session-tools.md#artifacts) lists, previews and downloads the files that the run left.
- gauntlet and microagent can be checked for updates and updated. A running gauntlet takes the new version at the end of a review. With [agent telemetry](docs/agents.md), the page also shows recent reviews and agent runs as traces.
- A machine that runs [Paseo](docs/operations.md#paseo) shows its agents, and can forward the daemon's port to this computer.
- **Clone** opens the launch form with the settings of the machine.

### Launch and look back

- **Launch machine** is a form over `sortie run --detach`. You can start up to 20 copies at once, and save a filled form as a preset. **Queue** shows how each copy fares ([Fleet provisioning](docs/fleet-provisioning.md)), and [launch budgets](docs/launch-budgets.md) limit the number of machines and their lifetime.
- **Profiles** keeps launch scripts that you write yourself.
- **Preflight** runs `sortie doctor` for a backend, a profile and a checkout before you launch.
- **Nomad** submits and stops jobs of a private catalog, and shows where they run ([Nomad setup](docs/nomad.md)).
- **Resources** compares the load of the machines now. **History**, once enabled, keeps it for seven days and can record alerts with the browser closed ([Metric history](docs/metric-history.md)).
- **Job timeline** lists what happened to a session, and **Manager logs** searches the log of this server ([Logs and timeline](docs/log-search-and-timeline.md)).

### Graphics and layout

**Full** draws the map with depth and the charts with three.js, on WebGPU or WebGL2. **Plain** draws the same shapes and the same information on a 2D canvas, without the GPU and without animation. Full falls back to Plain where the browser offers neither, or loses the GPU.

![The same machine in Plain graphics](docs/potato.png)

*Plain graphics: the same page without WebGPU, WebGL or animation.*

Two buttons in the header hide the machine list and the map. Drag a divider to resize them, or focus it and use the arrow keys. A double click or Home resets it. The browser remembers the sizes.

## Configuration

| Variable | Default | |
| --- | --- | --- |
| `SORTIE_MANAGER_PORT` | `7777` | port on 127.0.0.1 |
| `SORTIE_MANAGER_SORTIE` | `sortie` | sortie executable, a `PATH` name or absolute path |
| `SORTIE_MANAGER_INTERVAL` | `2` | seconds between telemetry samples, 1 to 60 |
| `SORTIE_MANAGER_PROFILES_DIR` | `$XDG_CONFIG_HOME/sortie-manager/profiles` | your launch scripts (existing non-directory stops startup) |
| `SORTIE_MANAGER_NOMAD` | disabled | absolute path to a private [Nomad job catalog](docs/nomad.md) |
| `SORTIE_MANAGER_OTLP_TOKEN` | disabled | 43 to 128 base64url characters for [trace ingestion](docs/agents.md) |
| `SORTIE_MANAGER_HISTORY` | disabled | absolute path to a private [SQLite history file](docs/metric-history.md) |
| `SORTIE_MANAGER_HISTORY_WATCH` | empty | comma-separated session IDs for background history collection, up to 16 |
| `SORTIE_MANAGER_ALERT_ROUTES` | `history` with history enabled | comma-separated `history` and `log` destinations |
| `SORTIE_MANAGER_MAX_MACHINES` | disabled | integer 1 to 10,000; [launch budget](docs/launch-budgets.md) ceiling on saved sessions plus reserved copies |
| `SORTIE_MANAGER_MAX_TTL_SECONDS` | disabled | integer 1 to 2,592,000; [default workload lifetime](docs/launch-budgets.md) for detached launches |
| `XDG_CONFIG_HOME` | `$HOME/.config` | relocates the default profiles dir above; sortie inherits it and reads `config.yaml` from `$XDG_CONFIG_HOME/sortie` |

[config.example](config.example) is a template with comments.

The server reads these variables once, before it listens or starts anything. A change needs a restart, also one in the Nomad catalog. The `ready` line of the log shows the values in force, without any token.

An invalid value stops the start and names the variable. So does a name that is not exactly one of these, if it has a value: one that is misspelled (`SORTIE_MANAGER_PROT`) or retired (`SORTIE_MANAGER_SESSION_TOKEN`), and one with other letter case, separators or spaces (`sortie_manager_port`, `SORTIE__MANAGER_PORT`, `xdg_config_home`). Otherwise you would believe in a setting that has no effect.

An empty value counts as unset. `SORTIE_MANAGER_HISTORY_WATCH` and `SORTIE_MANAGER_ALERT_ROUTES` are the exception: they need `SORTIE_MANAGER_HISTORY`, and stop the start if they are there without it or without a value. `XDG_CONFIG_HOME` and `HOME` count only while `SORTIE_MANAGER_PROFILES_DIR` is unset.

Bun also loads `.env` files from the working directory, and the first of these that sets a variable wins: the real environment, `.env.<NODE_ENV>.local`, `.env.local` (not if `NODE_ENV` is `test`), `.env.<NODE_ENV>`, `.env`. It takes `BUN_ENV` before `NODE_ENV`, and reads everything but `production` and `test` as `development`. If the port, `sortie` or the profiles directory is not what you exported, look for a stray `.env` file.

Your profiles and the history are on this computer only. [Recovery](docs/recovery.md) says how to back them up and bring them back.

## Metrics and logs

`http://127.0.0.1:7777/metrics` is a Prometheus page:

```yaml
scrape_configs:
  - job_name: sortie
    static_configs: [{ targets: ["127.0.0.1:7777"] }]
```

Without the session cookie, as in this example, it has only the series of the server itself, which start with `sortie_manager_`, and contacts no machine. With the cookie it adds the fleet:

- the metrics of every running gauntlet, with the labels `machine` and `repo`. The server reads them over `sortie ssh` from the machine's loopback port 9464, or from the last `OTEL_EXPORTER_PROMETHEUS_PORT` in the env file of the run. If a machine sends a label with one of these names, it becomes `exported_machine` or `exported_repo`. Lines that Prometheus would reject are left out;
- `sortie_manager_scrape_up`, which is 0 for a gauntlet that could not be read;
- `sortie_manager_machine_info` for every session, with the labels `machine`, `backend`, `profile` and `state`. Its `machine` is the `sortie.session.id` of the traces.

[docs/features.md](docs/features.md#metrics-and-logs) lists the series of the server.

`GET /healthz` answers `ok` without a cookie while the server runs, whatever the machines do.

The log is on stderr, one JSON object per line. Each answer under `/api`, `/metrics` and `/healthz` carries an `x-request-id`, and every line about that request carries the same ID, so you can get from a failed request to the `sortie` or `ssh` error behind it. A caller may send its own ID. A refused sign-in logs the reason only (`throttled`, `malformed body`, `bad token`, `query token`, `expired session`), never the value that was sent.

## Develop

```sh
make install       # exactly what bun.lock says
make demo          # DEMO_FLEET_SIZE=200 make demo shows 200 machines in mixed states
make check         # types, tests, audit, shell scripts
make verify        # everything that CI runs
make build         # one native binary, dist/sortie-manager
make clean         # remove sbom.cdx.json, dist/sortie-manager and what the tests left in .scratch
make help          # list every target
```

[CONTRIBUTING.md](CONTRIBUTING.md) says what the tests need and how to run one of them, [docs/browser-e2e.md](docs/browser-e2e.md) covers the tests in Chromium, and [AGENTS.md](AGENTS.md) has the layout of the code and its rules. What exists and what is planned is in [docs/features.md](docs/features.md), the design in [DESIGN.md](DESIGN.md), each decision with its reason in [docs/provenance.md](docs/provenance.md), and each release with its breaking changes in [CHANGELOG.md](CHANGELOG.md).
