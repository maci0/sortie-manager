# Features

Planned features use the named sortie or kernel sources without inferring missing data.

## Built

- Fleet list with machine identity and session details: state chips, text filter, grouping (repo, backend, profile, state), sorting (age, name, state, tok/s), keyboard (`/`, arrows, Escape), and selection in the URL hash.
- Start page (`web/insights.ts`): fleet summary in the detail panel when nothing is selected: machines that need attention, throughput with a chart of the last six hours, fleet mix, session ages. An empty fleet shows the first steps instead. The text filter also matches the branch and the gauntlet version.
- Bulk pull and release for ticked machines, four at a time (`BULK_PARALLEL`), each failure named. Only individual releases allow force.
- Bulk update check and update of gauntlet and microagent on ticked gauntlet machines that are not stopped or failed (`POST /api/sessions/:id/components`, the terminal tab's remote command without a terminal), four at a time; a check counts a machine as behind when its output has a `New release:` line. Overlapping same-mode checks and updates of one machine (HTTP or terminal) coalesce to one run; a later deliberate call runs again. The update response keeps the last 20 lines, at most 4096 bytes.
- Topology draws visible machines as positions on airways that leave a station per workload, backend, repository or health state; Connections gives every backend or SSH host a row of its own, shared where there are more than rows with names, and says how it is reached. The mark on the airway is the state, by shape and color. The climb beside it is the token rate, on one scale for the whole map; the airway is as heavy as the throughput it still carries, and the slices on a climb are reviews in flight. Every machine is drawn, at any fleet size: with less room it shows less text, and at last only its marks, with a name on hover and on the selected one (`web/viz/flow.ts` `layout`, `picture`). Names that begin alike and do not fit show their end. Without a gauntlet machine nothing climbs, and the map is lower. Both renderers paint the same shapes; full graphics adds depth and motion.
- The server runs at most 16 `sortie ssh` probes at once (`SSH_PARALLEL`), so a 200-machine gauntlet refresh queues instead of opening 400 SSH connections.
- Profile cards replace credential flag values in process command lines with `[redacted]`; the gauntlet card lists processes by command name.
- Distro mark beside the OS name (Simple Icons paths in `web/distro.ts`, drawn in `--dim` so the mark stays in the cockpit palette, CC0; see `NOTICE`), Linux mark for a distro not in the list.
- Fleet activity: each poll diffed with the last (lamp changes, machines appearing and disappearing) into a collapsible Activity strip, last 200 events in memory; toasts for machines going to failed or from running to caution, collapsed to one count past three; opt-in browser notifications (Notify, remembered in localStorage); failed count in the tab title.
- gauntlet totals from each machine's run journal (`~/.local/state/gauntlet/runs/DAY/RUN.jsonl`, the session's own latest run: on a shared SSH server one started in another session's directory is skipped): fleet and per-machine tok/s (live from gauntlet's Prometheus output-token counter, else over reviews finished in the last 10 minutes), tokens, thinking share, reviews by outcome, the rate in each of the last 36 spans of 10 minutes (`trend.ts`; null before the run started and where a cut journal no longer reaches), in flight (also from the note in the checkout's `.gauntlet.lock`, since the journal gets a review's start only when the review ends), lines changed, tokens per agent. Newest 5000 review events per journal; a run whose env file moves gauntlet's state root is reported, not read.
- Fleet Prometheus page at `/metrics`: every running gauntlet's loopback metrics (port 9464, or the env file's `OTEL_EXPORTER_PROMETHEUS_PORT`) read over `sortie ssh`, labeled `machine` and `repo` (a clashing machine label becomes `exported_*`), with `sortie_manager_scrape_up`, plus this server's own `sortie_manager_http_*` (RED: route × status class, duration histograms, 5xx counter), `sortie_manager_ssh_*` (probe kind and outcome, duration by kind, in-flight by kind, waiting gauges), `sortie_manager_sortie_commands_total` / `sortie_manager_sortie_command_duration_seconds` (local `sortie -o json` calls by command and outcome), `sortie_manager_streams_total` / `sortie_manager_streams_live` / `sortie_manager_streams_refused_total` (stream kind and outcome, live count against the 256 cap, cap refusals by kind) and `sortie_manager_page_failures_total` (including `login_refused`) and `sortie_manager_logins_total{outcome}` series and `sortie_manager_process_uptime_seconds`. Without the session cookie `/metrics` serves only these self series (Host check only, no SSH fan-out); the fleet page requires the cookie.
- Server log: one JSON line per event on stderr (`ts`, `level`, `msg`, fields). Every `/api`, `/metrics`, and `/healthz` reply carries `x-request-id` (echoed when the caller sends a bounded one, else minted); the request's access and error lines carry the same `rid`, so a metrics spike pivots to the failing request and its sortie error. Failed SSH probes log at warn with session id, probe kind, exit code, outcome and duration; failed `sortie -o json` calls log one `sortie command failed` line (command, kind, exit code, duration, error) and failed launch copies one `launch copy failed` line each; telemetry and desktop streams log at warn/error with session id and exit code, telemetry failures carrying an incrementing `attempt`. A missing sortie binary answers `spawn` errors and closes sockets instead of crashing. No tracing: one loopback process, and a span per probe would cost more than it answers. The page also posts one Navigation Timing sample per load to `POST /api/perf`, which only logs it (`perf sample` line: ttfb, domContentLoaded, load, transfer and encoded sizes, type, save-data); it stores nothing and sends no fleet data.
- Desktop: `/ws/desktop` pipes raw RFB between the page's noVNC client and the machine's VNC server through `sortie ssh ID` running bash's `/dev/tcp` where bash is present, else a `python3`/`python` socket pump (probed by `command -v`, fails closed with neither; port from the server's `-rfbport`, else the lowest from 5900 to 5999 that listens on 127.0.0.1 or all addresses, as in `sortie screenshot`, else 5901). Dock tab per machine (keyboard and mouse), start page Desktops card (up to eight machines that are running or finished: the ticked machines when any are ticked, else the fleet list as filtered and sorted; low quality, opened on request; previews connect with `viewOnly=1` and the server drops RFB input messages on those sockets). noVNC is served from `/novnc/` as its own modules, not bundled. Seen working on Grok VMs (TigerVNC, no password, loopback); other backends show "no desktop" unless they run a VNC server without a password.
- Desktop tab tools: fullscreen, Ctrl+Alt+Del, send this computer's clipboard text to the machine, hand the desktop the keyboard (**Keyboard**; Ctrl+Alt+Shift takes it back), save a PNG screenshot.
- End a process: a button per row of the busiest processes sends SIGTERM through `sortie ssh ID kill PID` (`POST /api/sessions/:id/kill`, pid validated as an integer from 2 to 4194304, plus the `/proc` starttime when the client sends it), after a confirm.
- Commit diff: a commit id in the gauntlet panel opens `git show` from the machine in a terminal tab (`/ws/term?kind=show&mode=SHA`, 7 to 40 hex digits).
- Kernel log: `dmesg --follow`, falling back to `dmesg -w`, then plain `dmesg` (prints the buffer once), in a terminal tab.
- Idle gauntlet machines (running or finished, journal started, no review in flight, 0 tok/s) are named under the throughput on the start page.
- Shift-click on a fleet tick box ticks or unticks the range from the last clicked row; the Desktops card shows the ticked machines when any are ticked.
- Desktop tab Reconnect after the stream ends.
- TCP retransmits per second from `/proc/net/snmp` (`RetransSegs`).
- Threshold toasts for the watched machine: a filesystem at 90% or more, memory pressure at 10% or more, a new OOM kill; each once until it clears. OOM kills also appear as a reading under the memory chart, not as markers on it.
- Clone: machine action that prefills the launch form (checkout, backend, SSH host, profile, labels without those of `sortie compose`; a script has to be picked again, since `sortie ls` does not name it).
- Live kernel telemetry over one `sortie ssh` stream per watched machine: `/proc/stat` (CPU, per core, context switches), `/proc/meminfo`, `/proc/vmstat` (OOM kills), `/proc/net/dev` (throughput, errors and drops), `/proc/diskstats` (throughput, busy time), `/proc/pressure/*`, `/proc/net/sockstat` and `sockstat6` (TCP sockets in use), `/proc/loadavg`, `/proc/uptime`, `/proc/<pid>/stat` (busiest processes, CPU as the tick delta between two reads), `/proc/sys/kernel/*`, `/proc/cpuinfo`, `/etc/os-release`, plus GPU telemetry where present (`nvidia-smi --query-gpu`, `/sys/class/drm/*/device/gpu_busy_percent`). The server parses the raw files; the machine runs only `awk` and `cat` to print them, plus `df` and the capability-gated `timeout`/`nvidia-smi` GPU leg, because filesystem usage comes from `statfs(2)` and no `/proc` file reports it. `df` and the process walk run while `n < 2 || n % 5 == 0` (samples 0, 1, 5, 10, 15, ...).
- Terminal tabs: attach, logs, shell, session shell, kernel log, commit show, component update, and launch. They open beside the machine list, which keeps its height.
- Launch form over `sortie run --detach`, open until the server has taken the launch, with a refusal at the field it is about; profile arguments are entered one per line (each trimmed, blank lines dropped); custom profile scripts with an editor.
- Launch presets: the whole launch form saved under a name in this browser's localStorage; corrupt or wrong-shaped data yields no presets (`web/presets.ts`), and a non-empty stored value that parses empty refuses save, delete, export and import instead of being overwritten as empty (`storedPresets`/`refuseCorruptPresets` in `web/launch-presets.ts`).
- Launch copies: 1 to 20 machines from one spec through `POST /api/launch`, which dispatches through the provisioning queue (`Provisioning`, `src/provisioning.ts`, four copies at once by default), runs the server-built argv with `--detach` per copy (`launchCopy`, `src/copies.ts`), and reports each result, with failed copies as a toast and a count on **Queue** (`web/queue.ts`); one machine keeps its terminal tab. A terminal launch retried under the same per-submit key (`idem`) cannot provision twice.
- Profile panels: gauntlet, k0s, nomad, bench, geekbench, blender, custom scripts.
- gauntlet and microagent update check and update on a machine.
- Preflight (`sortie doctor`), prune, pull, release with a forced retry.
- Full (three.js on WebGPU or WebGL2, TSL shaders) and Plain (Canvas 2D, `web/viz/potato.ts`) graphics.

