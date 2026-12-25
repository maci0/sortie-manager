# Features

What sortie-manager can do, and where that is in the code. How to use it is in [the README](../README.md) and the documents it names. Planned features name the `sortie` or kernel source they would read.

## Built

### Fleet

- The machine list has a search over name, labels, repository, profile, backend, branch, state, host, ID and gauntlet version, filters by state, groups, and five orders. The open machine is in the hash of the address (`web/app.ts`, `web/rows.ts`).
- The start page lists the machines that need attention, the throughput, the fleet mix and the sessions, or the first steps for an empty fleet. Under the throughput it names the gauntlet machines that run or have finished with no review in flight and a rate of 0 (`web/insights.ts`).
- The map places every machine for its size and grouping (`layout` and `picture` in `web/viz/flow.ts`), and holds a button for each (`web/lanes.ts`). **Connections** gives every backend or SSH host a row of its own, and says how it is reached. Where only marks fit, the name is on hover and on the selected machine.
- Pull, release, component check and component update run on the ticked machines, four at a time (`BULK_PARALLEL` in `web/app.ts`, `web/bulk.ts`). Check and update skip stopped and failed machines. Only the release of a single machine offers force. A check counts a machine as behind if its output has a line `New release:`.
- **Activity** compares each read of the fleet with the last one and keeps 200 changes in memory. Up to three machines that need attention get a notice each, more get one with their number (`web/alerts.ts`).
- An operating system has its mark beside its name, or the Linux mark if it is not in the list (`web/distro.ts`, licenses in `NOTICE`).

### Workload views and panels

- Each built-in profile has its own table: its columns, its resource readings and the figure above it are in `profiles` in `web/profile-views.ts`. A script profile takes the general one. A heading sorts from high to low, then from low to high, then goes back to the order of the list, with missing readings last.
- A view reads its running and finished machines again and again while its table is open. Folding the table, hiding the tab or leaving the view stops that. The small charts hold the averages of the last 24 rounds and start anew when the machines change.
- The view of k0s counts the peers seen on each path over all workers, and its filter counts the workers that see a path, so a worker can be in several. A peer without traffic counts as idle, also if it has a home DERP region.
- The filter of Blender goes by what the worker reports. The figure above the table always covers all workers. The progress is the part of the frame range that was started, so a worker at its last frame may still render.
- The panel of a machine comes from one SSH probe per refresh: commits, uncommitted work and processes for gauntlet; the kubelet, Tailscale paths and processes for k0s; client health, servers and allocations for Nomad; the result for bench and geekbench; the progress for Blender; exit status and the end of the run log for scripts (`src/probes.ts`). Processes are shown with their arguments, redacted. gauntlet and microagent are found by the name of their command.

### gauntlet

- Tokens, reviews by outcome, reviews in flight, changed lines and tokens by agent come from the journal of the session's latest run, `~/.local/state/gauntlet/runs/DAY/RUN.jsonl` (`src/gauntlet.ts`). On a shared host, a run from another session's directory is skipped. The newest 5000 review events count, and the page says if there were more. If the env file of the run sets `GAUNTLET_HOME` or `XDG_STATE_HOME`, the page says so and reads nothing.
- Reviews in flight also come from the note in the checkout's `.gauntlet.lock`, as the journal gets the start of a review only when it ends.
- The token rate is the growth of the output counter (`gauntlet_tokens_total`) between two reads at least a minute apart (`ratePerS` in `src/metrics.ts`), else that of the reviews that finished in the last 10 minutes.
- `trend` is the rate in each of the last 36 spans of ten minutes, from finished reviews. It is null before the run started and where a cut journal no longer reaches (`trend.ts`).
- gauntlet and microagent are checked and updated over HTTP (`POST /api/sessions/:id/components`) or in a terminal tab, with the same remote command (`src/components.ts`). A check or update that is asked for while the same one runs on that machine joins it. The answer over HTTP holds the last 20 lines, at most 4096 bytes.

### Telemetry

