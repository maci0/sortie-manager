# Features

Implemented capabilities (with code locations) and planned work (with target `sortie`/kernel sources). Usage: [README](../README.md) and linked docs.

## Built

### Fleet

- **Machine list** (`web/app.ts`, `web/rows.ts`): Search across name, labels, repo, profile, backend, branch, state, host, ID, and gauntlet version; state filters, grouping, 5 sort orders; selected machine synced to URL hash.
- **Command palette** (`web/palette.ts`): `Ctrl+K`/`⌘K` finds machines, every action on any of them, and the dialogs, switches, filters, orders and map views of the page; runs them through the page's own controls, with their questions and refusals.
- **Start page** (`web/insights.ts`): Needs attention, throughput (listing running/finished idle gauntlet machines with 0 rate below), fleet breakdowns, session lifelines, or empty-fleet onboarding steps.
- **Map** (`layout`/`picture` in `web/viz/flow.ts`, `web/lanes.ts`): Adaptive layout and accessible tile button per machine; **Connections** gives each backend/SSH host a lane with reachability; 0-line mode labels on hover and selection.
- **Bulk actions** (`BULK_PARALLEL` in `web/app.ts`, `web/bulk.ts`): Pull, release, component check/update 4 at a time. Check/update skip stopped/failed machines; force release is single-machine only; update checks flag machines whose output includes `New release:`.
- **Activity** (`web/alerts.ts`): Diffs polls, retains 200 events in memory; <=3 attention-needing machines get individual toasts, >3 get a grouped count toast.
- **OS marks** (`web/distro.ts`, licenses in `NOTICE`): Per-distro icons with generic Linux fallback.

### Workload views and panels

- Per-profile tables, metrics, and summary figures (`profiles` in `web/profile-views.ts`; custom scripts use generic table). Column sort cycles descending → ascending → list order, missing values last.
- Views poll running/finished machines while open (paused when folded, tab hidden, or left). Sparklines average the last 24 rounds and reset when machine set changes.
- **k0s**: Counts peers per path fleet-wide; filter counts workers seeing each path (workers may match multiple); zero-traffic peers count as idle even with a home DERP region.
- **Blender**: Filter uses worker-reported state; summary total always spans all workers; progress measures started fraction of frame range (worker on final frame may still render).
- **Machine panel** (`src/probes.ts`): Single SSH probe per refresh—gauntlet (commits, dirty work, processes), k0s (kubelet, Tailscale paths, processes), Nomad (client health, servers, allocations), bench/geekbench (results), Blender (progress), scripts (exit code, `run.log` tail). Process args are redacted; gauntlet/microagent matched by command name.

### Gauntlet

- **Journal** (`src/gauntlet.ts`): Parses latest run `~/.local/state/gauntlet/runs/DAY/RUN.jsonl` for tokens, review outcomes, in-flight reviews, diff lines, and per-agent tokens; skips other sessions' directories on shared hosts; reads newest 5,000 events (flags truncation); skips and notifies if session env sets `GAUNTLET_HOME` or `XDG_STATE_HOME`.
- **In-flight reviews**: Also read from checkout `.gauntlet.lock` (journal records reviews on completion).
- **Token rate**: Output counter delta (`gauntlet_tokens_total`) >=1 min apart (`ratePerS`, `src/metrics.ts`), falling back to reviews finished in last 10 min.
- **`trend`** (`trend.ts`): Rate across last 36×10-min buckets from finished reviews (`null` before run start or beyond truncated journal).
- **Updates** (`src/components.ts`): Check/update gauntlet & microagent via `POST /api/sessions/:id/components` (returns last 20 lines, <=4,096 B) or terminal tab; concurrent identical requests coalesce.

### Telemetry

- One `sortie ssh` stream per watched machine (`src/stats.ts`, `src/collector.ts`) parses `/proc/{stat,meminfo,vmstat,net/dev,net/snmp,net/sockstat,net/sockstat6,diskstats,loadavg,uptime,pressure/*,<pid>/stat}` plus once-per-connection `/proc/sys/kernel/*`, `/proc/cpuinfo`, `/etc/os-release`. Per-process CPU uses deltas between reads.
- Filesystems via `df`; GPUs via `nvidia-smi` and `/sys/class/drm/*/device/gpu_busy_percent`. `df` and process walk run on samples 0, 1, 5, 10, 15, …; all other metrics every sample.
- Silent streams restart after `max(60 s, 2*interval + 30 s)` (`stallMsFor`, `src/collector.ts`).
- Notices fire once per episode at 90% disk, 10% memory pressure, or new OOM kill (`troubles` in `web/alerts.ts`, bounds in `pct.ts`).
- Process kill (`POST /api/sessions/:id/kill`) runs `sortie ssh ID kill PID` after confirmation (`PID` 2–4,194,304; verifies `/proc` start time when provided).

### Terminals and desktop

