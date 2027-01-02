# Changelog

Consumer-visible changes per [Keep a Changelog](https://keepachangelog.com/); pre-1.0 minors may break (**Breaking**).

## [Unreleased]

- [Changed] The macOS binary is cross-compiled on Linux without AOT, because Bun's AOT compiler builds for its own platform only: 74.7 MB instead of 54.4 MB, and a slower start. It still refuses code from strings (`disallowCodeGenerationFromStrings: "strict"`) and is signed ad hoc. Releases no longer wait for a macOS runner. Linux binaries stay AOT.
- [Added] `Renew GitHub login` on Grok machines (`POST /api/sessions/:id/git-login`, needs a `sortie` with `git-login`): if GitHub refuses the login of a machine, starts a short agent turn and ends it as soon as the new login works, which then lasts about an hour. Asks first, and says whether the login was renewed or still works.
- [Added] `make build-macos` (`scripts/compile.ts --target=bun-darwin-arm64`) builds and verifies the Apple silicon binary on any host.

## [0.27.0] - 2026-12-30

- [Changed] Updated `three` and `@types/three` from `0.187.0` to `0.188.0`, and bumped `actions/download-artifact` in `.github/workflows/release.yml` from `7.0.0` to `8.0.2`.
- [Changed] Compressed repository documentation by 80% while preserving routes, limits, commands, and test-pinned invariants.

## [0.26.0] - 2026-12-28

- [Added] Command palette (`Ctrl+K`/`⌘K`, search btn): finds machines, actions (`logs`, `release`), dialogs/switches/filters/views via page controls (Release/Update/Prune confirm; stopped reasons); `Ctrl+K` stays in shell.

## [0.25.0] - 2026-12-28

- [Changed] `win2kcss` 0.14.0→0.15.0 (clear glyph, `base-select`, `--win2k-graph-grid`, 3px LEDs, `--win2k-etched-h`, `win2k-console`, `--sys-info-text`, spin btns, forced-colors); `/flight` ≥390px (<900px 1 panel, phone, labels, pan, cursors); colored reviews; nav icons 768–960px; Queue/Profiles/Nomad icons.
- [Fixed] `/flight`: airspace pointer/pan/zoom, `ttlSeconds`, history ranges/metrics, menu arrows/`Escape`, multi-byte IDs. Cockpit: px align, unified age, Resources `…`/`n/a`, History midnight/edges, % decimals/share, folded/phone (Kernel log/Rename/launch), empty proc `n/a`, 1 telemetry alert, phone errors, header elision/no overflow (Nomad/200%)/528–710px gap, map notes/rates, 1-row actions (Release right), workload ≤1500px, fleet bars, focus/hover, term font/wrap, Agents scroll, print/forced-colors, 44px targets, Win2K.

## [0.24.0] - 2026-12-27

- [Changed] `win2kcss` 0.12.1→0.14.0 (`:where()`, `--win2k-progress`, `[data-kind]`/scrollbars, a11y, `web/win2k.css` `[aria-current="false"]`/`#troubles`/Resources sort); `/flight` O(1) idle (8.6ns @512), 7 `exp`, trails, `CURVE=2`, deferred `Scene::index`, `request_repaint_after`, `callout_cache`, `kv_row`, 0.5x WebGL2 (WebGPU 4x MSAA+bloom); orbit 4.60→0.10ms, replay 5.10→1.80ms, click 4.90→1.20ms.

## [0.23.0] - 2026-12-27

- [Changed] `/flight` clicks (p50=0.60ms, min=0.40ms): 3D+bloom blit, `SceneDraw.poses`, MSAA/bloom, `Scene::pick_best`/`Scene::index`, `egui::Galley`/string caches, no anim delay, deferred I/O, `wasm-opt -O3`.
- [Added] `/flight` parity & <20ns core (23 ops, `Core::apply` 18-op bitmask, `Query::new`): Launch (`localStorage` presets/Clone/scripts/copies/TTL/rendezvous/hold/labels/args/keep), Resources (`R`), Queue, Preflight/Recover (`sortie doctor --all`/`recover --scan`), Profiles/Artifacts/Timeline/Logs/History/Nomad/Activity, Rename/Kill/Force Release (`--force`)/Prune, bulk Pause/Resume/Recover, Desktop, Paseo (`paseo`), Grok usage, `dmesg`, hash, `L`/`T`/`R`, Palette.

## [0.22.2] - 2026-12-26

- [Changed] Prebuilt `/flight` (`flight/dist/`, fat-LTO, `wasm-opt -Oz`) in repo & AOT.

## [0.22.1] - 2026-12-26

- [Fixed] `/flight`: `assetResponse` (`ETag`/304/`guarded`/`IS_EMBEDDED` 404/CSP `style-src-attr 'unsafe-inline'`), WS `Closure::forget`, `AbortController`, gen guards, 401, `?profile=` on `/api/sessions/:id/probe`; `term.rs` `Ctrl+<key>`/`LayoutJob`/paste; `AlertDialog.confirm`, `Op::AskSelected`, `Core::ingest` (`NaN`/`Inf`/UTF-8/NUL), `Trail::draw`/`scale`/`Lens`; WebGL2 `max_texture_dimension_2d`/MSAA/`Targets::drop`; WGSL `w=0`/OOB/near-clip; `#flight-status`; `scripts/flight.ts` (`--locked`, `wasm-opt`).

## [0.22.0] - 2026-12-26

- [Changed] `win2kcss` 0.10.1→0.12.1 (`win2k-core`/`displays`/`native`), `web/win2k.css` `--win2k-graph-grid`/LEDs/checklist/MMC/status/`.render-mode`/badges/`--win2k-px`/thumbs.
- [Added] `/flight` (`bun scripts/flight.ts`): Rust/`egui`/`fastframe-ui`/`wgpu`, <50ns core, 3D/bar/line/top-down, `/ws/stats`, `vt100` `/ws/term`, palette, bench.

## [0.21.0] - 2026-12-26

- [Changed] Win2K CRT (#000000/#006800/#00ff00/#ffff00, CPU/Mem LEDs); condensed docs & `AGENTS.md` rules.
- [Fixed] Win2K gaps, `:focus`/bevels (Prune), splitters, 13×13 checkboxes, 4px meters, `#ifaces`, ListViews, VGA 16-color bars, dock seam.

## [0.20.0] - 2026-12-26

- [Added] `sortie` 0.37–0.39: Grok `--no-hold`/`--hold` (`launchArgv`/form/presets), `POST /api/sessions/:id/{pause,resume,rename,recover}`, `GET /api/recover` (`sortie recover --scan`), `GET /api/sessions/:id/usage`, `GET /api/doctor?all=1` (`sortie doctor --all`), `QueueWatch` warnings; lazy Win2K (`win2kcss` 0.10.1).
- [Fixed] `DESKTOP_SCRIPT` VNC IPv6 (`[::1]`, `::ffff:127.0.0.1`) + 127.0.0.1/0.0.0.0/`::`.
- [Changed] UI speed: no transitions/reflows/`FormData`/GPU `setSize`, containment, warming, sync paths, cached dialogs/start, O(1) topology, unload Win2K.

## [0.19.1] - 2026-12-25

- [Added] Header `sortie X.Y.Z · manager A.B.C` (`managerVersion` on `GET /api/meta`).

## [0.19.0] - 2026-12-25

- [Changed] Rollup of 0.18.1–0.18.5 perf, macOS `SIGHUP`, dedup.

## [0.18.5] - 2026-12-25

- [Changed] Perf: `parseInstantMs` 4×, `hasInvisible` 6×, `collectorScript` POSIX `awk` (13→1/7→1, -92.3%), `parseProcs` 2.5×/2×, `metrics.ts` 2–2.3×, `truncateUtf8` 5.2×, `pruneWorkload` `INDEXED BY history_host_at` (142×/1,510×, v1), `WeakMap` `compareCreated` 32×, `document.hidden` defer, dedup.

## [0.18.4] - 2026-12-25

- [Fixed] `hangupIgnored` reads `sigaction(SIGHUP)` via `bun:ffi` on non-Linux (`nohup`/`trap "" HUP` macOS).

## [0.18.3] - 2026-12-25

- [Changed] `ProcsTable` + top-8 `busiest`/`nonNegDiff`, `scanLabels`, backward `@@reviews` (1.68×), `server.ts`/`backoffMs`/`pollTimer` dedup.

## [0.18.2] - 2026-12-25

- [Fixed] `hangupIgnored` probes `SIGHUP` via `/bin/sh` on non-Linux (vs Apple `ps -o sigignore=`).
- [Changed] Hot-path opts (`readJournalFrame` `Int32Array`, 17 guarded `.replace`, `fastCounterValue`) & dedup.

## [0.18.1] - 2026-12-25

- [Fixed] `watchHistory`/`/ws/stats` `detail` (`summary=watch` kept); `parseSample` bad ifaces & missing `TCP6:`→0; `counterSum` tab; `visibleMemo`/`updateSubmits`; `refreshTimeline` `#job-timeline-refresh`; `sizeKiB===0`→`NaN`; `componentsValue` `JSON.parse` (exit 1); `sendExit` timers; `/fonts/*` 1 handler; chips `n/a` pre-poll.
- [Changed] Perf/power: top-8 `busiest`, `collectOutput`, `FrameSplitter`, `GET /api/sessions` cache, ETag/304 pre-compress, skip suspended `nvidia-smi`, POSIX `awk` vs `dd bs=1 count=200000`, `tail -n 200`, `wait -n`, `Collector` 5s→60s, 15s `history.ts`, rAF `#fleet-filter`, hidden pause, 2s vs 100ms `:active`, dedup.

## [0.18.0] - 2026-12-25

### Breaking changes

- [Breaking] `/metrics` per-kind probe gauges renamed: `sortie_manager_ssh_probes_in_flight_by_kind`, `sortie_manager_ssh_probes_waiting_by_kind` (fixes `sum()` double-count); update `{kind="..."}` queries; unlabeled total unchanged.

### Start page and machine list

- [Added] `1 failed` alarm; 6h/10m Throughput chart (1/2/3h young, peak, pointer/arrows, gaps); pressed buttons.
- [Changed] Trouble→detail start (attention/throughput/mix/sessions; no ring/cards), fast/med/slow, 1 stats card; +50% denser list (hoisted repo/branch, mark checkbox, bottom bulk bar); static shapes (disc/ring/diamond/bar), "finished"/"unknown"; docked notices (Open/close, height-counted); workload tables (`exited 0`, kubelet/peers/allocs/bench/gauntlet/k0s, summary/fallback/narrow+vertical k0s); Resources sort (no state/session/GPU); alert amber/red (90% disk/10% mem); uniform bars/time (+DST TZ)/16&32px mark; empty "No machines yet"+launch; stale-since+cause.
- [Fixed] Sortie subtitle; labels not colors; stable layout/hover; stopped gauntlet clears stats/missing; skipped/other reviews; dbl-click/`#<id>` on fail; 2nd line/short hosts (`build-01`)/thousands/`<1/s`/frame 97..250; Resources filter/unresponsive; Activity dup; notices defer/separate/dedup; blocker copy; bulk bar/IDs/Prune/hover/unlit Release; focus/sticky/SR/>=44px/contrast/print/200%+skip.

### Page of a machine

- [Added] Attention list (failed/gone run, full disk, mem pressure, lost telemetry); stopped/failed actions+timeline; <=6h trend+peak.
- [Changed] 4 charts fit 1440×900 (mobile first); grouped actions (Release apart, disabled focusable+reason); charts: scale/axis/latest/gaps/cores/cache mem/quarters/`1m`/`5m`/`15m` load, no absent GPU; gauntlet/k0s headers, `1h 30m` (`n/a`), "none found"; Artifacts KiB/MiB+name.
- [Fixed] Stable load (`…`/`n/a`)/sticky results; responsive finished/unqueryable; gone/unknown runs; Refresh/refused-release re-read; stopped/restarted/unstarted telemetry ("No telemetry"); Force release only on refusal (dropped/external); copy (no "idempotency-key"); missing `ps`; Artifacts Py3.6/RHEL8, `~/.sortie` link, 65s, size/binary/depth; Paseo `$HOME` link/logs/Start wait/stop on `ls` fail/errors; select/wrap/200%/ticks/GPU cap.

### Map

- [Changed] Station+airway/group, angled climbs (state tip/review slices), throughput airway, 3→0 labels (no "more"), 3D Full/flat Plain; selection lights path; scaled text; header scale/fastest/`n/a`; compact 0-rate.
- [Fixed] Constant height; collision suffixes; hover re-layout; Connections all sizes; gauntlet `n/a`; Full net pulses, manual slow/Save-Data, no GPU-loss Plain persist; terminal bar; width trim, Escape/hover, idle stop, no flicker.

### Launch and queue

- [Added] Queue pending/failed badge; failure notice (checkout+reason).
- [Changed] Checklist form (collapsed/optional/Launch summary); terminal on sortie start; queue folder bars; Preflight verdict→fail→warn→pass; scrolling dialogs (mobile full).
- [Fixed] Error keeps form/focus, `dir`/`labels[1]` labels, omitted SSH host (`SORTIE_HOST`/`config.yaml`), emoji (`❤️`/`1️⃣`), >4000B check, cleared fields/keep-VM, vanished profile/backend/preset; lost-conn warns running+new machines (cancel/fail), reload+Attach/budget-retry no dup, unreachable "nothing launched", coalesces launches; `SORTIE_MANAGER_MAX_MACHINES` single-counts+frees cancelled; Cancel count; bg finish keeps view/form/focus; `gh` `signal: killed` unredacted; Clone drops `sortie compose` labels/keep-VM, missing plugin; plugin≠SSH; IME/held Enter; presets Unicode/invisible/field/inline; Profiles closed/reload/saved Delete/no `con`/`aux`/`com1`/link/no dual; Preflight tracks machine+stale dim; Nomad tail (not 16 KiB)+long lines.

### Terminals and desktop

- [Added] Keyboard desktop: grabs keys, `Ctrl+Alt+Shift` releases.
- [Changed] Terminals dock beside list (1440×900; external scrolls); unified tab.
- [Fixed] Scroll+unfold; on-page errors; desktop fail (key confirm/silent accept/auth/60s); clipboard empty+non-Western `?`; view-only >4 KiB; Show desktops no ticked running.

### Telemetry and history

- [Added] `GET /api/gauntlet` per-run/fleet `trend` (36×10m, oldest-first, `null` unknown)+`trendSpans`.
- [Changed] History lane/session on shared axis/scale, names, playhead (alert jump), 0–100%, `48 MiB/s`; `--verify-history` `0600`; Full old samples bright.
- [Fixed] SQLite <3.51.3 WAL loss; History peak/unweighted mean/>30s joins/order; hung net/FUSE drops own rows (no re-alert); `overlay` root once (no `/etc/hosts`, `/dev/termination-log`, automounts, `composefs`); spaced shares (`//nas/Media Files`); empty disks no re-alert; `nvidia-smi` >1s; no Proxmox/Incus/ZFS/bcache/`nbd` dup; Errors & drops on container start; container ages+neg-mem `n/a`; gauntlet user-port; >512 LRU; stalled telemetry logs once.

### Server and security

- [Security] Redacts `DB_PASS`/`SMTP_PASS`/`MYSQL_PWD`/`--passphrase`/`curl -sSu`/`--proxy-user`/spaced args, xAI/Tailscale/Google/GitLab/npm/HF keys, full/prefixed/joined/mid PEMs, URL passwords pre-trim (keeps tokenizer/keyboard/`KeyError`/"deploy key"/"ssh-agent keys"/`OLD_PWD`/`TESTS_PASS`); hides values under valueless YAML/INI (`credentials:`, `secret_key =`, `password: |`) in artifacts/Nomad; redacts `*api_key*`/`*access_key*` `/metrics` labels; 7d expiry counts Linux sleep.
- [Changed] Full-page sign-in (line→mark, red diamond=refused, amber ring=action, restart cmd); TTY note+concise arg errors (pipes ok), `NO_COLOR`, 80-col `--help`.
- [Fixed] Shutdown: sortie >=0.33.1 rollbacks, kills read-only `sortie` (`ls`/`status`/`info`/`history`/`doctor`), term close=Ctrl-C (not `make run`; `nohup` ok); `SORTIE_MANAGER_PORT=80`; <1024 bind err; `make run`/`bun start` pass `LC_ALL`/`TZ`; signed-out/cross-site/7d-expired page; Try again keeps token, 10-fail/60s+JS, Back no loop; 1d font revalidate; kill/journal/metrics refusals; bad JSON/UTF-8 no echo; `GET /api/logs` `more` (>100); SSH queue full; single `sortie ls` fail log+idempotent joins omit `launch budget refused`; `sortie_manager_page_failures_total` HELP adds refused sign-ins+failed WS.

### Documents and tests

- [Changed] Boundary threat model, `SECURITY.md`, symptom-first [recovery](docs/recovery.md) (preset restore), README+screenshot.
- [Fixed] Demo >20 machines <=100%.
- [Internal] Lazy `web/launch.ts`+`web/launch-presets.ts` (-11 kB); scoped CSS; 2–8h demo journals; comments/tests.

## [0.17.0] - 2026-12-24

- [Added] `sortie` 0.34.0-0.36.0; Desktop/previews detect portless VNC (`Xvnc :2`, 5900-5999 on `127.0.0.1`/*, was 5901); logo opens start page (clears filters, keeps terminals; middle-click new tab).
- [Fixed] Clone `sortie compose` (0.36.0+ `profile_name`) prompts/preselects script; macOS k0s Tailscale/exit (`cut` newline) & single history file on stop (no `metrics.db-wal`/`-shm`, `docs/recovery.md`); terminal >=4.5:1 contrast, Plain min font, rejected omits Shell; refresh-safe clicks; `#<id>` reuses tab, skip link keeps machine, single GPU-loss notice; wrap errors/names; full print, dark plate.
- [Changed] Active Full/Plain outlined.
- [Internal] `make test-browser`/`.tool-versions` pin uv 0.14.0 (was 0.13.15).

## [0.16.0] - 2026-12-24

- [Breaking] `sortie` inherits `XDG_CONFIG_HOME` (`$XDG_CONFIG_HOME/sortie/config.yaml`); use `SORTIE_MANAGER_PROFILES_DIR` for profiles.
- [Breaking] Login link prints to stdout (fixing `sortie manager` since 0.11.0); scripts read stdout; stderr omits token (`src/server.ts`).
- [Security] Reject Nomad jobs with `id`+`ID`; refuse cross-site `POST /api/otlp/v1/traces` before 10/60 s throttle (`src/server.ts`); <10 ms redaction (was quadratic, 64 KiB-1 MiB); strip ANSI/`tput sgr0` shift-in; redact before truncating (probes/`sortie`/desktops/copies/artifacts, Paseo 256, streams 2,048, journal/scrape/kill 1,000).
- [Security] Redaction adds `ghs_APPID_JWT`, userless/`@`-password URLs, `nomad acl` `Secret ID`, `Authorization` (`ApiKey`/`Key`/`Bot`/`Negotiate`, `OTEL_EXPORTER_OTLP_HEADERS`, Go/Python/JSON/`\r\n`), quoted/truncated/escaped/shell/`shlex` values/keys (JSON/Python/Ruby/`os.environ`), split-argv, shell arrays, `Env[TOKEN]`, npm `_authToken`, `curl -u`, `\n` tokens/`Bearer`, decoy flags/`=`/`\`-wraps, adjacent/nested.
- [Fixed] Paseo/`/metrics`/OTLP: pruned/removed sessions stop Paseo (16-slot/port); `/metrics`/tok/s parse gauntlet 1.66.0+ exemplars, fix freezes (long numbers/padded labels/unclosed braces/CR-HELP), drop overflow floats/`__name__`/bad bounds/empty histograms-summaries/colliding `machine`+`repo`+`exported_*`, `\r` escaping, unify families, dedupe series, sort buckets/quantiles, linear `h_sum`, >100k samples, `# HELP` `sortie_manager_machine_info`; OTLP uppercase hex & non-review/agent spans=`sortie_manager_otlp_spans_total{outcome="ignored"}` (not `dropped`).
- [Fixed] History/alerts: evict oldest at 256 MiB; hourly 7 d prune ~10 ms (was ~11 s/machine), O(1) inserts; post-restart disconnect alerts despite 7 d recovery; active alerts on `SORTIE_MANAGER_ALERT_ROUTES` `history`->`log`; reject dangling `SORTIE_MANAGER_HISTORY` symlink (exit 2); `--verify-history` no `-wal`/`-shm`, macOS read-only.
- [Fixed] Server/auth/CLI: unkillable probes +2 s; survive broken log pipe; shutdown kills `sortie ssh`; dup SIGINT waits; no double-kill timed-out groups; stopped streams log info/`outcome="ended"` (not 137); mid-paste=1 warn; expired (>7 d) sign-ins in `sortie_manager_http_requests_total`/logs; cookie `sortie_manager_<port>` (`sortie_manager` kept); overlong `/novnc/` 404+headers; `make demo`/`SORTIE_MANAGER_SORTIE` spaces; standalone `--help` `sortie-manager`; Prune `--yes` `sortie` 0.32.0+ (0.31.0 kept; swap warn); SSH queue 512 (>264 gauntlets tok/s); `SORTIE_MANAGER_MAX_MACHINES` refuses unreadable `sortie` (>0.33.0) sessions (`GET /api/sessions` `warnings`/logs/banner); queued warnings.
- [Fixed] Idempotency/launches: dup ops join >10 min in-flight, window starts on finish, no early eviction; finished keyed retries return own reply; failed update keeps lock; tab close stops 30 s kill (launch 65 min, update 10 min); launch timeout 10->65 min (sortie 60/15 min `shell`); exit 1-127/Ctrl-C (130, cancelled) frees key (signal retains); re-submit after cancel starts; joined detached=`joined` (`POST /api/provisioning`) & keeps form; multibyte >16 KB URL (4,096 chars); failed launch keeps error past 256 KiB; unreadable dir named; reuse keeps key.
- [Fixed] Probes/workloads: keep `tokens_per_s`/`total_tokens`, booleans/`null`, `sortie` errors; parse JSON before redacting (Tailscale/Nomad/Result); missing newline/`@@`/CR (`tqdm`)/multi-MB (100 KB log, skip Result >1 MB); bypass `http_proxy` localhost; dead tmux=`n/a (no tmux session)`; `bench`/`geekbench` measurements & >2^53 ints; k0s drops probe shell/missing Tailscale, `n/a` unreadable dir, strips version warn, `not connected: NeedsLogin`/`Stopped`, status 400 KB->2 MB (>300 peers); gauntlet BusyBox `ps` STAT, shared-SSH isolation, no `index.lock`, `n/a` bad checkout, ignores `status.branch`, `.gauntlet.lock` in-flight; Blender 5/per-session frames; update Ctrl-C kills GNU `timeout`; dedupe NVMe (`nvme0n1`/`nvme0c0n1`) & bridge/container/VPN/`vlan*`/`macvtap*`; ignore FUSE snapd/AppImage `/tmp/.mount_*`/`iso9660`; disk % `used/(used+avail)` (ext4/btrfs); TCP IPv6 `[::]`; whole-MiB VRAM.
- [Fixed] Nomad/profiles/desktop: catalog `null` `Stop`/`Namespace`/`Region` & `"Stop": false` (`true` refused); worker HTTPS/TLS+ACL & `NODE_NAME`/ID; unreachable <=8 s; log/artifact survive unclosed OSC/double-UTF-8; `.trash/` newest disk stamp (32-copy), refuses FIFO/dir/device, no partial trash, multiline/tab `--message`, symlink targets, invalid `.sh` logged (`src/profiles.ts`); `Permissions-Policy` fullscreen/clipboard-read (drops `bluetooth`/`interest-cohort`); view-only VNC handshake; dead VNC <=1 s; non-5901 zsh; Python bridge multi-MB pastes/post-suspend writes; input bypasses updates; password/refused/stopped desktops report reason/close previews.
- [Fixed] Terminals/graphics: input bypasses backpressure; xterm >50 MB drops oldest; Plain/no-WebGL2 font/24-bit/cursor/selection/scrollbar (CSP); connecting/hidden resize; Firefox delayed close (data/2 s); 2-cell emoji; IME/dictation/picker; refused show reason (256 cap/spawn/active); tab close keeps focus; scrollable strip (>9 tabs); narrow SR width; disconnect keeps focus. Full: ~90 MB/h+0.3 MB/redraw leak, flicker, idle 20-30 fps, 30 fps pulse, joins, >12 host merge, RTL tok/s; map wraps >18 hosts; Plain behind squares, outline, print; forced-colors dark canvas/terminal/focus; reload/Back restores topology; Plain memory fallback.
- [Fixed] UI/a11y/assets: transitive chunk hashes; stale reload prompt; sign-in `#<token>` (44 px); `make sbom` CycloneDX 1.6 (`bom-ref`, `excluded`/`cdx:npm:package:development`); stalled polls (>2 min), background Notify/blocked perms; refused/closed telemetry keeps reason & resumes; post-launch skips 15 s cache, keeps selection; action timeout >20 min; cross-machine toasts/status; stale state cleared; Launch/Clone resets (Clone: 1 copy, no TTL, prompts script/SSH user, `n/a` Checkout for `sortie session import`, warns profiles/rendezvous, keeps draft/Keep-VM); Nomad keeps log/task, replays keys, resets Read log; Artifacts/Preflight reset; presets trash (>=2 overwrites, 200 cap); "Select all visible" skips folded; `no repo` filter; `owner/repo` dups; weekday activity; 6-state colors/singular; hide empty gauntlet totals; repeat chart error; keep filters/unsaved/sort/scroll; stop 2 s rebuilds & End click loss; focus/scroll, confirm Enter, `list` roles, Escape count, SR errors/no 1 s spam, wall label, splitter arrows/ARIA, <=768 px heading, responsive/44 px/6 rem/forced-colors/reduced-motion.
- [Internal] `redactedTail`/`redactedHead` (`src/redact.ts`); `scripts/demo-sortie` `sortie` 0.33.0 (`tailcat`, `prune --yes`, `shell` `disabled`, schemas, process starts, terminals/artifacts/budget); curves/pulse `web/viz/model.ts`->`web/viz/flow.ts`; dead code/CSS/comment cleanup.

## [0.15.0] - 2026-12-23

- [Breaking] Dropped pre-0.17 `sortie up`/`--profile-file`; requires `sortie` 0.31.0+ (`sortie run`). `--rendezvous=boot` `grok`-only (with `tailnet`); no-arg profiles (`shell`, `docker`, `geekbench`, `code-server`, `devcontainer`, `jupyter`, `ollama`, `paseo`, `playwright`, `postgres`, `redis`, `vllm`) reject extra args; demo `0.31.0` `run`.
- [Fixed] CSP `data:` images, drop `ws://[::1]:<port>`; reuse early fetches; `make test-browser` `uv --version` target, drop conflicting flags, fixtures (`sortie ssh <id> -- <script>`, `sortie history -- <id>`).
- [Changed] Plain punctuation/deduped copy; Nomad constraint without count=`n/a`.

## [0.14.0] - 2026-12-23

- [Changed] Bun 1.5.0: `bun check`/`lint --max-warnings=0`/`fmt` `--no-script` (`bunfig.toml`, dropped `typescript`/`@biomejs/biome`); Bun 1.5 APIs (`CryptoHasher`/`gzipSync`/`zstdCompressSync`/`stripANSI`/`concatArrayBuffers`/`randomUUIDv7`/`file().bytes()`/`JSONC.parse`/`Uint8Array` base64/hex).
- [Added] AOT binary (`make build`->`dist/sortie-manager`, `scripts/compile.ts`/`src/embedded.ts`; `aot: true`, `trim`, `disallowCodeGenerationFromStrings: "strict"`, `functionSource: false`) embeds web/fonts/`xterm.css`/`@novnc/novnc`/version (zstd-19).
- [Added] `sortie` 0.28/0.29: `GET /api/doctor`/Preflight `host`/`provider`, exit-1 `kind: "check_failed"`; `parseSchema`/`launchArgv`/Launch/presets `--name`/`--label`/`--rendezvous` (`ntfy`/`gitref`/`tailnet`), `--env-file` (`gauntlet`), reject `--image`/args (`docker`), args (`shell`), `--message` (`ssh`/`provider`); `Labels` card/chips; `POST /api/sessions/:id/pull` 20 min (`PULL_TIMEOUT_MS`); Nomad `job/<id>/allocations` 64 MiB (`MAX_NOMAD_ALLOCS_BYTES`).
- [Fixed] `sortie` 0.28 argv (`ssh <id> -- <script>`, bare `ssh <id>`, `port <id> <local>:<remote>`); strip `format("woff")` (`src/page.ts`); macOS `--backup-history`/`--verify-history`; leading `--` exit 2.
- [Fixed] Server: redact `gh*`/`sk-`/`xox*`/`AKIA`/`ASIA` on `/metrics`, drop remote `sortie_manager_*`; `# TYPE` `sortie_manager_ssh_probes_waiting{kind=...}`; `FileSink` rejections; collector retries/stall pause; `/ws/launch` `idempotencyKey` release, `POST /api/prune` `op:prune`, skip gzip on binaries, atomic `pageHtmlCache`; key identity before hash join; Paseo CRLF; `launchCopy` 256 KiB; untagged trash before `_000001`.
- [Fixed] UI/visual: desktops toggle outside `<summary>`, preset count, blank profile, `select()`/`changeView()`/`syncLaunchStale()`/`act("clone")`, kill tracking, opener focus, finite guards, `#run-traces`, `visibilitychange`, `Dock.close()`, desktop note IDs, toast timer, `Home`/`End`, `#worker-paths-checking`, `.facts.wide`/`.commits li`/dialogs, scope inset, label clamp/ring (`gpu.ts`/`potato.ts`); unified grid, square markers, opaque gridlines, cyan readings-only, right-aligned/`n/a` tables, lazy `web/panels.css`, stable dialogs, header version, forced-colors.

## [0.13.0] - 2026-12-13

- [Changed] Redesigned workspace/topology/telemetry/dialogs/sign-in; divider handles; scoped/clearable filters; visible/hidden bulk counts.
- [Added] On-demand refresh, last-updated, telemetry jump, group tracing, rate bars, meters.

## [0.12.0] - 2026-12-13

- [Changed] Redesigned cockpit/sign-in; group connections (small fleets), compact rows (larger/narrow).
- [Fixed] Validate tagged changelog directly so pending edits can't mask releases.

## [0.11.0] - 2026-12-13

- **Breaking (SBOM regeneration):** direct `bun scripts/sbom.ts <path>` over an existing file now exits 1 (`wx`, `0600`, `EEXIST`, no symlinks), refuses bare clones lacking `node_modules`/package `license`, fsyncs file+dir, emits 128-char hex SHA-512, non-SPDX licenses as `name`, `SOURCE_DATE_EPOCH` (default 0) mtime, pinned Bun in `metadata.tools`, dev deps as `development`, PEP 723 pins as `excluded`, and fixed `@types/three` aliased purls. `make verify` now re-runs over an existing `sbom.cdx.json` (`make sbom`/`bun run sbom` `rm -f` first).
- **Security & redaction:** `Host`/`Origin` allowlist folds ASCII case and admits `[::1]:<port>`; `/healthz` adds `nosniff`, `DENY`, `no-referrer`, denied permissions; document CSP drops unused `img-src data:`; artifact downloads send `default-src 'none'`; OTLP bearer keeps its own digest if equal to session token; `/ws/launch` caps UTF-8 query specs at `MAX_BODY_BYTES`; redacts gauntlet `byAgent`, telemetry `comm`/df/host info, JSON probe fields, non-object terminal frames, and credential-named fleet `/metrics` labels (`*_type` exempt). (See Breaking changes below.)
- [Fixed] **Config, launch & Nomad:** Refused flag-like `SORTIE_MANAGER_SORTIE`, symlinked `HISTORY`, loose `PROFILES_DIR`, malformed `sortie schema`, symlink/null-job Nomad catalogs, and port-in-use bind misattribution (`cannot bind`); `Provisioning.claimHash` claims NFC-folded launch spec hashes pre-await across HTTP and `/ws/launch`; terminal launch/components heartbeat (`DedupLedger.refresh`) and replay under `idem`; `DedupLedger.guarded` coalesces all keyed/unkeyed actions; browser drops held pull/kill keys when machines leave.
- [Fixed] **Bounds & streams:** 30 s `termStall`; `cancelReader` + parked-idle clear on close/shutdown (`stopAll` logs `shutdown cleanup failed`, exit 1); `streams_refused_total{kind="stats"}` on collector re-claim; identity-evict collectors on replay-send fail/45 s idle park; 10 min HTTP + remote `timeout` on components; 8 s per-chunk Nomad idle deadline; profile trash high-water cap 1024; `TELEMETRY_BUFFER_MAX`; `MAX_TIMER_MS` validation/chunking across timer consumers.
- [Fixed] **Remote POSIX, telemetry & history:** BusyBox-safe `collectorScript` (`LC_ALL=C`, wrapped `df`, ARM64 `CPU implementer`, EOF-no-newline GPU sysfs, strict PSI `avg10`, no negative/torn rows, missing `oomKills`/PSI preserves guards); bare-`ps` `PSLIST` leg, POSIX `awk`/`dd` (no `grep -o`/`head -c`), `wget -O -`, `dmesg --follow || -w || dmesg`, CRLF-safe Paseo, RFB `SetExtendedDesktopSize` byte-6 count. Gauntlet: 0-token `0 tok/s`, overflow-safe means, µs/ns epochs. `promTs` drops negative/far-future/ambiguous stamps; `AgentTraces` sweeps FIFO head, read-only null-proto `summary()`, drops colliding mismatched `spanId`. History: alerts join sample txn, `ORDER BY seq` restart priming, monotonic orphan sweeps, LRU 512-incident cap, last `" is "` mount split, idempotent 15 s workload buckets, PK-seek sessions list, offline `--verify-history`, `PRAGMA foreign_key_check`. Presets: export/fatal-UTF-8 import + 8-deep `.presets.trash` refusing corrupt store/trash.
- [Fixed] **Text, CLI & observability:** `codepoint()` ordering across metrics/config/profiles/Nomad/UI; `headGraphemes` limits; `hasInvisible` (incl. CGJ/fillers/bidi/BOM); C1 strip; single-decode URL segments; RFC 5987 `Content-Disposition`; `EiB`/`T` units; `bindProcessContext` background logging; `unhandled_total`/`page_failures_total`/`ssh_probes_waiting{kind}`/421+denied RED metrics; `routeOf` any-length profile names; `/proc/self/cmdline` `--` recovery + near-miss `suggestedFlag`; EPIPE-safe help/version.
- [Fixed] **Graphics, perf, UX & a11y:** Square cockpit geometry, `COLORS.trace3`, 1200×630 `og:image`; GPU pulse-phase hold, async `renderer.dispose()`, `onDeviceLost`/`onError` fallback, `disc()` radius, `watchScale` repaint, overflow-safe `link()`; `HEAD` on assets, wildcard `Accept-Encoding: *` (first coding wins), sync zstd/gzip preferred on JSON, `immutable` fonts, lazy `wall.ts`/`potato.ts`, hover-warmed terminal, single-read `panes.ts` layout; target-naming loading copy, in-place overflow/recovery, `aria-busy`, full `title` on clipped labels; a11y rounds 12–18 (3:1 `--hair`/`--grid`, `lang="und" dir="auto"`, 44 px/24 px targets, 200% zoom, `inert` thumbnails, topology/xterm announcements).
- [Internal] **Modules, fuzzing & CI:** Extracted leaves `src/{argv,cli,error,httpbody,launcherror,pid,requestid,termargv,timers}.ts`, root `{codepoint,grapheme,invisible,launchlimits,pct}.ts`, `web/{mean,timers}.ts`; closed `StatsMode`/`StreamKind`/`SshKind`/`MachineAction`/`MachineState`/`LOG_LEVELS`; deduplicated helpers + `fake-timers.ts`; injectable clocks/timers + 10+ seeded fuzz suites (`fuzzIters` refuses 0); `skipLibCheck: false`, `minimumReleaseAge = 604800`, empty-tree frozen `make install`, `--no-env-file` gates, `tests/preload.ts`, hermetic `make test-browser`, `runs-on: ${{ matrix.os }}`, SHA-256 shellcheck, `!cancelled()` SBOM upload, docs reconciled.

### Breaking changes

- **Breaking: history databases are schema-pinned, with a one-release compat window for pre-pin files.** Before: 0.10.0 opened any `SORTIE_MANAGER_HISTORY` passing `quick_check` (`user_version` 0). After: mismatched `user_version` vs `HISTORY_SCHEMA_VERSION` (`src/history.ts`) aborts startup; `backup()` re-checks written bytes. Migration: 0.10.0 v0 files with exact tables (`history_host`, `history_workload`, `history_alert`) is adopted and restamped on first open (warn logged); other v0 or incompatible files refuse—restore a matching snapshot (`docs/recovery.md`).
- **Breaking: `DELETE /api/sessions/:id/paseo` now requires a paseo session in the fleet.** Before: 0.10.0 stopped the raw id without lookup (200 `{localPort: null}`). After: a non-paseo or unknown session id answers 409 before any tunnel lookup (like GET/POST); treat 409 as already gone.
- **Breaking: a profile save whose preservation copy fails now refuses (400), and a relative `SORTIE_MANAGER_NOMAD` no longer loads.** Before: failed `.trash/` preservation still overwrote the live script and relative Nomad paths loaded. After: save refuses keeping the live script (`src/profiles.ts`), and `SORTIE_MANAGER_NOMAD` must be absolute. Fix: make `.trash/` writable or use a new name; use an absolute path.
- **Breaking: OTLP ingest past the per-minute accepted-span budget now drops spans instead of evicting stored spans to admit them.** Before: 0.10.0 capped one request's walk but put no bound on accepted spans across requests. After: max 8,192 new spans/min (`MAX_MINUTE_SCOPED_SPANS`, `src/agent-telemetry.ts`); excess counts `sortie_manager_otlp_spans_total{outcome="dropped"}`, redeliveries still dedup, window rolls per minute. Rate-limit or batch senders.
- Nomad status/log reads answer 200; `run`/`stop` stay 202. `POST /api/nomad` never accepted a read action (`status` is GET-only; POST reads still 400).
- **Breaking: damaged history snapshots fail startup (`failed integrity check`); `--backup-history` is the supported restore path.** Move damaged `.db`/`-wal`/`-shm` aside and restore a verified `0600` snapshot (`docs/recovery.md`); no in-place/PITR recovery.
- **Breaking: OTLP ingest past the per-request walk cap drops spans.** Max 64 resource spans, 64 scope spans/resource, 1,024 spans/request; excess counts `outcome="dropped"`. Batch to caps.
- **Breaking: all `SORTIE_MANAGER_*` vars (including folded spellings) are stripped from spawned children.** Non-terminal spawns pass `childEnv`; terminals pass `sessionEnv` (plus pinned `TERM`). Use argv/explicit config instead of inherited env.
- **Breaking: `--help`/`--version` with trailing arguments are usage errors (exit 2), and the server has a one-flag CLI.** Before: 0.10.0 parsed no CLI arguments. After: single `-h`/`--help` or `-V`/`--version` exits 0 on stdout; trailing args (and extra `scripts/sbom.ts` positionals) exit 2 on stderr.
- **Breaking: a Nomad catalog with an unknown top-level key, or an inline `token` in a group/other-readable file, refuses at startup.** Only `port`/`managed`/`token`/`jobs`/`tlsDir`/`tokenFile` allowed; inline `token` requires `0600` mode (or use `tokenFile`).
- **Breaking: an inline Nomad `token` that is not a non-empty string free of control chars and lone surrogates refuses at startup.** Use a printable string or `tokenFile`.
- **Breaking: inexact `XDG_CONFIG_HOME`/`HOME` spellings with a value now abort startup.** Before: 0.10.0 read only the exact names and ignored case/padded variants. After: startup aborts naming the variable. Migration: remove case/padded variants or leave empty; use exact `XDG_CONFIG_HOME`/`HOME`.
- **Breaking: config keys and free-text values carrying invisible/control characters now refuse at startup.** Before: 0.10.0 silently ran on defaults or accepted invisible chars. After: startup aborts naming the variable. Migration: strip control/zero-width/bidi/BOM chars from env/`.env` keys and values.

### Fixed

- **Config & startup**: empty/separator-only `SORTIE_MANAGER_HISTORY_WATCH`, directory/missing-parent `SORTIE_MANAGER_HISTORY`, and empty Nomad `token`/`Namespace`/`Region` abort startup naming the cause (history open logs `cannot open history database`, not `cannot bind`); `ready` logs launch limits, history, Nomad (port, TLS/token booleans only), and OTLP state; `config.example`/README document Nomad/OTLP/history/launch-budget keys (`SORTIE_MANAGER_MAX_MACHINES` 1–10,000, `SORTIE_MANAGER_MAX_TTL_SECONDS` 1–2,592,000). `startServer` scrubs `SORTIE_MANAGER_OTLP_TOKEN`; `LocalLaunchBudget.reserve` rejects invalid counts, fails closed (503) on invalid current counts, and clamps TTL to `MAX_TTL_SECONDS`; `SORTIE_MANAGER_PROFILES_DIR` resolves as-given → NFC → NFD.
- **Idempotency & retries**: pull, prune, kill, component updates (`POST /api/sessions/:id/components`), and Nomad submits/stops (`POST /api/nomad`) replay under `Idempotency-Key` (10-min ledger; cross-target 409, failures free key; UI bulk/Nomad dialogs keep one key across retries); unkeyed overlapping Nomad/component/provisioning calls coalesce, and provisioning joins keyed/unkeyed retries. `POST /api/sessions/:id/paseo` for an active/pending port joins/replays instead of 502 (different port refused); `/ws/launch` releases its provisioning slot and budget reservation at most once on racing close/exit.
- **CLI & errors**: uniform CLI across `src/server.ts`, `scripts/sbom.ts`, `tests/browser/run.py` (parses argv before playwright import), and `demo-sortie`/`fake-sortie` (`--help`/`--version` exit 0 stdout, usage exit 2 stderr naming the error, demo/fake emitting `{"error":{kind,message}}`, runtime errors exit 1 without stacks). Error causes logged instead of swallowed (managed Nomad start, unparseable Paseo daemon/agents, Nomad HTTP/oversized/optional status, compression, history parent stat/write, provisioning copy, artifact probe, terminal pipe, telemetry resume, launch-budget throws, profile trash/fsync/cleanup, browser probe/stats/GPU). `collectOutput` settles with kept output if `exited` rejects; Nomad cancels bodies on error/timeout/truncation; stderr readers stop with streams and flush truncated EOF UTF-8 as U+FFFD.
- **History, profiles & time**: `--backup-history <dest>` writes consistent, fsynced, refuse-overwrite snapshots (`MetricHistory.backup()` runs `quick_check`, fsyncs parent dir, unlinks partial files on failure); history pins WAL + `synchronous=FULL` (`docs/recovery.md`). Profile deletes/overwrites preserve prior scripts in `.trash/` (newest 32/name, monotonic zero-padded `_000001` suffixes, numeric-stamp prune order, byte-compared overwrites, fsync file+dir). History buckets anchor to range start; timeline instants canonicalize to UTC; clocks show zone abbreviations; profile `Checked` uses `ServerClock`.
- **Wire & perf**: brotli preferred over zstd/gzip for assets, login page (`negotiateJson`), document (zstd 19/gzip 9), and GET `/api/` JSON ≥1 KiB (`Vary: Accept-Encoding`); GET API 200 replies revalidate (`private, no-cache`, ETag, 304). First-paint: B612 400 `fetchpriority="high"`, 700/Mono un-preloaded, insights/lanes/telemetry low-priority modulepreloaded, `/api/meta` preload lowered, `web/telemetry.ts` lazy-loaded on pick, dashboard imported once, hidden Nomad/provisioning polls paused, history chart reserves 230 px. Hot paths: O(cap) `truncateUtf8`, append-time `LogSearch` folding (~19x), 16-wide `bounded` `listProfiles`, single-pass null-prototype `logLine` (~2x, preserves `__proto__`), hoisted grapheme segmenter, scope means, trash regex, and prepared SQLite statements.
- **Bounds, concurrency & determinism**: journal/scrape TTL caches and token readings enforce hard fleet caps; collectors claim/release their 256-stream slot at spawn (`onClaim`/`onRelease` across stop→start revives) and history watchers unpark idle collectors; probe dedup and Paseo timeouts identity-check cleanup; Nomad listeners and `mountOperations`/`resourceOverview` mount once. Request `logLine`, profile trash/fsync logs, and provisioning IDs/retention use injected clock/jobId seams; Nomad tasks/failures, probe Result rows, and Prometheus fleet labels sort by name; page chunks hash content independent of Bun order.
- **Observability**: unusable/dropped OTLP spans count on `sortie_manager_otlp_spans_total{outcome="dropped"}` and warn; bad-Host/bad-bearer OTLP refusals log `request denied`; telemetry alerts count on `sortie_manager_telemetry_alerts_total{kind}`; cookie-free `GET`/`HEAD /healthz` added (Host-checked, RED-tracked); `paseo`/`artifacts` SSH probes and `port`/`info`/`history`/`nomad`/flagged-launch commands get bounded metric kinds; shutdown `cancelled` separates from failures; `rid` propagates without empty `rid:""`; `x-request-id` scrubs both tokens as substrings.
- **Unicode, numerics & portability**: log search/fleet filter fold NFC, full case (`ß`/`ẞ`→`ss`), and final sigma (256-byte UTF-8 cap, no `maxlength`); history workloads/Prometheus lookups fold NFC and replace lone surrogates with U+FFFD; artifact paths reject lone surrogates and resolve NFC/NFD per component; Nomad/Paseo/SBOM/version decoders enforce explicit UTF-8; topology captions fit display columns. Shared `formatBytes` (`web/bytes.ts`) fixes unit promotion and negative decimals; non-finite measures sort last like `null` (`compareReading`, `sortResources`), render `n/a`, and never poison ages/medians/rates/splitters; overflow-safe means; VRAM/profile meters clamp 0–100%; `addReading` replaces same-instant scrapes. BusyBox/musl fixes (`grep … | head -n 1`, `timeout 1`, capability-probed `readlink`/`timeout`/`python3`), PTY-to-pipe fallback, schema-gated TTL, `demo-sortie` (`history <id>`, `--` SSH dispatch, profile frames, `perl` probe, overflow-checked `DEMO_*`), and browser harness `TEST_FULL_GRAPHICS`/`CHROMIUM` validation.
- **UI, a11y & rendering**: green-black cockpit palette (`--night` scrim `rgba(12, 16, 13, 0.78)`), signal-orange `--route` (`#ff8a3d`), B612/B612 Mono stack, shared `COLORS`, uppercase headings, plain `Launch`, amber "Finished or unknown" state. GPU scope trace rises from bottom, rejects non-finite tangents, falls back to Canvas 2D on build/rebuild errors; history canvas caps DPR/resets transform; full-graphics E2E verifies non-blank pixels. Dialogs add validation details, required SSH host, persisted `ttlSeconds`, kernel-log reason, Clear filters resetting profile scope, styled `ask()` confirm for unsaved profile edits, and inline loading/busy/retry states. A11y: focus restoration on dialog close, `aria-invalid`/`describedby`, live pick/chart-cursor announcements, keyboard scrollers, `aria-disabled` bulk gates, hidden 3D/decorative labels, splitter `aria-valuetext`/PageUp/PageDown, `h3` profile cards, sign-in viewport/forced-colors ring, 3.2s caution blink, 20s toasts, non-disruptive Nomad refresh.
- **[Internal] Architecture, gates & CI**: `instant.ts`, `src/clock.ts`, `src/errno.ts`, `src/logtypes.ts`, `src/session.ts` (`PID_MAX`), and `web/types.ts` break cycles and centralize caps/seams; `drainStderr`/`capture-stderr.ts` shared; dead `@@events`/redundant `SESSION_ID`/torn-row `comm`/fabricated casts removed; builders self-validate; `sortie -o json` nesting bounded. Biome runs via pinned Bun with 71+ extra rules pinned in `tests/release.test.ts`; transitive `@types/*` pinned in `overrides`; `UNLICENSED` license, `NOTICE`, and B612 OFL texts complete; `make sbom` deterministic (`LC_ALL=C`, `TZ=UTC`, codepoint sort, lockfile count check, `check-deps` gated); `make install` pins npm registry; Dependabot uses `bun`. `make verify` runs `make sbom`; `make clean` added; `make test-one` resolves basenames; `check-tools` gates `python3`/`curl`; CI pins `LC_ALL`/`TZ`/`SOURCE_DATE_EPOCH`, scopes `push` to `main`/`v*`, hashes `.bun-version`+`Makefile` in cache (naming skipped saves), adds timeouts and `gate-step:` timings (also standalone `bun run`/`make test`), and installs arch-paired shellcheck in `RUNNER_TEMP`; `make test-browser` uses hermetic `uv run --no-project --no-sources --no-config --default-index=https://pypi.org/simple` with `playwright==1.61.0` (`requires-python = ">=3.10"`). Fuzzers added for artifacts, Nomad, JSON cleaners, OTLP, Paseo, timeline, queries, routes; all skips print `SKIP …` (collector empty-inputs fails on missing `sh`); threat model, `SECURITY.md`, `AGENTS.md`, `CONTRIBUTING.md`, `docs/features.md` reconciled to HEAD.

### Breaking changes (continued)

- **Breaking: spawn errors no longer name the configured sortie path, and `/api/meta` no longer carries `profilesDir`.** Both return bare `cannot run sortie` (detail stays in operator logs), `/api/meta` omits `profilesDir`, and a session-token `x-request-id` mints a fresh id.
- **Breaking: error log rows no longer carry a `stack` field, and a `sortie` timeout names only the command.** Rows carry only redacted `error` (`/api/logs` drops `stack`), and timeouts read `sortie <command> timed out after <ms> ms`: drop `stack` matching; parse the command, not the argv.
- **Breaking: `GET /api/sessions` no longer carries `deploy_key` per item.** Before: 0.10.0 passed each machine's sortie `deploy_key` through untouched. After: stripped on the route (`src/server.ts`).
- **Breaking: a launch spec with a present non-boolean `keep`, or a non-string `args`/`providerOpts` item, now refuses (400).** Before: 0.10.0 read only `keep === true` and folded non-strings to `""`. After: `keep` must be boolean when present and items strings (`src/launch.ts`).
- **Breaking: `GET /api/gauntlet` `byAgent` maps keep only the top 32 agents by tokens, folding the rest into `other`.** (`MAX_AGENTS`/`capAgents`, `src/gauntlet.ts`, name tiebreak; existing `other` merges overflow).
- **Breaking: request bodies past 512 KiB refuse 413 at the serve layer, including unread routes.** `Bun.serve` sets `maxRequestBodySize: MAX_BODY_BYTES` (`src/server.ts`).
- **Breaking: session ids travel after `--` to `sortie`, and `Permissions-Policy` also denies `clipboard-read`/`clipboard-write`/`fullscreen`/`screen-wake-lock`.** Requires `sortie` accepting `--`; desktop fullscreen checks `document.fullscreenEnabled`.
- **Breaking: cookie routes now refuse a present foreign `Origin` and a cross-site/`same-site` fetch stamp on reads too, `GET /metrics` needs the full grant, and the session cookie expires server-side after 7 days.** Foreign `Origin` or `cross-site`/`same-site` `Sec-Fetch-Site` refuses 403 on GET/HEAD too (`src/server.ts`); `GET /metrics` serves self-only without full grant; cookie carries `Max-Age=604800` with server-side `SESSION_MAX_MS` (401 past expiry; restart for fresh token).
- **Breaking: separator-variant `SORTIE_MANAGER_*` keys and an explicitly empty `SORTIE_MANAGER_ALERT_ROUTES` refuse at startup.** `foldedManagerKey` (`src/childenv.ts`) collapses `_`/`-`/`.` runs across startup validation and spawn strips; empty `SORTIE_MANAGER_ALERT_ROUTES` refuses (absent keeps `history` default).
- **Breaking: the OTLP ingest bearer throttles like sign-in, 400 messages redact, and `Sec-Fetch-Site` matches case-insensitively.** 10 bearer failures/60 s (`OTLP_MAX_FAILURES`/`OTLP_WINDOW_MS`) refuse 401 (success clears; 415 uncounted); `bad()` redacts 400s; `Sec-Fetch-Site` trims/lowercases.
- **Breaking: `--backup-history` refuses a zero-byte history source (exit 1).** Exits 1 naming `history backup source is empty` (`src/server.ts`; `docs/recovery.md`).
- **Breaking: a Nomad catalog carrying a lone surrogate anywhere now refuses, and job keys case-folding onto `stop`/`token` (or misspelled `Namespace`/`Region`) refuse too.** Before: 0.10.0 validated only the exact `Stop`/`Namespace`/`Region` fields. After: `readNomad` rejects lone surrogates (`hasLoneSurrogate`) and folded `stop`/`token` or non-exact `Namespace`/`Region` keys.
- **Breaking: a `sortie schema` with a blank `version` or a whitespace-only profile/backend member fails schema parsing.** Before: 0.10.0 accepted `version: ""` and refused only an empty member. After: `parseSchema` (`src/sortie.ts`) requires non-blank `version` and enum members.

## [0.10.0] - 2026-12-12

- HTML/CSS validation via lockfile-pinned Biome (no Java/checker download).

## [0.9.0] - 2026-12-12

- Decoupled profile details/metrics; shared probes; 1-SSH Paseo; SSH reuse; idle collectors expire 45s; focus preserved/restored.
- AMD GPU util/VRAM/temp (sysfs); snapshots defer inventory, drop 2nd journal scan, skip proc/redundant fs+GPU; dedup Gauntlet totals.
- Narrow screens: wrapped metrics, larger buttons, sticky headers, grouped Nomad fields.
- Topology: backend labels + running/total counts (both renderers); fold/resize panes (drag/arrows, saved); group by workload/backend/repo/health (connections separate); inline-preview/expand groups.
- Workloads: profile readings (Blender/util/cluster/jobs); k0s peer paths/filter (direct/relay/DERP/idle/offline/unknown); Blender frame filter & started-range sort; resource sort & 24-scan avg; foldable cards (pause/retain). Condensed docs + review gate.

## [0.8.0] - 2026-12-12

- Topology beside Gauntlet totals; samples scoped to filter; narrow dialogs; split identity/session; bulk on selection; failed first (saved sort kept).
- Profile views, session chart, median age, profile/state breakdowns, k0s peer-relay vs control diagram.

## [0.7.0] - 2026-12-12

- Telemetry/history: disk/net rates; NVIDIA GPU util/VRAM/temp, per-session history/duration, disconnect alerts; opt-in SQLite history; alert routing; fleet snapshots.
- Nomad/Paseo: Nomad catalog (submit/stop, scheduling, alloc CPU/RSS, worker map, bounded logs; managed: mTLS/ACLs/wake on writes); Paseo version/agents/loopback SSH forwards.
- Ops: auth OTLP/HTTP JSON traces linking Gauntlet & microagents (own metrics/log); session names/labels; auth `/metrics` `sortie_manager_machine_info` (`sortie.session.id`); redacted log search; timeline; session-dir terminal & bounded artifact preview/download.
- Launch/bulk/E2E: machine/TTL limits; presets save copies/attach; queued detached launches; bulk pull/component/release progress (cancel/retry); `make test-browser` ([browser-e2e](docs/browser-e2e.md)).
- Policy: `src/`/`web/` commits update `CHANGELOG.md` (`release.test.ts`); releases bump `package.json` version & sync `SECURITY.md`/`docs/THREAT_MODEL.md` (a test fails when they drift).

## [0.6.0] - 2026-12-12

- **Fixed:** `DESKTOP_SCRIPT` pre-filters `/proc/*/cmdline` via 1 `grep -l -e -rfbport` vs per-proc `tr` (~2s->0.03s; needs `grep`, else 5901).
- **Internal:** APFS launch-dir test expects input spelling (Linux: stored); no APFS NFD comment.

## [0.5.0] - 2026-12-12

- **Breaking:**
  - `POST /api/perf` returns 400 on unknown transfer `type` (was relabelled `http`) or `ttfb === 0`/`load === 0` (was logged); callers must send valid types and non-zero timings.
  - Case-variant/padded/Turkish-İ `SORTIE_MANAGER_*` keys and non-dir `SORTIE_MANAGER_PROFILES_DIR` abort startup (were ignored/defaults); remove non-exact spellings (`sessionEnv` strips folded variants).
  - CSP `connect-src` lists only the bound port (dropped hardcoded `7777`; port 0 re-scopes); same-origin unaffected, cross-port sockets to 7777 refused.
  - Unmatched routes run `denied()` before 404 (unauth/cross-origin get 401/403/421 instead of 404; auth same-origin still 404).
  - `top` omits pid 0 and pids >4,194,304 (tolerate missing rows); `envFile`/`image` with `gauntlet`/`shell` return 400 (drop for those profiles).
  - Leading/trailing ZWJ/ZWNJ refused in hosts (400) and presets (dropped on load; interior allowed).
  - Recycled-pid guard: `top[].started` (ticks since boot) sent to `POST /api/sessions/:id/kill`; non-integer/negative `started` returns 400 and mismatched starttime refuses remotely (omitting `started` keeps pid-only kill; consumers must tolerate `top[].started`).
  - UI `act()` blocks `check`/`update` on stopped machines naming the state (page-only).
- **Security:** Login throttle (10/60s->401 all, success clears; `logins_total`, `login_refused`, logs reason/rid). Non-`/api` refusals (`/login`/`/metrics`/`GET /login?t=`) log rid/route/reason (never token); `/api` adds route, missing font adds rid. Redact doctor/launch/`fromSortie`/desktop close; widened to spaced sep/colon-less headers/quoted JSON (`SECURITY.md`/`THREAT_MODEL.md` synced). Headers: COOP `same-origin`, `object-src 'none'`, `Permissions-Policy` (deny camera/mic/geo/payment/usb/serial/bt); login CSP `connect-src 'self'`. Backpressured desktop WS (30s stall); failing stats subscriber & colliding `exported_*` dropped. `trustedDependencies:[]`, pinned registry, `bun audit` in check; sha256 arch shellcheck 0.10.0 in CI; release checklist (`CONTRIBUTING.md`).
- **Fixed:** `stats.ts` bad/frac/non-dec/neg/overflow/over-range/torn (<11 net)->`null`/`n/a`; percents saturate; bad core keeps slot; core >1024 & neg/frac pid dropped; fleet >=0; mid-line `@@end` is data. `Object.fromEntries` keeps `__proto__`. `keepOnClose` timer cleared on dup close/exit/`stopAll`; python desktop test skips if VNC up. Errors: `api()` timeout covers body; login POST 15s, unreachable msg, refuses uncleared token; throwing desktop send tears down; stat perm/UTF-8/JSON keep cause; scalar term frames log. Last dup cookie wins; failed release frees `Idempotency-Key`; unkeyed in-flight launch coalesces; `streams_live` spawn-fail fixed; NFC HELP & blank short-name->id.
- **Changed:** POSIX-sh probes (`curl --max-filesize`, no `pipefail`/`ps -C`/GNU `df -T`); pid-kill `/proc/<pid>/stat` field 22 after comm; CRLF Prometheus merge; LCG demo jitter. Sorted `byAgent`/`/metrics`; `cfg.now` for `logUnhandled`; agent tie-break by name; memoized ETag & zero-copy assets; O(1) SSH queue; `max-age=0, must-revalidate` unhashed assets; `/api/sessions` preload; defer hidden-tab redraw; 1 topo pass & backward GPU clear; dead wrappers gone. Logs carry rid (streams/collectors/profile-skips/cached ls), telemetry end logs kind/outcome; a11y preconditions/empty states/attach hint/`prefers-reduced-motion`/no `aria-hidden`. Gates: `check-deps`, JRE 21 `check-vnu`, `VNU_JAR` `.scratch/vnu.jar`+sha256, `SOURCE_DATE_EPOCH=0`, `tsc` via bun, `sourcemap:"none"`, CI runs `make`, `release.test.ts` pins TS strict+`useDefineForClassFields`, checkout-path repro; module split (`requestctx`/`concurrency`/`desktopws`/`loginpage`/`promlabel`), docs/tests/AGENTS pass.

## [0.4.0] - 2026-12-11

- **Breaking:**
  - Unknown `SORTIE_MANAGER_*` vars abort startup (were ignored; keep only known keys; empty = unset); `XDG_CONFIG_HOME`/`HOME` validated only when `SORTIE_MANAGER_PROFILES_DIR` unset; outer whitespace trimmed, inner whitespace in `SORTIE_MANAGER_SORTIE` aborts.
  - `/metrics` SSH probe series add `kind` label (`journal`/`scrape`/`probe`/`components`/`kill`/`other`); update PromQL queries to filter or aggregate over `kind`.
  - Cookie-free `GET /metrics` serves process self-series only (no SSH/fleet); attach session cookie to scrape fleet metrics (Host check on both).
  - `/` and all assets require session cookie (401 without) and send CSP, `nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer` (old bookmarked asset URLs stop working).
  - Terminal children strip `SORTIE_MANAGER_*` and `XDG_CONFIG_HOME`; set explicitly inside terminal if needed.
  - `/ws/term?kind=components` accepts only `mode=check|update` (was permissive); `POST /api/perf` returns 400 on inverted timings and drops non-finite/negative histogram samples (missing, not 0).
  - `make install` requires exact Bun 1.4.5 (upgrade/pin via `.bun-version`/`.tool-versions`); `GET /api/doctor` returns 200 `{ok:false,checks}` on failed checks (was error envelope); `viewOnly=1` drops RFB input server-side.
  - Launch specs: `providerOpts` requires `backend:"provider"` (400), spec `detach` ignored, C1/ZW/bidi/BOM/surrogates 400, lengths count code points. Profiles: CRLF/CR normalized to LF, surrogates/NUL 400, Windows device names (`con`/`aux`/`com1`…) refused.
- **Added:** `Idempotency-Key` (10m, 409 mismatch) on launch/release (UI holds across retries); `/ws/launch` `idem` 409 dup; unkeyed release/pull/prune/kill & updates coalesce. JSON stderr logs + `x-request-id`; self-metrics (http/ssh/sortie/streams/page_failures/uptime); 256 stream cap; probe/`sortie -o json`/copy fail logs; retry `attempt`; `/api/perf` route. Bounded output & pgrp timeout kill (`spawn.ts`); SIGTERM/SIGINT shutdown; stall watchdog `max(60s,2*interval+30s)`. Blocking CI check/validate (shellcheck+sha256 `vnu.jar`); `tsc` rejects unreachable/unused; `make help`/`test-one`/`shellcheck`; syntax-check demo/fake sortie; `validate` exits 2 if `VNU_JAR` unset; fixed `bun run check`. Flat UI, WCAG 2.2 AA, GPU fixes, reproducible chunks, precompressed assets.
- **Changed/Security:** `@types/three` 0.187.0 stays a dev dependency; `@fontsource/b612`/`@fontsource/b612-mono` stay production (request-time build; byte-identical `web/fonts/*.woff2`). `<link rel="preload" as="fetch">`; no `aria-hidden`. Failed probes uncached; missing sortie->502 on `/api/gauntlet`. Non-finite guards (`null`/`n/a`); grapheme/UTF-8/surrogate slicing (`text.ts`); strict instants/monotonic clocks. Security per Breaking.

## [0.3.0] - 2026-12-11

- VNC `/ws/desktop` (fullscreen/Ctrl+Alt+Del/clipboard/screenshot/reconnect), view-only wall, Clone, `git show`/`dmesg --follow`, per-proc SIGTERM.
- Activity strip (diffs/toasts/notifications/tab fail count); summary/idle cards; shift-click; presets; 1-20 copy launch (4 concurrent); bulk gauntlet/microagent check/update; `sortie run`/`up` via schema.
- Disk busy %, net err/drop, TCP retransmits, OOM kills, threshold toasts (>=90% disk, >=10% mem, OOM); 200-machine UI (rows/grouping/sorting/dot-grid/panel scroll); `Makefile`; dropped `simple-icons` (14 CC0-1.0 icons in `distro.ts`). Retrospective (0.2.0/0.3.0).

## [0.2.0] - 2026-12-11

- Initial cockpit (retrospective; no `CHANGELOG.md`): fleet, topology, `/proc` telemetry, terminals, launch, gauntlet totals, profile panels (gauntlet/k0s/nomad/bench/geekbench/blender/custom), updates, `sortie doctor`, prune.
- `/metrics` merged gauntlet Prometheus (machine/repo, live tok/s->10m journal); Full (three.js) & potato (Canvas 2D) fallback; exact-pinned deps & `packageManager` Bun pin.
- `warmDock` preloads `/xterm.css` beside term chunk (`term.ts` adopts, retries); first-paint unchanged (~4.9KB br doc, ~32.3KB gz entry+~6.7KB CSS, ~259KB GPU idle-gated).