- One `sortie ssh` stream for each watched machine prints raw files, and the server parses them (`src/stats.ts`, `src/collector.ts`): `/proc/stat`, `meminfo`, `vmstat`, `net/dev`, `net/snmp`, `net/sockstat`, `net/sockstat6`, `diskstats`, `loadavg`, `uptime`, `pressure/*` and `<pid>/stat`, and once per connection `/proc/sys/kernel/*`, `/proc/cpuinfo` and `/etc/os-release`. Processor time of a process is the difference between two reads.
- Filesystems come from `df`, since no file in `/proc` has them, and GPUs from `nvidia-smi` and `/sys/class/drm/*/device/gpu_busy_percent`. `df` and the walk over the processes run with samples 0, 1, 5, 10, 15 and so on, the rest with each.
- A stream that is silent for two intervals plus 30 s, and at least 60 s, is ended and started again (`stallMsFor` in `src/collector.ts`).
- A filesystem at 90%, memory pressure at 10% and a new OOM kill raise a notice, once until it is over (`troubles` in `web/alerts.ts`, limits in `pct.ts`).
- A process is ended with `sortie ssh ID kill PID` after a question (`POST /api/sessions/:id/kill`). The PID is 2 to 4194304, and the start time from `/proc` is compared if the page sends it.

### Terminals and desktop

- Terminal tabs are attach, logs, shell, session shell, kernel log, commit, component update and launch (`src/termargv.ts`, `web/term.ts`). The kernel log follows `dmesg --follow`, else `dmesg -w`, else it prints `dmesg` once. A commit opens `git show` on the machine (`/ws/term?kind=show&mode=SHA`, 7 to 40 hex digits).
- `/ws/desktop` carries RFB between noVNC in the page and the VNC server of the machine through `sortie ssh ID`, with `/dev/tcp` of bash or a small `python3` or `python` program; without either it fails (`src/desktop.ts`, `src/desktopws.ts`). The port is that of `-rfbport`, else the lowest from 5900 to 5999 that listens on 127.0.0.1 or on all addresses, else 5901. This works on Grok VMs (TigerVNC without a password). Another machine shows "no desktop" unless it runs a VNC server without a password.
- A desktop tab can go to full screen, send Ctrl+Alt+Del, send the clipboard of this computer, take the keyboard (Ctrl+Alt+Shift gives it back), save a screenshot as PNG, and connect again (`web/desktop.ts`).
- The start page previews up to eight desktops of running or finished machines: the ticked ones, or else the first of the list as filtered and sorted. They connect with `viewOnly=1`, and the server drops their input (`web/wall.ts`).
- noVNC is served from `/novnc/` as its own modules.

### Launch

- The launch form runs `sortie run --detach` with arguments that the server builds and checks (`src/launch.ts`, `web/launch.ts`). Arguments of the profile are one per line, trimmed, without blank lines.
- One to 20 machines start from one form. Copies go through the queue, four at a time (`src/provisioning.ts`, `src/copies.ts`, `web/queue.ts`); a single machine can start in a terminal tab. The same launch sent again under its key starts nothing twice.
- A preset is the whole form under a name, in the localStorage of the browser. If the stored list cannot be read, saving, deleting, export and import refuse, so that nothing overwrites it (`web/presets.ts`, `web/launch-presets.ts`).
- **Clone** fills the form from a machine, without the labels of `sortie compose`. A script has to be chosen again, since `sortie ls` does not name it.
- Scripts have an editor, and are kept as files (`src/profiles.ts`, `web/profiles.ts`).

### Metrics and logs

- `/metrics` is one page for the fleet (`src/metrics.ts`) and the server (`src/registry.ts`). Without the session cookie it has only the series of the server and no SSH probe runs. The series of the server:

| Series, after `sortie_manager_` | What it counts |
| --- | --- |
| `http_requests_total`, `http_errors_total`, `http_request_duration_seconds` | Requests by route and status class, those with a 5xx, and their duration |
| `ssh_probes_total`, `ssh_probe_duration_seconds` | SSH probes by kind and outcome, and their duration |
| `ssh_probes_in_flight`, `ssh_probes_waiting`, both also with `_by_kind` | SSH probes that run, and that wait |
| `sortie_commands_total`, `sortie_command_duration_seconds` | Calls of `sortie -o json` by command and outcome, and their duration |
| `streams_total`, `streams_live`, `streams_refused_total` | Streams (telemetry, desktop, terminal) that ended, by kind and outcome, that are open, and that were refused at the limit of 256 |
| `logins_total`, `page_failures_total` | Sign-ins by outcome, and failures by label: pages and assets, refused sign-ins, failed WebSocket upgrades, internal errors |
| `otlp_spans_total` | OTLP spans by outcome. `ignored` are spans of gauntlet and microagent that are neither a review nor an agent run |
| `telemetry_alerts_total` | Alerts of the metric history by kind |
| `unhandled_total` | Errors that nothing caught and that ended the server, by kind |
| `process_uptime_seconds` | The time since the start |