- **Terminals** (`src/termargv.ts`, `web/term.ts`): Attach, logs, shell, session shell, kernel log (`dmesg --follow` → `dmesg -w` → one-shot `dmesg`), commit diff (`/ws/term?kind=show&mode=SHA`, 7–40 hex), component update, launch.
- **Desktop** (`src/desktop.ts`, `src/desktopws.ts`): `/ws/desktop` tunnels RFB over `sortie ssh ID` via bash `/dev/tcp` or `python3`/`python` fallback. Port selection: `-rfbport`, else lowest listener 5900–5999 on loopback/wildcard, else 5901. Works with passwordless VNC (e.g. Grok TigerVNC); shows "no desktop" otherwise.
- **Desktop controls** (`web/desktop.ts`): Fullscreen, Ctrl+Alt+Del, send clipboard, keyboard grab (release via Ctrl+Alt+Shift), PNG screenshot, reconnect.
- **Desktop wall** (`web/wall.ts`): Up to 8 `viewOnly=1` previews on start page (checked running/finished machines, else first filtered/sorted); input dropped server-side.
- noVNC modules served from `/novnc/`.

### Launch

- Launch form (`src/launch.ts`, `web/launch.ts`) validates and builds `sortie run --detach` argv (profile args: one per trimmed non-empty line).
- Starts 1–20 copies via 4-slot queue (`src/provisioning.ts`, `src/copies.ts`, `web/queue.ts`); single copy can launch in terminal; idempotency keys prevent duplicate starts.
- Presets (`web/presets.ts`, `web/launch-presets.ts`) live in `localStorage`; unreadable storage blocks save/delete/export/import to prevent data loss.
- **Clone** populates form from existing machine (omits `sortie compose` labels; custom scripts must be re-selected since `sortie ls` omits script path).
- Custom profile scripts managed on disk (`src/profiles.ts`, `web/profiles.ts`).

### Metrics and logs

- `/metrics` merges fleet (`src/metrics.ts`) and process (`src/registry.ts`) metrics; unauthenticated serves process metrics only (no SSH):

| Series (`sortie_manager_*`) | Measures |
| --- | --- |
| `http_requests_total`, `http_errors_total`, `http_request_duration_seconds` | Requests by route/status class, 5xx errors, latency |
| `ssh_probes_total`, `ssh_probe_duration_seconds` | SSH probes by kind/outcome, latency |
| `ssh_probes_in_flight`, `ssh_probes_waiting` (+ `_by_kind`) | Active and queued SSH probes |
| `sortie_commands_total`, `sortie_command_duration_seconds` | `sortie -o json` calls by command/outcome, latency |
| `streams_total`, `streams_live`, `streams_refused_total` | Closed/live streams (telemetry/desktop/terminal) and 256-cap refusals |
| `logins_total`, `page_failures_total` | Login outcomes and page/asset/auth/WS/internal failure counts |
| `otlp_spans_total` | OTLP spans by outcome (`ignored` = other gauntlet/microagent spans) |
| `telemetry_alerts_total` | Metric-history alerts by kind |
| `unhandled_total` | Fatal uncaught errors by kind |
| `process_uptime_seconds` | Server uptime |

- Stderr logs JSON lines (`ts`, `level`, `msg`, fields; `src/log.ts`). `/api`, `/metrics`, `/healthz` carry `x-request-id` (honors valid caller ID), matching `rid` in request logs (`src/requestctx.ts`).
- `ready` logs active settings without tokens (`readyFields`, `src/cli.ts`). Failures (`ssh probe failed`, `sortie command failed`, `launch copy failed`) log command, exit code, duration; cached `ls` failures log `cached: true`; collector retries increment `attempt`; dropped OTLP spans log `OTLP spans dropped`; auth refusals log `request denied`.
- Page reports load timings once to `POST /api/perf` (logged at `debug`, not persisted).
- No server-side distributed tracing (single loopback process; per-probe spans cost more than value).

### Graphics & limits

- **Full** (`web/viz/gpu.ts`): three.js on WebGPU/WebGL2. **Plain** (`web/viz/potato.ts`): event-driven 2D canvas + DOM terminal renderer; renders initial paint before Full loads and stays default on 2G/3G or Save-Data unless overridden.
- SSH probes cap at 16 concurrent, 1,024 queued, 60 s wait (`SSH_PARALLEL`, `SSH_MAX_WAITING`, `src/server.ts`).
- Missing `sortie` aborts startup; if removed mid-run, requests error and sockets close while server stays up.

## Planned

- **Telemetry**: Low-frequency fleet-wide load streams for map visualization (currently map shows state/token rate plus Full-mode network pulse on selected route via `activity` in `web/app.ts`); CSV history export ([metric history](metric-history.md)); process `/proc/<pid>/{status,io,fd}` details; cgroup v2 (`cpu.stat`, `memory.current`, `io.stat`) for `--image` runs; tailcat relay RTT via `sortie ssh ID true`; browser notifications for `exit-code` and telemetry alerts (currently fleet state changes only).
- **Fleet & map**: Cluster topology edges (k0s via `k0s kubectl get nodes`, Nomad via `/v1/agent/members`); per-relay map stations once `sortie` exposes relay info (currently cloud machines group under backend as "tailcat relay" because `ls -o json` returns `host: null`); per-backend VM hours and idle reminders.
- **Gauntlet**: Hot-reload binary inode status before/after update.
- **Launch & profiles**: Per-repo presets (currently global per browser); write-only `0600` external env-file editor; pre-save `shellcheck`; multi-backend/multi-profile launch matrix.
- **Access**: Read-only share link (telemetry only, no terminals); phone layout (telemetry + release only).

## Not built, and why

- **Remote agent:** Kernel files over `sortie ssh` avoid installing, updating, and trusting another remote binary.
- **Non-loopback listener:** Routes expose fleet-wide shells; bind `127.0.0.1` only and tunnel over SSH.