## Planned

### Telemetry

- Fleet-wide overview: one stream per running machine at a slower interval, so the topology can show every machine's load. Today machines carry their state and token rate (`web/viz/flow.ts` `picture`), and only the selected machine's route pulses at its network rate (`activity`, in full graphics only).
- CSV export of the history database (`SORTIE_MANAGER_HISTORY`, [metric history](metric-history.md), seven days retained per session). The opt-in database itself is built; export is not.
- Per-process detail from `/proc/<pid>/status`, `io` and `fd` counts.
- cgroup v2 view (`/sys/fs/cgroup/*/cpu.stat`, `memory.current`, `io.stat`) for docker `--image` runs.
- Network detail: tailcat relay latency (a timed `sortie ssh ID true`).
- A notification when a run exits (its `exit-code`). Browser notifications for fleet changes are built (Notify, above); threshold crossings still toast only.

### Fleet and topology

- Cluster edges: k0s workers joined to the same controller (`k0s kubectl get nodes` on a controller the user names), nomad clients to the same servers (`/v1/agent/members`).
- One station per relay once sortie reports relay identity. Until then, cloud machines appear under their backend as "tailcat relay". sortie has no relay option, and `ls -o json` reports no relay identity (`host` is `null` for tailcat machines).
- Cost and age: VM hours per backend and a reminder when idle time exceeds a set duration.

### gauntlet

- One-click hot reload status: the binary inode gauntlet watches, before and after an update.

### Launch and profiles

- Launch presets kept per repo (today they are one list per browser).
- Env file editor that writes mode 600 files outside the repo and never shows values back.
- Profile linting: `shellcheck` on custom scripts before save.
- Launch matrix: one profile across several backends or specs at once (bench across backends); copies of one spec are built.

### Access

- Read-only share link for a second person, limited to telemetry and excluding terminals.
- Phone layout with telemetry and release only.

## Not built, and why

- **Agent on the machine.** Every reading comes over `sortie ssh` from files the kernel already exposes; an agent adds a binary to install, update and trust.
- **Remote access to the manager.** It binds 127.0.0.1 only: its routes open shells on every machine in the fleet. Use an SSH tunnel to reach it from elsewhere.