- The log is one JSON object per line on stderr, with `ts`, `level`, `msg` and fields (`src/log.ts`). Every answer under `/api`, `/metrics` and `/healthz` has an `x-request-id`: a short valid one from the caller, or a new one. The lines about a request carry it as `rid` (`src/requestctx.ts`).
- `ready` names the settings in force, without a token (`readyFields` in `src/cli.ts`). `ssh probe failed`, `sortie command failed` and `launch copy failed` name what was run, its exit code and its time, and a failed `ls` that is served from the cache is logged again for each request, with `cached: true`. Repeated failures of a telemetry stream count up `attempt`. An export with dropped spans logs `OTLP spans dropped`. A refused request logs `request denied`.
- The page sends its load times to `POST /api/perf` once per load. The server logs them as `perf sample` at the level `debug` and keeps nothing else.
- There is no tracing of the server itself: it is one process on loopback, and a span for each probe would cost more than it tells.

### Graphics

- **Full** uses three.js on WebGPU or WebGL2 (`web/viz/gpu.ts`), **Plain** a 2D canvas that is drawn once per change (`web/viz/potato.ts`), with the DOM renderer in terminals. Plain also draws first, until Full has loaded. Unless Full was picked by hand, Plain stays on a slow connection (2G or 3G) and where the browser saves data.

### Limits

- At most 16 SSH probes run at once and 1024 wait, for up to 60 seconds (`SSH_PARALLEL` and `SSH_MAX_WAITING` in `src/server.ts`), so reading 200 gauntlet machines queues instead of opening 400 connections.
- If `sortie` goes missing while the server runs, requests get an error and sockets close, and the server goes on. At the start it is an error that ends it.

## Planned

### Telemetry

- An overview of the load of the whole fleet: one stream for each running machine at a slower interval, so that the map can show it. Today the map shows state and token rate, and only the route of the selected machine pulses at its network rate, in Full graphics (`activity` in `web/app.ts`).
- Export of the metric history as CSV ([metric history](metric-history.md)).
- Details of a process from `/proc/<pid>/status`, `io` and `fd`.
- The limits and use of a container from cgroup v2 (`/sys/fs/cgroup/*/cpu.stat`, `memory.current`, `io.stat`), for runs with `--image`.
- The latency of a tailcat relay, from the time that `sortie ssh ID true` takes.
- A browser notification when a run ends with its `exit-code`, and one when a telemetry limit is crossed. Today a browser notification comes only for a change of state in the fleet list.

### Fleet and map

- Lines between the machines of a cluster: k0s workers of one controller (`k0s kubectl get nodes` on a controller that you name), and Nomad clients of the same servers (`/v1/agent/members`).
- One station per relay, once `sortie` tells which relay it uses. Until then the map shows cloud machines under their backend as "tailcat relay": `sortie` has no option for the relay, and `ls -o json` gives `null` as the `host` of such machines.
- The hours of virtual machines per backend, and a reminder when one was idle for longer than a set time.

### gauntlet

- The state of a hot reload: the inode of the binary that gauntlet watches, before and after an update.

### Launch and profiles

- Launch presets for each repository. Today a browser has one list.
- An editor for env files that writes them outside the repository with mode 600 and never shows the values again.
- `shellcheck` on a script before it is saved.
- One launch over several backends or profiles, for example to compare benchmarks. Today one launch starts copies of one form.

### Access

- A read-only link for a second person, with telemetry and without terminals.
- A layout for phones with telemetry and release only.

## Not built, and why

- **An agent on the machine.** Every reading comes over `sortie ssh` from files that the kernel already has. An agent would be one more program to install, update and trust.
- **Access to the manager from elsewhere.** It listens on 127.0.0.1 only, since its routes open shells on every machine. Use an SSH tunnel to reach it.
