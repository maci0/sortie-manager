# Changelog

All notable consumer-visible sortie-manager changes follow [Keep a Changelog](https://keepachangelog.com/), grouped by impact. Under pre-1.0 semantic versioning, minor releases may break compatibility. All such changes are marked **Breaking**.

## [Unreleased]

- `make verify` now re-runs over an existing `sbom.cdx.json`: the `make sbom` and `bun run sbom` entry points remove the previous default inventory first (`rm -f sbom.cdx.json`, a fixed path — a symlink there is unlinked, never followed) before running the generator, so a second verify no longer exits 1 `EEXIST` at the SBOM leg. A direct `bun scripts/sbom.ts <path>` still refuses to clobber (`wx`). Pinned in `tests/release.test.ts`.

- [Internal] The five hand-rolled `Intl.Segmenter` constructions collapsed to the two owners that already existed: the launch field gate counts via `headGraphemes` (`src/text.ts`, `src/launch.ts` drops its private segmenter), and the browser's one segmenter lives in the root leaf `grapheme.ts`, consumed by `web/presets.ts`, `web/nomad.ts` and `web/viz/model.ts` (each file's 7-line IIFE deleted; `web/` still never imports `src/`). Self-only types and constants (`CollectorConfig`, `StatsSubscriber`, `CollectTimers`, `ProvisionView`, `FleetEvent`, `ResourceRow`, `ResourceSort`, `DesktopWs`/`DesktopWsData`, `DESKTOP_STALL_MS`, `DISK_FULL_PCT`, `MEMORY_PRESSURE_PCT`) are un-exported — nothing outside their module named them. No behavior change.
- Background failures now pivot like request failures: work with no request context (collector/terminal/desktop stream callbacks, provisioning retries, the process-level escape handlers) counts its `sortie` calls and unhandled escapes on the serving registry and lands its log lines in the `/api/logs` ring through a process default bound by `startServer` and cleared on stop (`src/requestctx.ts`), instead of counting nowhere and existing only on stderr; an explicit request store still suppresses the default, so `/api/logs` never self-matches. A log line whose stamp names no instant (`ts: null`) is kept in the ring instead of dropped whole. Pinned in `tests/log.test.ts`/`tests/server.test.ts`.

- Threat model reconciled to HEAD through `524c9cb`: HTTP body/cookie/`dim` loci now `src/httpbody.ts` with fuzz pins (`2711053`), grapheme `processes` re-cut and fleet-profile NFC fold, codepoint topology/Nomad-task sorts with the metrics HELP JS-order carve-out, single-owner 2100 ceilings, and collector/Nomad/HEAD/paseo/trash test pins recorded; SECURITY claims re-verified accurate, unchanged (`docs/THREAT_MODEL.md`). No behavior change.

- [Internal] Agent rules (`AGENTS.md`): correct drifted Layout claims — `releaseReader` exists twice (`src/spawn.ts` for `nomad.ts`, `src/httpbody.ts` for the server streaming arms), `src/clock.ts` also owns `ageOf`/`pastMs`, and `web/profile-views.ts`/`web/resources.ts` reach the entry bundle transitively via `insights.ts` — and state the `docs/provenance.md` release-row timing the header promises. No behavior change.
- Preset import now accepts any valid empty-array backup (`[]`, `[ ]`, pretty-printed) as the no-op merge it is, instead of refusing it as corrupt while a pretty-printed non-empty backup imported fine (`web/presets.ts` `mergePresets`); empty, whitespace-only and non-array files still refuse loudly.
- [Internal] Collapsed the drifted second `releaseReader` copy in `src/httpbody.ts` onto the `src/spawn.ts` leaf (re-exported for `server.ts` callers), clamped `formatBytes` `startUnit` to the valid unit range so an out-of-range index never prints `undefined`, and guarded the `paseo`/`nomad` element lookups with `defined()` like `app.ts`.
- Collector `awk` legs no longer read the ssh stdin when no input file is readable: every `awk ... "$@"` leg in `collectorScript` (`src/stats.ts`, brief/info/detailed sample) redirects `</dev/null`, so an empty operand set — a kernel without the probed `/proc` files — ends at EOF instead of blocking forever on the held-open stream or eating watch-mode `next` control lines. Operands present are unaffected. Pinned in `tests/stats.test.ts`.
- Threat model and SECURITY claims reconciled to HEAD through `4911322`: epoch-unit journal/metrics stamps, step-proof history retention and alert priming, dedup/collector construction guards, lost-response key retention, grapheme-counted limits, fsynced profile-preservation copies, injected-clock compression/history log stamps, CLI `=` flag naming, SBOM refuse-clobber writes, Nomad tie-breaks, and named discarded causes now recorded with code references (`docs/THREAT_MODEL.md`, `SECURITY.md`). No behavior change.

- [Internal] Duplicated guarded-cleanup spells collapse into the spawn leaf: `releaseReader`/`endStdin` (`src/spawn.ts`) replace the server-local helper and the copy in `collectOutput`, `drainStderr` and the Nomad fetch reader; the Date-range literal is one `DATE_MAX_MS` in root `instant.ts` for the log stamp and the browser `ServerClock`; review-process tags and a `snapshot` rename dropped from comments/`collectOutput`. No behavior change.
- [Internal] Spawn-env folding takes a clean-ASCII fast path: `foldedKey` (`src/childenv.ts`) uppercases printable-ASCII keys directly (no whitespace, invisible, NFC or Turkish-fold work to do there), so `childEnv` per spawn drops from ~29 µs to ~5 µs at 41 keys; every exotic spelling keeps the full fold, and the sortie/stream outcome patterns compile once at module scope in `src/registry.ts` instead of per finished call. No behavior change; pinned by `tests/childenv.test.ts`/`tests/config.test.ts`.
- Provisioning cancel, Nomad submit/stop and a failed artifact listing now name their outcome and the way onward: cancelling queued copies shows “Cancelling…” on the pressed button and confirms in a status line the 1 s poll no longer overwrites (`web/provisioning.ts`); submitting or stopping a Nomad job says “Submitted/Stopped <job> … Press Refresh to see its allocations” instead of a bare “Accepted” its own follow-up load cleared, and a failed reload keeps that outcome beside the load failure instead of reading as if the job was never sent (`web/nomad.ts`); a failed artifact listing offers “Retry listing” in place instead of leaving every control disabled with close-and-reopen as the only way onward (`web/artifacts.ts`). Pinned in `tests/ux.test.ts`.
- A terminal client that stops reading no longer pins its stream forever: a backpressured send (`sendBinary` -1) now arms a 30 s stall bound (`termStall`, `src/desktopws.ts`) alongside the existing pause, and a reader that never drains tears the process group down (the exited path frees the slot and closes the socket) instead of holding the streaming slot, the group and its fds for the socket's life; `drain`, `close`, the exited handler and `stopAll` clear the timer (`src/server.ts`). Pinned in `tests/desktop-backpressure.test.ts`.
- GPU device/context loss now actually drops to Plain graphics: the handlers wrapping three's `onDeviceLost`/`onError` kept three's prototype methods bound (`web/viz/gpu.ts`), where capturing them unbound threw in strict mode before `_isDeviceLost` was set or the fallback fired, so renders kept submitting to the dead device and the stale picture presented forever. The WebGL capability probe frees its context at once (`web/app.ts`) instead of holding one against the browser's context quota, and both Canvas 2D views repaint on a device-pixel-ratio change (`web/viz/potato.ts`, a resolution media query) like the GPU loop's per-frame poll, where a display move at the same CSS size fired no ResizeObserver. Pinned in `tests/viz.test.ts`.
- The GPU topology view rebuilds on a display-scale change (`web/viz/gpu.ts`): the animation loop re-reads the device-pixel ratio each tick and rebuilds when it moved, so moving the window across displays or zooming at the same CSS size no longer leaves the opened CSS box stretching the old bitmap indefinitely (a same-size scale change fired no ResizeObserver, and the render dedup would have skipped even a poll-driven rebuild). The GPU scope still applies its ratio at rebuild only. Pinned in `tests/viz.test.ts`.
- Malformed telemetry and Nomad schedule values now read as missing/oldest instead of posing as extreme: a negative `df` size or used count makes that filesystem missing this sample (`src/stats.ts` `parseSample`, like the over-full line beside it), and a non-finite Nomad `CreateIndex`/`Time` (`1e999` parses to Infinity) sorts as oldest instead of NaN-ing the comparator and leaving stale rows first (`src/nomad.ts` `byIndexDesc`, shared by allocation, evaluation and event ordering). Pinned in `tests/stats.test.ts`/`tests/nomad.test.ts`.
- CLI `=`-joined spellings now name their flag instead of reading as unknown: `--backup-history=<dest>` says the destination takes a separate argument, and `--help=`/`--version=` say the flag takes no value, on the server (`src/server.ts` `parseCliArgs`) and the SBOM generator (`scripts/sbom.ts`); sbom's trailing-garbage case likewise names an unknown first flag (`--bogus extra` → `unknown argument: --bogus`) instead of blaming the second positional. Exit codes and streams unchanged (usage exit 2 on stderr). Pinned in `tests/cli.test.ts`.
- [Internal] The HTTP trust boundary every POST route shares — the byte-capped streaming body reader, the last-match session-cookie scan, and the terminal-dimension clamp — moved from `src/server.ts` to the leaf `src/httpbody.ts` (`parseBody`, `cookieOf`, `dim`, `releaseReader`) so a seeded fuzz harness reaches them without booting the server: `tests/fuzz-http-boundary.test.ts` generates byte soup, mutated JSON, BOM/oversized/non-UTF-8 bodies and crafted cookie/dimension headers against independent one-shot models (admit exactly the parsed value or refuse by class with the reader lock released; last matching cookie segment wins; only decimal 1..1000 sizes a terminal). Behavior unchanged; the server imports the same functions at the same call sites.
- Character caps and name order now count graphemes and code points, the units their names promise: `codepoint()` orders by code point, not UTF-16 code unit, so an astral name no longer sorts before a U+E000-U+FFFF one (`codepoint.ts`, used across `src/`, `web/`, `scripts/`); the journal agent cap and the probe process-line re-cut count graphemes (`headGraphemes` in `src/text.ts`, `src/gauntlet.ts`, `src/probes.ts`), so 128 combining-mark characters are no longer halved to 64 by a UTF-16-unit cut; and the fleet profile view folds NFC (`web/app.ts`), so one profile reported in NFC and NFD spellings is one option scoping both, not twin options each hiding the other. Pinned in `tests/text.test.ts`/`tests/gauntlet.test.ts`/`tests/probes.test.ts`/`tests/ux.test.ts`.
- [Internal] Duplicated numeric bounds now have one owner each: the telemetry digit scan reads `Number.MAX_SAFE_INTEGER` instead of the literal (`src/stats.ts` `digitField`), the 2100 epoch ceilings are one constant scaled per unit in both the journal (`src/gauntlet.ts` `EPOCH_2100_S`) and Prometheus timestamp (`src/metrics.ts` `TS_MAX_MS`/`TS_MAX_S`) windows, and the two remaining bare `.sort()` name lists (Nomad task names, topology backend names) sort through the shared `codepoint()` comparator like every other name list, so replay order cannot drift per call site (`src/nomad.ts`, `web/viz/model.ts`). No behavior change (ASCII names sorted identically before; bounds verified equal). Pinned in `tests/stats.test.ts`/`tests/gauntlet.test.ts`/`tests/metrics.test.ts`/`tests/nomad.test.ts`/`tests/viz.test.ts`.

- Profile readings refresh now shows “Checking…” while scanning (like Resources' “Sampling…”) instead of only disabling, the folded terminal dock names its open-tab count (“Show terminals (3)”) instead of reading as no terminals, and closing a components-update tab now says the update keeps running without the tab instead of inviting a retry that would race the detached install (`web/profile-views.ts`, `web/term.ts`). Pinned in `tests/ux.test.ts`.

- Preset overwrites now preserve the prior form in the browser trash before the live write, like profile saves: a same-name save that changes the form first copies it to `sortie-manager.presets.trash` (newest 8 per name), a failed trash write refuses the save with the prior preset still listed, and an identical re-save trashes nothing (`web/app.ts` `savePresetAs`, `web/presets.ts` `trashPreset`; pinned in `tests/presets.test.ts`/`tests/ux.test.ts`). The profile-overwrite preservation copy is likewise fsynced in `.trash/` before the live rename lands, so a power loss cannot keep the replacement while losing its only restore point (`src/profiles.ts`). `docs/recovery.md` now inventories the Nomad catalog's `tlsDir`/`tokenFile` credential files as part of the backup unit (a catalog restored alone refuses at startup) and states the history RPO as the snapshot interval —
  total loss of the retained window until the first snapshot — not the 7-day retention floor (`docs/recovery.md`, `docs/THREAT_MODEL.md` §1).
- The dashboard's low-priority modulepreloads now cover its full static chunk closure (side-effect imports and transitive deps, not only direct `from` imports), so the first dashboard paint no longer waterfalls discovery hops for profile-views' bulk/resources chunks (incl. the 5,647 B brotli profile-views chunk reached through insights' shared static dep, which `paintDashboard` lazy-imports for `stopSampling`); the head's eager preload set is pinned to the font and first polls (`src/server.ts`, `tests/server.test.ts`, `tests/assets.test.ts`, `tests/release.test.ts`). Document 20,269 → 20,413 B raw (4,536 → 4,556 B brotli) for two fewer discovery hops; no critical-path bytes added.
- Three failure paths that discarded their cause now name it: the dashboard's profile-views lazy import logs the chunk failure instead of leaving a no-op workload stop (`web/app.ts`), a non-JSON `sortie` success names the parse error beside its preview in the protocol result (`src/sortie.ts`), and corrupt stored presets warn instead of reading as no presets saved (`web/presets.ts`). Pinned in `tests/error-causes.test.ts`/`tests/sortie.test.ts`.
- Clear filters now restores the full fleet when the profile view alone emptied it: `visibleItems()` memoizes the filtered fleet but its key omitted the profile view `queried()` scopes by, so resetting the view outside `changeView` (the empty-list Clear filters remedy) hit the memo and re-rendered the same empty list; the view joins the memo key (`web/app.ts`).
- Metric-history alerts no longer re-notify after a restart: `MetricHistory` primes each session's in-memory incident guard from the newest stored `history_alert` row per kind at open (`src/history.ts`), so a sample replayed after a crash-restart (or a disconnect replayed before any fresh sample) reads as the already-active incident it is instead of a new disk-full, memory-pressure, OOM, or disconnect notification (and a duplicate alert row in the stored history). A sample showing the condition cleared resets the guard as before. Pinned in `tests/history.test.ts`.
- [Internal] Remaining real-clock and input-order leaks on the replay path closed: Nomad allocations and task events break equal-`CreateIndex`/`Time` ties in codepoint order so the 32-row cap cuts the same rows on every replay (`src/nomad.ts`); `collectOutput` takes an optional timer seam (`src/spawn.ts`, production real timers) so a seeded test drives timeout/grace off simulated time; the browser's clocks (`web/time.ts` `browserClocks`) and submit-key mint (`web/app.ts` `submitKey`) are injectable seams a harness can seed, and the profile-panel scan throttle reads the context's monotonic source instead of `performance.now()` (`web/profile-views.ts`); dashboard attention/throughput/oldest cards, state lanes and profile-table sorts break equal keys on codepoint id/group name (`web/insights.ts`, `web/lanes.ts`, `web/profile-views.ts`). Production wiring unchanged (real clocks, `crypto.randomUUID()` submit keys). Pinned in `tests/nomad-replay.test.ts`/`tests/spawn-clocks.test.ts`/`tests/ux.test.ts`.
- [Internal] Documentation reconciled to the tree: README's graphics mode now names the UI label Plain (the `potato` renderer in `web/viz/potato.ts`, radio value `potato` in `web/index.html`) instead of Potato, the `/metrics` paragraph adds the emitted `sortie_manager_unhandled_total{kind}` series, and `make clean` one-liners in README/CONTRIBUTING name the `.scratch` gate state the target removes beside `sbom.cdx.json`; `collectorScript` (`src/stats.ts`) and `paseoProbe` (`src/paseo.ts`) gain docstrings for the `summary` modes and the agents build pin. No behavior change.
- Journal agent names are capped at 128 grapheme-safe chars before NFC/redact in both the per-run and fleet maps (`src/gauntlet.ts` `MAX_AGENT_CHARS`, `headChars`): the probe tail can carry an 8 MiB `agent` string from a model-generated journal line a workload controls, and byAgent keys ride the wire per machine and again in the fleet totals, so the uncapped name shipped megabytes per machine (and per fleet row) to the browser. The cut drops a partial emoji cluster whole and also shrinks an over-long credential-shaped name unredacted. Pinned in `tests/gauntlet.test.ts`.
- [Internal] Compression-failure and history-open backup-failure log lines now stamp the server's injected wall clock like every other failure line: `negotiateJson`/`assetResponse` take the optional `ts` seam (`src/assets.ts`) and `MetricHistory` takes it at construction (`src/history.ts`), with `src/server.ts` passing its `wallClock(cfg)` at the asset, login-page, metrics and JSON call sites and both history opens, so a seeded run replays those lines byte-for-byte instead of stamping the real clock. Production behavior unchanged (real clock by default). Pinned in `tests/server.test.ts`/`tests/history.test.ts`.
- A lost response no longer turns a retry into a second execution: every keyed submit (single/bulk pull and release, forced release, kill, prune, queued launch) now keeps its idempotency key across a network/protocol failure and releases it only when the failure proves the server settled without running (`releaseSubmitKey`, `web/app.ts`), so pressing the action again replays the settled result server-side instead of re-pulling, re-signalling, re-releasing or re-pruning; queued launch already held its key this way and now shares the one predicate. Nomad submits already cleared only on completion and are unchanged. Pinned in `tests/idempotency.test.ts`.
- [Internal] DedupLedger retention/capacity and the telemetry Collector's interval/stall bound now refuse non-integer and unsafe-integer values at construction (`src/idempotency.ts`, `src/collector.ts`), like `Provisioning`/`PaseoTunnels` already did: a NaN dedup capacity never evicted (`size >= NaN` never holds) so the ledger grew without bound, and a NaN stall armed the Collector watchdog on a 1 ms timer killing every healthy stream. Zero dedup ttl and production interval/stall values unchanged. Pinned in `tests/idempotency.test.ts`/`tests/collector.test.ts`.
- Accessibility: machine-action and header help that was `title`-only now rides `aria-describedby`/`aria-label` so keyboard, touch and screen-reader users reach it (WCAG 1.3.1/4.1.2); the fleet select-all checkbox describes the tick-first step (was the whole bulk hint), token-by-agent rows name their count, scrollable lists take a visible focus ring, and the terminal panes name the Shift+Tab exit (WCAG 2.1.1/2.4.7/4.1.3). Pinned in `tests/a11y.test.ts`.

- [Internal] Dead speculative surface removed: the server-uncalled `launchCopies` fan-out (production launches go through `Provisioning` per-copy `launchCopy`, `src/copies.ts`), the production-uncalled `trashedPreset` helper (`web/presets.ts`; the import-restore path reverse-finds newest inline in `web/app.ts`), and the test-only `STALL_TEST_MS` export (`src/collector.ts`; the one test passes 250 inline). Tests retargeted with no coverage loss (`tests/copies.test.ts` drives `launchCopy` via `bounded()` as the queue does). No behavior change.

- Character lengths now count graphemes, the unit the "characters" limits name: a flag pair, a ZWJ emoji sequence, or a letter with combining marks is one character, not 2-5 code points, so 13 family emoji are a 13-character preset name (was refused at 91 code points) and 4096 of them fit a launch field; the Nomad id prefix likewise takes whole graphemes instead of splitting a flag or ZWJ sequence (`src/launch.ts`, `web/presets.ts`, `web/nomad.ts`). Pinned in `tests/launch.test.ts`/`tests/presets.test.ts`/`tests/fuzz-presets.test.ts`/`tests/ux.test.ts`.

- [Internal] The web running-mean step and the codepoint string comparator each have one owner now: `meanStep` moved from `web/profile-views.ts` to `web/bytes.ts` (re-exported there for its existing callers/tests) and is reused by the telemetry summary (`web/telemetry.ts`) and history series average (`web/history.ts`) instead of two further inline copies of the divide-first formula; the nine inline `a < b ? -1 : a > b ? 1 : 0` spellings across `src/`, `web/` and `scripts/sbom.ts` now call `codepoint()` in the new root leaf `codepoint.ts` (shared like `defined.ts`/`instant.ts`), so the never-`localeCompare` sort order cannot drift per call site. Production behavior unchanged; pinned by the existing dashboard/telemetry/presets/resources suites.

- [Internal] Gate-step timings now cover every leg: CI names all seven steps (`.github/workflows/ci.yml`) and the pinned shellcheck install prints its wall time via an EXIT trap, so a slow or retrying tarball fetch shows on failure too; `bun run check` prints a `gate-step:` line per leg (typecheck, test, audit, shell lint) in a subshell carrying the leg's own exit code, so a grown leg is visible in the log instead of hiding inside the `make check` step total. No gate command, order or verdict changes. Pinned in `tests/release.test.ts`.

- Wall-clock steps no longer freeze metric-history retention, and epoch readings in finer units no longer read as the far future: the history prune schedules on the absolute gap since the last sweep, so a step back after a forward step (bad NTP, a future-dated snapshot restore) reaps at the current reading instead of waiting until real time repasses stepped-future + 1 h (`src/history.ts`); a remote `date` reading in epoch microseconds or nanoseconds and a Prometheus sample timestamp in microseconds normalize to the same instant in seconds/ms instead of ageing every stamp out to a permanent zero rate or dropping as far-future (`src/gauntlet.ts`, `src/metrics.ts`). Pinned in `tests/history.test.ts`/`tests/time.test.ts`/`tests/metrics.test.ts`.

- Threat model reconciled to HEAD through `250e377` (`docs/THREAT_MODEL.md`, `SECURITY.md`): corrected the superseded `OTLP spans dropped` cumulative-counts and page-build log claims, added the fatal-escape counter and credential-named fleet-label redaction, the pre-pin history compat window, inexact `XDG_CONFIG_HOME`/`HOME` refusal, numeric-cap guards, and the `df` capability legs; `PID_MAX` locus corrected to `src/pid.ts`. Documentation only, no behavior change.

- Accessibility: the bulk progress bar keeps its min/max/now/text in step so screen readers hear "3 of 12" not a bare percent; the history chart grows past 230px instead of clipping at 200% zoom; the focusable topology map draws its focus ring inside its clipped edge; live-desktop thumbnails are inert without aria-hidden hiding focusable content. Pinned in tests/a11y.test.ts.

- [Internal] CI wiring: Dependabot no longer carries a dead `pip` entry for the browser harness (`.github/dependabot.yml`): the `pip` updater does not read PEP 723 inline script metadata (dependabot-core#11946) and the `uv` updater needs a committed `uv.lock` this harness deliberately has none of, so the entry posed as bump coverage while never opening a PR — the `playwright==` pin in `tests/browser/run.py` is bumped by hand (with `NOTICE`/`docs/browser-e2e.md`, pinned in `tests/release.test.ts`, which now also pins the absence of both dead entries); the `github-actions` entry now pins `insecure-external-code-execution: deny` in-tree so a bump cannot execute a fork/other-repo action during the update job without a reviewed change; and the per-leg SBOM upload gains `overwrite: true` (`.github/workflows/ci.yml`) so re-running a failed leg replaces its immutable v4 artifact instead of failing the evidence upload on the re-run path. `docs/THREAT_MODEL.md` boundary 5 updated in step.

- **Breaking (SBOM regeneration):** the SBOM generator refuses to clobber its output (`wx`, mode `0600`, `scripts/sbom.ts`) — a second `make sbom` over an existing `sbom.cdx.json` now exits 1 (`EEXIST`) instead of overwriting it, so automation that regenerated in place must remove the old file first (`make clean`, or `rm sbom.cdx.json`); a stale inventory can no longer read as current and a symlink at the output path no longer overwrites its target. [Internal] CI/CD wiring hardened in the same entry: CI verifies the installed Bun against the `.bun-version` pin before installing (`.github/workflows/ci.yml`), the dead Dependabot `pip` entry is removed (its PEP 723 harness pins are not parsed by Dependabot's pip updater, dependabot-core#11946 — `.github/dependabot.yml`), and `make clean` also removes the gate suites' `.scratch/` state (Makefile). Pinned in `tests/release.test.ts`; `docs/THREAT_MODEL.md` updated in step.

- [Internal] Build seals closed on the last wrapper gaps: the browser harness's one-time `uvx` Chromium install hint (printed by `tests/browser/run.py` and `docs/browser-e2e.md`) now pins `PYTHONHASHSEED=0 UV_CACHE_DIR=.scratch/uv-cache` beside its `PLAYWRIGHT_BROWSERS_PATH`, so following it cannot read or leave a `$HOME` uv cache (the `make test-browser` resolve already pinned both caches under `.scratch/`), and `bun run demo` quotes its `$PWD`-derived `SORTIE_MANAGER_SORTIE` path so a space in the checkout path no longer word-splits it into a truncated stand-in path (`package.json`). Pinned in `tests/release.test.ts`; `docs/THREAT_MODEL.md` boundary 5 updated in step.

- [Internal] Numeric caps now refuse non-integer and unsafe-integer values in their owning builders, not only at callers: the telemetry interval spliced into the remote `sleep` (`collectorScript`, `src/stats.ts`), the provisioning slot cap and queue-wait bound (`Provisioning`, `src/provisioning.ts`; a NaN cap admitted unlimited terminal slots), and the Paseo tunnel readiness bound (`PaseoTunnels`, `src/paseo.ts`; a NaN bound stopped every tunnel on a 1 ms timer) all throw at construction/build like `bounded()` and the launch budget already did. Production values unchanged. Pinned in `tests/stats.test.ts`/`tests/provisioning.test.ts`/`tests/paseo.test.ts`.

- [Internal] `AGENTS.md`, the always-loaded rules every session pays for (`CLAUDE.md` symlinks here), reconciled to the tree: the `denied()` fall-through claim now names both arming sites (unmatched `/api/*` at the `/api/` branch, others at the fetch fall-through) instead of `api()`; `check` gains the `python3 ast.parse` of `tests/browser/run.py` and the named `SKIP` when shellcheck is absent; `web/` static imports gain `disclosure.ts` (bound as `dashCard`, `dashboard.ts`'s card builder having collapsed into it) and `profile-views.ts` joins the lazy chunks (`stopSampling`); `src/session.ts` names `requireSessionId` beside `SESSION_ID`, and `src/launch-budget.ts` names `LocalLaunchBudget.reserve` (`reserveLaunch` in `src/server.ts`). No behavior or security-claim change.

- **Breaking: inexact `XDG_CONFIG_HOME`/`HOME` spellings with a value now abort startup.** Before: 0.10.0 read only the exact `XDG_CONFIG_HOME`/`HOME` names, so a folded or padded spelling (`xdg_config_home`, ` HOME`, invisible-infested) with a value was ignored and the profiles dir silently stayed at the homedir default — a configuration that loaded now refuses. After: such a spelling aborts startup naming the key, like every `SORTIE_MANAGER_*` variant (`src/config.ts`; pinned in `tests/config.test.ts`, `tests/fuzz-config.test.ts`). Migration: rename the variable to the exact `XDG_CONFIG_HOME` or `HOME` spelling.

- Compact token counts no longer read "-0" for a tiny negative rounding to zero (`web/bytes.ts` `formatCount`): the same negative-zero fold `formatBytes` already applied now covers the count formatter too, so a near-zero signed counter reads "0". Pinned in `tests/resources.test.ts`.
- `/metrics` now negotiates content encoding (`br`/`zstd`/`gzip` at the cheap level, `Vary: Accept-Encoding` always) like the polled JSON, and the document, its chunks/fonts, and `/xterm.css` answer `HEAD` with GET's headers and no body bytes, so scrapes and header probes ship fewer bytes (`src/server.ts`, `src/assets.ts`). Pinned in `tests/server.test.ts`.
- [Internal] Module-boundary cleanup continued: terminal argv (`termArgv`/`COMMIT_ID`) moves from `src/launch.ts` (launch-form builder) to new owner `src/termargv.ts`, so `launch.ts` and its consumers (`copies.ts`, launch routes) no longer load the components-update script through a terminal-only edge; tests move to `tests/termargv.test.ts` (fuzz imports retargeted). The `stopSampling` re-export facade through lazy `web/insights.ts` is gone: `web/app.ts` binds it directly from owner `web/profile-views.ts` (dynamic import in the same chunk graph, cached so stopping stays synchronous once bound). No behavior or security-claim change: `SESSION_ID`/`COMMIT_ID` guards and argv shapes unchanged.
- [Internal] Dependency inventory completed for the browser harness and aliased type packages: the PEP 723 metadata (`tests/browser/run.py`) now pins playwright's transitives exactly (`pyee==13.0.1`, `greenlet==3.5.6`, `typing-extensions==4.16.0`) instead of floating their ranges to unreviewed releases on each fresh `uv` resolve (pyee 16 needs Python >=3.12 against the harness's >=3.10 floor), `scripts/sbom.ts` inventories every PEP 723 pin as `excluded` with its own license instead of playwright alone, and aliased `@types/three` lock keys (`fflate`, rapier3d-compat, tween.js, meshoptimizer) now carry the resolved `@types/stats.js` purl instead of inventing a real tarball at the stats.js version; `NOTICE`, `docs/browser-e2e.md` and `docs/THREAT_MODEL.md` updated in step, pinned in `tests/release.test.ts`.
- Long-lived-server growth bounded on three paths: the components-update claim heartbeat stops when its terminal socket closes (and at shutdown) instead of refreshing the dedup claim for the process's life (`src/server.ts`); superseded asset bytes under one URL key drop their compressed variants instead of accumulating (`src/assets.ts`); the profile trash high-water map caps at 1024 entries, evicting oldest-inserted (`src/profiles.ts`). Pinned in `tests/assets.test.ts`.
- [Internal] The local shell-lint skip now carries the same `SKIP` prefix as every other gate premise, beside the desktop VNC-host, profiles root, and collector no-shell lines (`Makefile`, `package.json`, pinned in `tests/release.test.ts`): a run without shellcheck reads as a named omission, not a silent pass.
- **Breaking: config keys and free-text values carrying invisible/control characters now refuse at startup.** Before: 0.10.0 silently ran on defaults for a misspelled key or accepted a value naming a byte-distinct (invisible-infested) profiles/history/sortie location. After: the shared env-name fold (`foldedKey`) drops invisibles and whitespace, so startup rejects the misspelling by name and spawn-env strips remove it; free-text config values (`SORTIE_MANAGER_SORTIE`, `SORTIE_MANAGER_PROFILES_DIR`, `SORTIE_MANAGER_NOMAD`, `SORTIE_MANAGER_HISTORY`, `XDG_CONFIG_HOME`, `HOME`) refuse invisible/control characters at startup (`src/config.ts`, `src/childenv.ts`, `src/history.ts`). Migration: retype the key/value without the invisible characters (check for smart-copy zero-width characters).
- Filesystem rows no longer vanish on BSD/BusyBox-shaped remotes: the collector `df` leg now captures each fallback leg and requires a data row before accepting it (a header-only `df -kPT` exiting 0 can no longer suppress the `-kP`/plain table, and a partial leg never stacks a second table), and the parser folds two-line wrapped device rows (BSD/macOS-style long device names) whole, pseudo-filesystems included, instead of dropping the mount and its disk alert (`src/stats.ts`). Pinned in `tests/stats.test.ts`.
- Stepped-back injected clocks no longer distort elapsed reads or void TTLs: shared `pastMs`/`ageOf` helpers (`src/clock.ts`) read a backwards reading as no age, wired into the dedup ledger, TTL cache, login throttle, provisioning retention and OTLP span retention (`src/idempotency.ts`, `src/server.ts`, `src/provisioning.ts`, `src/agent-telemetry.ts`), so an entry survives a step back until forward time passes stamp + TTL instead of expiring early or reading fresh forever; HTTP/SSH/sortie durations floor at 0 (`src/server.ts`, `src/sortie.ts`, `src/copies.ts`); and `AgentTraces.summary` is now read-only, skipping expired spans without deleting them, so a later read cannot erase a span an earlier read counts. Production's monotonic default is unchanged. Pinned in `tests/config.test.ts`/`tests/idempotency.test.ts`/`tests/agent-telemetry.test.ts`.

- Profile/backend enum identity folds to NFC at launch, doctor and clone (`src/launch.ts`, `src/server.ts`, `web/app.ts`): an NFD spelling of a schema profile/backend matches and argv carries the schema spelling, never the caller variant; lane titles capitalize the first code point and Nomad id prefixes count code points, so an astral character is never split or lone-surrogated (`web/lanes.ts`, `web/nomad.ts`). Pinned in `tests/launch.test.ts`/`tests/ux.test.ts`.

- HEAD on the document and its assets (`/`, `/xterm.css`, hashed chunks, fonts) now answers like GET (same negotiated headers, `Content-Length`/`ETag`, no body) instead of the fall-through 404, so caches and probes can revalidate without paying body bytes (`src/server.ts`, `denied(req, false)` unchanged). The lanes chunk is imported once and reused by every topology draw instead of a fresh `import()` per poll/pick/sample (`web/app.ts`). Pinned in `tests/server.test.ts`.

- [Internal] Build hermeticity: the browser harness resolve/run now pins `PYTHONHASHSEED=0` with `UV_CACHE_DIR` and `PLAYWRIGHT_BROWSERS_PATH` under the checkout's gitignored `.scratch/` (`Makefile` `test-browser`, `tests/browser/run.py` usage and missing-Chromium hint, `docs/browser-e2e.md`), so host hash randomization and ambient `$HOME` uv/playwright caches cannot float or poison the resolve, and `make clean` removes both caches; `bun start`/`bun run demo` now refuse any bun but the `.bun-version` pin (`package.json`, like `check-bun`) instead of building the page under whatever bun PATH resolved. `tests/release.test.ts` pins all three; `docs/THREAT_MODEL.md` boundary 5 updated in step.

- Accessibility: machine actions now name the machine they act on and say why a stopped machine refuses — in the accessible name and in the visible machine hint (`aria-describedby`), not `title`-only; bulk gates name the exact missing step and expose their dynamic reason in the hint, and the select-all label names its scope; fleet group headers spell their collapsed/expanded state in the button name; pane toggles name Show/Hide in their accessible name; the `/` filter shortcut declares `aria-keyshortcuts` and ignores modified keystrokes; the terminal dock has a visible heading and tabs no longer self-reference their name; toasts hold until dismissed under reduced motion; desktop tools describe via the live connection note and the remote desktop names its missing text alternative; profile breakdown shares are accessible names, not titles, and remote profile output and select options carry undetermined language with auto direction instead of inheriting the page voice; a failed sign-in offers a labeled, focused Try again. Pinned in `tests/a11y.test.ts`.
- [Internal] Static-analysis coverage closed on the last unchecked paths: `scripts/sbom.ts` now typechecks under the same strict `tsconfig.json` flags as `src/`/`web/`/`tests/` (added to `include`, pinned in `tests/release.test.ts`), and Biome nursery/suspicious rules the tree already passes are pinned blocking there — duplicate `if` branches, useless `await`/`.bind()`, dynamic/`new` `require`, the deprecated `Buffer()` constructor, native-prototype extension, missing `throw`, self-import, unsafe `node:sqlite` interpolation, nested promises, recursion-only parameters, identical test titles, duplicate test hooks, exports in test files, and out-of-order test hooks. Pinned per-group in `tests/release.test.ts`.
- Portability of sorted order and CPU counts: preset and resource-row ordering now ties-breaks in codepoint order instead of `localeCompare`, so the same names and equal rows cannot swap between browsers whose default ICU locale differs (`web/presets.ts`, `web/resources.ts`; pinned in `tests/presets.test.ts`/`tests/resources.test.ts`), and the remote info frame counts ARM64 CPUs from their per-CPU `CPU implementer` cpuinfo blocks — aarch64 carries no `processor` line, so ARM64 machines previously reported 0 CPUs (`src/stats.ts`; pinned in `tests/stats.test.ts`).

- [Internal] Module-boundary cleanup: `PID_MAX` moves from `src/session.ts` (session-id shape) to new leaf `src/pid.ts` shared by the kill route and the telemetry `top` walk; `childEnv`/`sessionEnv`, launch-cap (`LaunchLimits`/`MAX_TTL_SECONDS`), and log-line types (`LogField`/`LogLevel`/`LogEntry`) now import their owning leaves (`src/childenv.ts`, `src/launchlimits.ts`, `src/logtypes.ts`) directly with no facade re-exports through `config.ts`/`launch-budget.ts`/`log.ts`/`log-search.ts`; the duplicated section-card builders (`web/dashboard.ts` `dashCard`, a plain section) collapse to the one owner `web/disclosure.ts` `disclosure` (folded `<details>` card, already used by lazy `insights.ts`/`profile-views.ts`), and the fleet comparator `natural` moves from `dashboard.ts` to leaf `web/dom.ts` so `resources.ts`/`lanes.ts`/`app.ts` no longer import dashboard solely to sort. No security claim changes: the wall desk card is now a folded card like every other dashboard card. `pid` range 2..4194304 unchanged.
- CI wiring: the pinned shellcheck tarball fetch now also pins redirect transport (`--proto-redir '=https'` beside the existing `--proto`/TLS 1.2 pin, so a redirect cannot downgrade the verified download to cleartext), and the generated SBOM is uploaded as a per-leg `actions/upload-artifact` artifact (30-day retention, `if: ${{ !cancelled() }}`, `if-no-files-found: error`) instead of being discarded with the runner; `docs/THREAT_MODEL.md`'s harness-parse quote now carries the `encoding='utf-8'` the gate actually passes. Pinned in `tests/release.test.ts`.
- OTLP spans in a resource with a missing, malformed, or duplicated `sortie.session.id` now count dropped on `sortie_manager_otlp_spans_total{outcome="dropped"}` instead of vanishing uncounted, so an exporter sending traces without the session attribute is visible in the outcome series beside its fleet `n/a` reads (`src/agent-telemetry.ts`). Pinned in `tests/agent-telemetry.test.ts`.
- [Internal] Fuzz coverage for the last two unfuzzed untrusted-input boundaries: `termArgv` and every remote-script builder that splices a session id into a shell string (`probeScript`/`scrapeScript`/`journalScript`/`componentsScript`/`paseoProbe`, `src/launch.ts`/`src/probes.ts`/`src/metrics.ts`/`src/gauntlet.ts`/`src/components.ts`/`src/paseo.ts`) now have a seeded model fuzz (`tests/fuzz-shell-splice.test.ts`) asserting a builder either refuses or splices only the validated id/commit, and the HTTP negotiation boundary (`assetResponse`/`negotiateJson`/`ifNoneMatchHits`, `src/assets.ts`) a seeded header fuzz (`tests/fuzz-assets.test.ts`) asserting the model-ranked encoding winner, byte-exact round-trip under the served encoding, and 304 only on a weak list hit. No production change.
- Token totals/rates now compact past a billion (`web/bytes.ts` `formatCount`, app `tok`): the app-local formatter stopped at M, so a fleet total of 999,999,999 read "1000.0M" and larger totals printed ever-longer M figures. B/T rungs promote on the same rounding rule (999,950,000 → "1.0B"), T ceilings, pinned in `tests/resources.test.ts`; `formatCount` is now directly called-testable beside `formatBytes`.
- Duplicate executions no longer run twice across transports or keys: a keyed, unkeyed, or differently-keyed request arriving while another copy of the same guarded action (pull, release, components update, kill, prune, Nomad run/stop) is in flight joins that one run instead of registering under its own key and executing a second copy remotely, and a components update in flight over HTTP now claims the terminal key (and vice versa), so the two transports refuse rather than race the remote install (`DedupLedger.guarded`, `src/idempotency.ts`; `src/server.ts`). Pinned in `tests/idempotency.test.ts`; `docs/THREAT_MODEL.md` updated in step.

- Observability blind spots closed: the TTL-cache orphan, page-build and page-bundle failure lines now stamp the wall clock instead of the monotonic one, so their `ts` is a real instant an operator can order against the request lines beside them (`src/server.ts`); the `OTLP spans dropped` warn now carries this request's accepted/dropped/deduped delta instead of process-cumulative totals that misattributed earlier exporters' drops to the current rid (`src/server.ts`); and fatal unhandled rejections/exceptions count on `sortie_manager_unhandled_total{kind=...}` beside their error log line, so an escape is visible in metrics as well as logs (`src/registry.ts`, `src/log.ts`). Pinned in `tests/log.test.ts`/`tests/agent-telemetry.test.ts`.
- Stats-socket close now detaches from the collector the socket subscribed to (pinned at open) instead of re-fetching by session id: a release that replaced the collector in the map between open and close could strand the subscriber and its streaming slot on the orphaned collector, or stop a successor it never joined (`src/server.ts`, `src/collector.ts`).
- The operator template (`config.example`) no longer sets `XDG_CONFIG_HOME` actively beside `SORTIE_MANAGER_PROFILES_DIR`: that line is ignored while the profiles dir is set, so editing only it silently kept the old profiles directory. It is commented with the unset-first precondition named; pinned in `tests/release.test.ts`.
- [Internal] Build seals closed on the last wrapper gaps: `make check`/`typecheck`/`validate` run their `package.json` scripts under `bun --no-env-file run` like every other gate process, the CI shellcheck fetch pins `--proto-redir '=https'` beside `--proto '=https'` so a redirect hop cannot downgrade to plain HTTP, and the browser fixture server inherits `SOURCE_DATE_EPOCH=0` beside its `LC_ALL`/`TZ` pin, so a host timestamp base cannot leak into the walkthrough page. `tests/release.test.ts` pins all three.
- Contributor loop: `bun run verify`/`demo`/`sbom` now mirror the make targets (verify chains the guarded check/validate/sbom scripts; the other two name a bare clone's missing `make install`), `bun run check`/`test` name missing `python3`/`curl`/`openssl` like `make check-tools` instead of a parse 127, `make test-one` accepts `FILE=tests/text`/`tests/text.test` and resolves an exact basename (`FILE=time`) to its one file while a substring matching several files refuses naming them, and the `uv` pin for `make test-browser` is read from `.tool-versions` (`PINNED_UV`) instead of a second hardcoded copy in the Makefile. Pinned in `tests/release.test.ts`.
- [Internal] Wire pairs completed to their server siblings: the page `Info` type now carries `pageKiB` like `src/stats.ts`, the History alert events carry their `kind` like `src/history.ts`, and the ready line logs `bindHost` beside `port` like the cannot-bind line. No behavior change.
- Error-path causes no longer double-log or misread: a failed page build wrote both the background arm line and the awaiting route's fail500 for one rid, so the background arm now only drops the rejected promise for retry and fail500 owns the one line (`src/server.ts`); a preset import whose file read fails (`file.text()`) no longer reads as an invalid backup that sends the user to re-export a good file — it names the read failure (`web/app.ts`); and artifact shape failures that threw a bare `Error()` (empty log cause) now name the broken field — entries array, data oversize, byte limit, truncated download (`src/artifacts.ts`). Pins in `tests/error-causes.test.ts`.
- A terminal launch or components install that outruns the 10-minute dedup TTL keeps its idempotency claim for as long as it runs (`DedupLedger.refresh` in `src/idempotency.ts`, wired in `src/server.ts`): the launch claim re-stamps at terminal exit so a lost-response retry inside the window is refused instead of provisioning a second machine, and the components claim heartbeats while its terminal runs so a duplicate cannot race the same renames. Unrefreshed claims still expire, so a vanished holder cannot block its key for good. Pinned in `tests/idempotency.test.ts`.
- Cancelling a Nomad submit or stop now says nothing was sent (previously the status line blanked, reading as silence), a History load blocked by more than eight selected sessions clears the previous chart instead of leaving it posed as the new selection, and the remaining fleet-page failures (gauntlet stats, queued launch, prune, Paseo forward change, truncated artifact preview) name the action and the retry instead of a bare cause or dead-end truncation note. Pinned in `tests/ux.test.ts`.
- Observability correlation closed on the remaining blind lines: `logLine` now stamps the bound request id on any line a caller forgot to spread it into (explicit fields still win verbatim), so TTL-cache orphan failures, telemetry-history writes and compression fallbacks pivot on the response rid instead of reading as orphan lines (`src/log.ts`); a TTL-cache probe failing with no awaiting joiner logs once per probe instead of twice per promise arm (`src/server.ts`); a malformed OTLP body that never reaches ingest logs `OTLP body invalid` (rid, route, cause; body unlogged) beside its 400 and a malformed request target that `new URL` rejects logs `request denied` with rid/`route=other`/reason/method beside its 421, both previously invisible to the log (`src/server.ts`); the ssh waiting gauge splits by probe kind beside the total (`sortie_manager_ssh_probes_waiting{kind=...}`, `src/registry.ts`); and the login link bearing the per-start token prints on stderr instead of stdout — still never in a log field, stdout now carries only help/version text (`src/server.ts`, `README.md`). The `/api/logs` self-exclusion now documents at `LogSearch.append` that it lives at the bind site (`src/log-search.ts`). Pins in `tests/log.test.ts`/`tests/agent-telemetry.test.ts`; `docs/THREAT_MODEL.md` updated in step.
- Failure lines now name the next step on the screen the user is looking at: a failed machine-status read (pick the machine again), a failed profile-card read (auto-retry on the probe poll, pick again now), a failed end-process (press its × again), a doctor chunk that fails to load (Press Run checks again), unavailable gauntlet totals (auto-retry on the next fleet refresh), a failed provisioning cancel and Paseo forward change (both name their button and verb), artifact preview/download endings, a second bulk click clearing the stale success line, and launch/prune failures naming their reopen/retry button. Pinned in `tests/ux.test.ts`.
- Paseo tunnel stop (`DELETE /api/sessions/:id/paseo`) now shares the fleet+profile gate its GET/POST siblings already had: a non-paseo or unknown session id is refused (409) before any tunnel lookup, instead of stopping whatever forward the raw id named. The session token remains the sole cockpit principal; the OTLP ingest bearer deny side is now pinned across mutations, privileged reads and WebSocket upgrades (`tests/paseo.test.ts`, `tests/agent-telemetry.test.ts`).

- [Security] Credential-shaped remote text no longer reaches the page unredacted through identity fields and JSON-parsed fields: gauntlet `byAgent` keys (journal agent names, per-run and fleet aggregate), telemetry `comm`/df mount/type and info hostname/kernel/model/OS are redacted at parse (`src/gauntlet.ts`, `src/stats.ts`), and probe fields parsed from JSON (result keys/values, Nomad agent Name, Tailscale HostName/path labels) are redacted again after parse, so a `\uXXXX`-escaped credential shape the line-level pass cannot see is masked once `JSON.parse` restores it (`src/probes.ts`). Artifact downloads now also carry `content-security-policy: default-src 'none'`, overriding the page CSP, so a downloaded HTML/SVG artifact stays inert even where a browser ignores the attachment disposition (`src/server.ts`). Pinned in `tests/gauntlet.test.ts`/`tests/stats.test.ts`/`tests/probes.test.ts`/`tests/artifacts.test.ts`; `SECURITY.md`/`docs/THREAT_MODEL.md` reconciled (the `comm` exemption is gone).
- [Docs] Threat model and recovery notes reconciled to HEAD through `c733c1f`: the history-backup claim no longer asserts a parent-directory fsync that only warns (`53e849d`; file fsync stands, `src/history.ts`), the OTLP bearer now names generation (`openssl rand -hex 32`) and restart-to-rotate with no hot reload or revocation list (`1221857`, `docs/agents.md`/`SECURITY.md`), and the model records the `uvx` pin, CI cache/transport pins, `encoding='utf-8'` harness parse, flag-like-sortie and regular-file config refusals, closed-pipe CLI writes, shared `hasInvisible` predicate and stdlib surrogate delegation. No behavior change.

- Cockpit corners are square throughout and its type stays on scale: the framework `--radius-control`/`--radius-panel` tokens (0.25/0.375rem), the rounded fleet lamp and splitter grip, and the tracking-tight wordmark (`-0.035em` at an off-scale 1.375rem, plus the login plate's 0.04em twin) are gone, so panels, dialogs, cards and meters share the stepped corners the meters already had; the wordmark and narrow state-chip numbers quote `--step-1`. Status loading lines now read `Reading …` with the fleet/artifacts voice instead of stock `Loading …` (provisioning, history, Nomad). Pinned in `tests/viz.test.ts`/`tests/ux.test.ts`.
- Full-graphics links are flat like every other trace: the exponential (`exp(-14 d^2)`) glow profile and the ambient pulse on every running machine's link are gone, leaving the one hard-edged line the potato stroke draws and a pulse on the selected route only, at its measured rate — what `README.md` already promised, while it still said "node glow and phosphor traces" for what no longer glows. The sign-in plate now draws the route glyph beside its wordmark like the app bar, instead of the wordmark alone in route orange. Pinned in `tests/viz.test.ts`.
- A profile overwrite whose preservation copy fails now refuses the save (400, live script kept and listed) instead of destroying the prior version past its only `.trash/` restore point and reporting success — the same refusal a failed delete trash move already gave, now symmetric on the save path; the failure logs its cause (`profile overwrite preservation failed, save refused`, `src/profiles.ts`). Restore inventory/objectives/proof (`docs/recovery.md`); schema-version pinning and preset soft-delete below close the remaining restore gaps.
- Preset deletes are now soft-deletes (`sortie-manager.presets.trash`, newest 8 copies per name in `web/presets.ts`): deleting first copies the preset to the trash and a failed trash write refuses the delete with the preset still listed, like profile deletes; the newest trashed copy restores through the same import gate, and a corrupt import names a restorable trashed preset — a backup that looks restored while losing entries is still refused loudly (`docs/recovery.md`).
- History snapshots are now schema-pinned (`HISTORY_SCHEMA_VERSION`, `PRAGMA user_version` in `src/history.ts`): opening a file whose version does not match this build refuses at startup naming the pin instead of silently adopting another build's (or a future incompatible) schema via `CREATE TABLE IF NOT EXISTS`, and `backup()` re-checks the written bytes' version before returning, unlinking a mismatched partial destination — so a bad deploy can no longer strand the data layer by quietly upgrading it, and rollback restores only snapshots written by the matching build (`docs/recovery.md`).
- Search folds clean lone surrogates to U+FFFD before matching, like the stored side already did: the log-search query fold (`src/log-search.ts`) and the fleet filter fold (`web/app.ts`) now pair a query still carrying an unpaired half with the replacement char its row or field was stored under, instead of stranding it as a spelling no stored text can carry. Regression test in `tests/operations.test.ts`.
- **Fixed: credential-named fleet-page labels leak no value, and OTLP spans past the
  resource/scope walk caps count dropped** (`src/metrics.ts`, `src/agent-telemetry.ts`):
  a remote label named `token`/`password`/`secret`/`api_key` (underscore parts, `*_type`
  enums exempt) rendered its value verbatim on `/metrics` on both the fast and slow page
  merges, because `redact()` on the bare value sees no credential shape — the value now
  reads `[redacted]`; spans in resources/scopes past the 64/64 per-request caps were
  walked past silently, so the dropped outcome undercounted against the documented
  over-cap-counts-dropped rule — every span a skipped container carries now counts.

- [Docs] Comments and feature docs reconciled to the code: the `api()` timeout comment names both 60 s probe bounds, the preset module header and the features entry name the entry's unreadable-store write refusal over the bare parse-empty behavior, the schema comment names where the `run`-form profiles come from, the telemetry entry names the capability-gated GPU leg the remote collector runs, and the terminal-tabs entry lists session shell, kernel log and commit show. No behavior change.
- [Internal] Minimalism pass, no behavior change: `hasLoneSurrogate` (`src/text.ts`) delegates to the stdlib `String.prototype.isWellFormed` instead of a hand-rolled surrogate scan; the hand-spread rid checks in `src/copies.ts` and `src/sortie.ts` reuse `ridField()`; and `showDialogRestoringFocus` (`web/dom.ts`) delegates to `withRestoredFocus` instead of duplicating its focus-restore body.
- [Internal] Two build floats closed: the `bun run check` harness parse now opens `tests/browser/run.py` with explicit `encoding='utf-8'`, so a C-locale `python3` without UTF-8 mode/coercion no longer dies on the harness's first non-ASCII byte while the same tree passes elsewhere; and the missing-Chromium install hint (`tests/browser/run.py`, `docs/browser-e2e.md`) now carries the harness resolve's `--no-managed-python --python-preference only-system` flags and names the pinned uv 0.13.15, so the one-time browser install cannot float a downloaded managed interpreter the way `make test-browser` already refused. `tests/release.test.ts` pins both.
- CLI exit codes hold on the remaining entry points: `demo-sortie`/`fake-sortie --help|--version` and the browser harness (`tests/browser/run.py`) help/version now survive a closed pipe at exit 0 with no bash write-error or Python BrokenPipe trace (bash `cli_out` and python `os.write` forms of the server/sbom writeSync rule); the stand-ins' no-argument commands (`schema`/`ls`/`prune`, fake `nomad`, fake `status`) reject trailing garbage as named usage exit 2 instead of silently succeeding, `doctor` accepts only its declared `--backend=`/`--profile=` flags, and a bare, non-`json`, or joined `-o` names the format flag as usage exit 2 instead of falling through to "unexpected command: -o"; `make help` names its own usage line. Pinned in `tests/cli.test.ts`.
- Config validation tightened at startup: a flag-like `SORTIE_MANAGER_SORTIE` (`-rf`, `--help`) now fails naming the variable instead of passing shape checks and blaming a missing binary at the first spawn; `SORTIE_MANAGER_HISTORY_WATCH` and `SORTIE_MANAGER_ALERT_ROUTES` drop empty segments (trailing or doubled commas) and dedupe the watch list before the up-to-16 cap, while a routes list of only separators fails instead of silently recording alerts nowhere; the OTLP ingest token docs and `config.example` now name how to generate and rotate the secret (`docs/agents.md`).
- [Internal] The duplicated invisible-character predicates in `src/launch.ts` and `web/presets.ts` are one root leaf (`invisible.ts`, `hasInvisible`, like `defined.ts`/`instant.ts`), and the duplicated python socket pump in `DESKTOP_SCRIPT` (`src/desktop.ts`) is one pump under a single `python3`/`python` probe. No behavior change.

- [Internal] The font fallback (`fontFile()`, `src/server.ts`) now serves the checked-in `web/fonts/*.woff2` copies — byte-identical to the pinned `@fontsource` packages, pinned in `tests/release.test.ts` — instead of reading `node_modules/@fontsource/*/files/` at request time, matching how `xterm.css` already serves its checked-in copy; the packages stay production dependencies because the page still resolves their stylesheets at page-build time. No font bytes change.
- Numeric edges: a negative used counter now stores as missing in metric history instead of a clamped false 0% (`src/history.ts` `percent`), the profile-panel fleet average is a running mean so two finite 1e308 reports average instead of summing to Infinity and reading n/a (`meanStep` in `web/profile-views.ts`), and `formatBytes` never prints "-0 B" for negative zero or a tiny negative rounding to it (`web/bytes.ts`). Regression tests in `tests/history.test.ts`, `tests/dashboard.test.ts`, `tests/resources.test.ts`.
- [Internal] Build/test entry points no longer auto-load a stray operator `.env*` beside the checkout: `make install`/`test`/`test-one`/`sbom` and the `package.json` `typecheck`/`test`/`check`/`validate` scripts run `bun --no-env-file`, so a gitignored local env file cannot set `NODE_ENV`/`BUN_ENV`/`BUN_CONFIG_REGISTRY`/`TZ`/`LC_ALL` for the gate itself and make the same tree build differently per machine (`bun start` keeps the documented operator `.env` auto-load). `docs/THREAT_MODEL.md` boundary-5 prose and a release pin updated to match.
- `sampleMachine` (the `/ws/stats` consumer behind the resources dialog and profile panels) now reads non-finite VRAM operands as missing: `used=8, total=Infinity` satisfied `used <= total` and settled vram 0 ("0% VRAM"), and Infinity/Infinity settled NaN into every fleet average the panels sum. Both operands must now be finite, like every sibling share (`resourceSample`, `TelemetryHistory`, `gpuReadout`). New direct `sampleMachine`/`formatBytes` tests in `tests/resources.test.ts` (previously `formatBytes` was only source-pinned by `tests/ux.test.ts`, never called).
- Text identity folds closed on its last two spellings: the gauntlet review key (`src/gauntlet.ts`) now cleans lone surrogates to U+FFFD before NFC-folding `dir`/`review`, like the agent key already did, so a journal `\ud800` escape and the replacement-char spelling pair instead of stranding a phantom in-flight review; and the control strips in history labels (`src/history.ts`), Nomad log text (`src/nomad.ts`) and artifact previews (`src/artifacts.ts`) now include C1 (`U+0080`-`U+009F`, for example U+0085 NEL) beside C0/DEL, matching the control set `src/launch.ts` already refuses. Regression tests in `tests/gauntlet.test.ts`, `tests/history.test.ts`, `tests/fuzz-artifacts-nomad.test.ts`.
- Remaining silent compression and durability fallbacks now log before degrading: a codec that throws before any write (missing/thrown `CompressionStream`, wedged gzip/zstd) logs its encoding and cause in both the asset variant and per-request JSON negotiation instead of serving identity with no trace (`asset compression failed, falling back` / `response compression failed, falling back`, `src/assets.ts`); the login page's compression catch logs its route and cause before serving identity (`login page compression failed, serving identity`, `src/server.ts`); a history backup whose parent-directory fsync fails logs a warn with destination and cause while the file fsync stands, instead of reading as a fully durable snapshot (`history backup directory fsync failed; file fsync stands`, `src/history.ts`); and a malformed stats frame in the resources sampler warns once per stream instead of reading as missing telemetry (`web/resources.ts`). Fallback bytes and backup contents unchanged.
- [Internal] CI cache key no longer defeats itself after a Bun bump: the `actions/cache` step in `.github/workflows/ci.yml` dropped its `restore-keys` prefix fallback, which restored the previous Bun's install cache under a bumped `.bun-version` (the exact on-disk-layout misread the `hashFiles('bun.lock', '.bun-version')` key exists to prevent); a lockfile-only change now re-downloads once instead. The pinned shellcheck tarball fetch also pins transport (`--proto '=https' --tlsv1.2`) beside its sha256 check, so a redirect or mirror cannot downgrade it. `tests/release.test.ts` pins both.
- CLI exit codes hold through a closed pipe, and the demo stand-in's `history` names its missing argument: `bun src/server.ts --help|--version` and `scripts/sbom.ts` help/version/status wrote via `process.stdout.write`, so a reader that stopped early (`--help | head`) surfaced Bun's asynchronous EPIPE as a stack trace with exit 1 — a successful help/version reading as a runtime failure; those writes now use synchronous `writeSync` swallowing EPIPE only, keeping the declared 0/1/2 codes (server `main`/`cliWrite`, sbom `cliWrite`). `demo-sortie history` with no (or an extra) session id answered remote exit 1 on an empty id where `status`/`pull` already answered named usage exit 2, so scripts could not tell typed-wrong from no-such-session; it now matches. The fake stand-in's `--help` command list also names the `pull`/`prune`/`nomad` commands it implements. Pinned in `tests/cli.test.ts`.
- **Accessibility: dock toggle state, touch targets, text resize, splitter keys.** The dock toggle starts collapsed (`aria-expanded="false"`, "Show terminals") to match the closed panel it first opens; coarse pointers get 44px targets at any viewport (wide touch laptops included) and fleet tick boxes join the floor; fleet rows and scope values grow instead of clipping at 200% zoom; links underline always; splitter grips name their arrow/Home/End keys; the selected fleet card says "currently selected" and the filter count announces only on change.
- [Internal] Test pins for the last untested security gates, no behavior change: `foldedKey`/`childEnv` (`src/childenv.ts`), `requireSessionId` and every remote-script builder that splices the session id (`src/session.ts`, `probeScript`/`scrapeScript`/`journalScript`/`componentsScript`/`paseoProbe`), `readArtifacts` bad-id refusal before any probe (`src/artifacts.ts`), and `installGlobalErrorCapture` redacted-line-then-exit wiring (`src/server.ts`) now have direct tests (`tests/childenv.test.ts`, `tests/session.test.ts`, `tests/artifacts.test.ts`, `tests/cli.test.ts`) instead of coverage only through indirect callers; each was mutation-checked (dropped Turkish fold, no-op guard, removed artifacts gate, swapped capture kinds, missing exit) and fails the suite.
- [Internal] Contributor loop: `bun run test` on a bare clone now names `make install` like `check`/`typecheck`/`validate` instead of running the suites into 23 resolve failures, and `make test-one` forwards `TEST_ARGS` so one file plus one test name (`TEST_ARGS="-t <regex>"`) is a single fast command instead of loading all 66 files. `tests/release.test.ts` pins both.
- Malformed telemetry and log-ring fields can no longer pose as real ones: a negative or fractional `@@pids` tick reading on either side of a sample pair no longer fabricates a vast `top` CPU share (a `-1000000` base read as 1,000,010% against the next sample; the row still holds its kill identity in `byPid` and a later well-formed pair rates normally, while a merely huge integral reading still caps per core), and the log-search ring (`src/log-search.ts`) now stores rows on a null-prototype object like `logLine` does, so a `__proto__` log field is kept as data instead of replacing the row's prototype and silently swallowing the field.

- [Internal] The lanes state panel reuses the one `Lamp` name/order table (`LAMP_NAME`/`LAMP_ORDER` in `web/dashboard.ts`) instead of a second hand-written copy whose order came from an `Object.keys(...) as Lamp[]` cast, so a new lamp variant cannot silently drop a lane group. Titles capitalize the shared name; no behavior change.
- GPU scope grid lines no longer write depth (additive traces at the same plane lost pixels at grid crossings); GPU device/context loss now logs once before the Canvas 2D fallback; the browser full-graphics pixel check now requires per-channel and centre-region lit content and coverage scaled to canvas size, not a fixed whole-frame count.
- [Internal] Deterministic replay closed on two ordering/clock leaks: the fleet Prometheus merge (`src/metrics.ts`) keeps the smallest HELP/TYPE spelling instead of the first scraped, so machines disagreeing on a family's help or type render one canonical page in any scrape order; and the provisioning copy-failure, launch-budget, Paseo-tunnel, artifact-probe and Nomad optional-read log lines now stamp the server's injected wall clock (`ts` threaded through `src/provisioning.ts`, `src/launch-budget.ts`, `src/paseo.ts`, `src/artifacts.ts`, `src/nomad.ts`, `src/server.ts`) instead of the real clock outside a request's bound clock, and the terminal non-object-frame log passes the same `ts` its sibling writes do. Seeded runs replay both byte-for-byte; production stamps unchanged (the injected clock defaults to the real one).
- Job timeline, resources dialog and byte sizes no longer misread their inputs: the timeline keeps a machine's newest 100 valid events instead of slicing the raw history page before filtering by session (other sessions' tail events could evict the machine's own latest events), the resources memory/disk shares require both operands finite so an infinite total reads missing instead of a false 0% used, and `formatBytes` gained EiB past PiB so its promotion rule holds at every unit instead of printing one decimal past the boundary (`1024.0 PiB`).
- [Docs] Feature and setup docs reconciled to the code: the planned fleet-wide overview entry no longer claims that per-machine load colors exist (nodes carry the state lamp and only the selected route pulses), British spellings and curly quotes in prose and comments now match the US spelling used elsewhere, and `e.g.` reads as `for example` in comments. No behavior change.
- Silent error paths now surface instead of reading as success: a rejected brotli write aborts its writer so the asset/JSON read fails into the next encoding instead of hanging forever on the locked readable (the old cancel failed with `ERR_INVALID_STATE`); terminal exit bookkeeping (stream slot, metrics, coalesce release) runs in `finally` so a throw in the log/socket half cannot strand the slot at its cap; a stats socket that closes before opening rejects instead of resolving an empty (n/a) sample, and the fleet telemetry stream names a never-opened socket distinctly from a lost one; `runBulk` carries each failure's cause (`failedDetail`); TTL-cache probes and page builds failing with no awaiting joiner log before eviction/retry instead of vanishing; and unreadable stored presets refuse save/delete/export/import instead of being treated as empty and overwriting the only copy.
- Telemetry collector re-claims now refuse at the streaming cap instead of overshooting it: the room check at construction could not own a cap re-checked at retry/revive time, so each re-claiming collector pushed live streams past `STREAMING_MAX`; a refused collector now defers its spawn to the retry tick.
- Fleet-resources rescan no longer restores a superseded scan's button state: the refresh label is captured at mount (a rescan launched while the prior scan settled captured "Sampling…" as the permanent label) and scan completion is generation-guarded so an aborted scan cannot re-enable the button mid-scan.
- **Accessibility: preset import, desktop wall, splitters, Paseo hint, artifact preview, disclosures.** Import presets is now a real button (the file input was hidden, so keyboard and touch users had no focusable 24px target); live-desktop thumbnails are inert as well as aria-hidden, so noVNC's canvas leaves tab order with the preview; splitter grips read "Machines/Topology panel resize"; the Paseo forward's running-machine reason is visible hint text tied by `aria-describedby`, not hover-only title; the artifact preview is a focusable labelled region; disclosure summaries meet the 24px target floor.
- [Internal] Type-evidence casts narrowed at their boundaries with no behavior change: journal events (`src/gauntlet.ts`), the history-path errno read (`src/history.ts`) and directory error (`src/config.ts`) reuse the shared `errnoCode`/`errMessage` helpers instead of bare casts, the launch spec refuses an array at the object gate (`src/launch.ts`), a non-object probe result line reads as no card (`src/probes.ts`), and the duplicated brotli build in `src/assets.ts` is one `brotliCompress` helper.
- `/healthz` now carries the same sniff/framing hardening as cookie-free `/metrics` (`nosniff`, `X-Frame-Options: DENY`, `no-referrer`, denied camera/mic/geo/payment permissions): the liveness reply previously shipped bare `text/plain`, so a browser or proxy could reinterpret or frame it. Still CSP-free (not a document), still Host-check-only with no fan-out.
- [Internal] Spawn-env strippers and launch caps extracted to leaf modules (`childEnv`/`sessionEnv`/`foldedKey` to `src/childenv.ts`, `LaunchLimits`/`MAX_TTL_SECONDS` to `src/launchlimits.ts`; `config.ts` and `launch-budget.ts` re-export them), so low-level spawners (`sortie.ts`, `collector.ts`, `paseo.ts`) value-import no `config.ts` load chain and `config.ts` no longer imports `launch-budget.ts` for a cap constant; the spawners now name only the `Config` slice they read (`SortieConfig`/`CollectorConfig`). No behavior change.
- Wall-clock steps can no longer corrupt time-derived order or freshness: profile trash stamps (`src/profiles.ts`) stay monotonic in deletion order (a stepped-back clock stamps one past the largest seen instead of making the newest copy prune first), and fleet Prometheus sample timestamps (`src/metrics.ts`) render in epoch milliseconds — seconds-range stamps normalize to ms, negative and far-future stamps drop instead of masquerading as fresh.
- Portability: the metrics wget leg (`src/metrics.ts`) now traps cleanup on `0`, not `EXIT` — dash and BusyBox-sh ignore `EXIT`, so the scrape leaked its temp file on every poll there; a CRLF stderr line from a CRLF-writing sortie host still parses its error JSON (`src/sortie.ts`), and `scripts/sbom.ts` reads a CRLF `bun.lock` the same way; `.gitattributes` pins LF for all text so a CRLF checkout cannot break the shell scripts. Regression tests in `tests/metrics.test.ts` (temp-dir leak check under `sh`), `tests/probes.test.ts`, and `tests/release.test.ts`.
- The fleet poll now drops held pull/kill submit keys for machines that left the fleet, like release/update keys already did, so a failed pull or kill retry key cannot outlive its machine for the page's life.
- Label escaping is one regex pass instead of four full-string scans, the history workload
  length gate and the artifact path byte cap stop at their caps instead of encoding the whole
  string, the per-request JSON encoder is shared rather than allocated per polled reply, and
  the launch queue headroom counts queued copies in place instead of building the provisioning
  view.
- [Internal] Performance audit fixes: the history sessions list walks distinct sessions by primary-key seeks instead of scanning every host row in the retention window per read (measured 52 ms → 0.05 ms over a full 16-session/7-day set, identical results; `src/history.ts`), and the `/metrics` fleet page memoises its machine-info inventory on the fleet rows beside the already-memoised gauntlet body, so repeat scrapes within the `ls` TTL re-render nothing there either (`src/server.ts`).
- **Profile delete with an empty name no longer locks the editor, and slow buttons name their work.** Pressing Delete profile with no profile named left Save/Delete disabled with only the error hint (restore both on that return), and show Saving…/Deleting… on the pressed button while its round-trip runs. Preset delete and Prune old sessions set the same busy state, and Refresh samples now shows Sampling… while scanning and names any machines whose sample failed, with the retry.
- The cockpit type now quotes its own scale everywhere: text sizes sit on the `--step` tokens instead of raw sizes between steps, weights stay on the shipped B612 400/700 pair instead of synthesized 500/600, and the native disclosure triangles and bulk progress bar take the cockpit paint (placard dim, route fill on the grid track) instead of UA chrome. `tests/viz.test.ts` pins the scale, weights and native-widget paint.
- [Internal] Duplicated request-route and reader-unlock blocks collapsed to one helper each (`requestRoute`/`releaseReader` in `src/server.ts`; the verbose reader-unlock in `src/spawn.ts` shortened to the one-line form the other call sites use) and a duplicated load-bar doc comment deleted in `web/app.ts`. No behavior change.
- [Internal] Toolchain floats closed: `make test-browser` now refuses any `uv` but 0.13.15 (the `check-bun` pattern, also pinned in `.tool-versions` for mise/asdf) and resolves the harness against the declared system Python only (`--python-preference only-system --no-managed-python`), so no host tool version or downloaded interpreter floats the resolve; the bundled-Chromium install hint takes the same `--no-config`/pinned-index hermeticity as the harness resolve instead of reading ambient uv config; `bun run check`'s `bun audit` takes the explicit `--registry=https://registry.npmjs.org` `make install` already passes, so `BUN_CONFIG_REGISTRY` cannot redirect the advisory lookup. `tests/release.test.ts` pins both.
- OTLP span re-deliveries now dedup only on the same span: a colliding `spanId` carrying a different kind or parent counts dropped and leaves the stored span untouched (first arrival wins), instead of reading as a deduped replay that silently discards a distinct span or, after expiry, overwriting it — arrival order can no longer flip which span is counted.
- Torn and fabricated telemetry reads no longer pose as real ones: a `@@pids` row cut before its rss field is dropped instead of kept with a fabricated rss 0 and empty comm (a killable `top` row for a process whose walk was torn), a page size only reads from the exact `KernelPageSize: <n> kB` smaps shape at a safe-integer magnitude instead of the digits after a fractional/hex shift (`4.5 kB` read as 5) or an unsafe value saturating every memory share, and a non-array `args` in the `sortie schema` document fails startup with the named schema error instead of a `TypeError` from `.find`.
- Three error paths no longer read as success: overwriting a profile whose stored script cannot be read (not merely absent) now fails preservation loudly instead of being folded into the benign first-save case and destroying the only copy silently; `api()` joins a caller-supplied abort signal with its own timeout (a caller signal previously replaced the timeout via spread order, so such a call could hang forever) and names a timeout abort distinctly from a generic network failure; and the fleet poll refuses a `sessions` body with no `items` array as a protocol failure instead of adopting an empty fleet and pruning selection/submit state.
- Webperf: a browser with no WebGPU and no WebGL2 no longer downloads the ~209 KB (brotli) three.js GPU chunk on the idle upgrade — `mountGraphics` probes capability after the potato paint and before the import, so Canvas-2D-only clients stay on the paint they already have; and negotiated GET JSON plus the login page now carry `Vary: Accept-Encoding` on identity replies too (encoded replies already did), so a shared cache keys every negotiated body per encoding. `docs/THREAT_MODEL.md` reconciled to match.
- [Internal] Biome defect rules pinned at blocking severity: `biome.json` now explicitly enables the proven-clean correctness/suspicious/security rules the tree already passes (including `noExplicitAny`, `noDoubleEquals`, `noDebugger`, `noUndeclaredVariables` with the declared `Bun` runtime global allowlisted, `noGlobalEval`/`noScriptUrl`/`noBlankTarget`, and the info-default `noUseless*` rules raised to `warn`), each verified by a clean `biome lint` run and pinned level-for-level in `tests/release.test.ts` so dropping one reopens its defect class with a failing test. No code behavior change.
- [Internal] Spawn-output and log/registry fuzz targets: `collectOutput`/`drainStderr` (`src/spawn.ts`) now have a seeded fuzz asserting the cap cut is pipe-chunking-invariant (same bytes and cap, same kept text), and `logLine`/`errFields`/`LogSearch`/`Registry` (`src/log.ts`, `src/log-search.ts`, `src/registry.ts`) a seeded fuzz asserting one well-formed wire-clean line, no leaked stacks, capped newest-first ring rows, and finite parseable series under hostile labels. The spawn fuzz found a real defect, fixed: the cap cut judged only the chunk reaching the cap, so a UTF-8 sequence split across pipe chunks flushed as manufactured U+FFFDs depending on OS chunking; the kept prefix (bounded by the same cap) is now re-judged whole at the cap. Valid-stream behavior unchanged below the cap.
- Failed launches and preset imports now say what to do next where the user is looking: an attach launch whose terminal chunk fails to load names its recovery on the fleet page (the line inside the just-closed dialog read as silence), the preset import failure splits an invalid backup file from unavailable browser storage with the fix for each, a failed machine-status probe names itself in the facts instead of a bare `status:` line, and the empty desktop wall says to start a machine and press Show desktops again.
- Non-finite ratios no longer chart or persist as real values: `MetricHistory.percent()` (`src/history.ts`) now requires both operands finite like every other stored field, so an infinite GPU-memory reading cannot store as an infinite REAL (or NaN as a silent NULL past the conflict guard); the browser memory/VRAM shares (`web/telemetry.ts`) likewise read missing instead of a false 0% (infinite total) or clamped 100 (non-finite pair), and the history series average (`web/history.ts`) divides before adding like the telemetry summary already did, so opposite-signed extremes average to their true mean instead of overflowing to n/a. Finite behavior unchanged.
- [Internal] Duplicated helpers collapsed with no behavior change: the five-fold digit-scans in `parseSample` (`src/stats.ts`) share one `digitField` helper; the profile-delete trash sequence reuses `trashDest` (`src/profiles.ts`) instead of recomputing it inline; the five remote-script builders refuse a bad session id through one `requireSessionId` guard (`src/session.ts`); the one-walk `cleanTree` forwarding wrapper in `src/sortie.ts` is gone (both cleaners call `mapJsonStrings` directly); the `bytes` alias in `web/app.ts` and the `units` rename in `web/bytes.ts` are gone; the duplicated mount-publish block in `web/app.ts` is one `publishViews` helper.
- [Internal] Gate prerequisites named completely: `check-tools` now also requires `openssl` (spawned by the Nomad mTLS fixture in `tests/nomad.test.ts`, which previously failed a bare `Could not generate local Nomad TLS fixture` with the tool unnamed), the fixture names it on a bare `bun test` too, and the browser-harness CLI checks in `tests/cli.test.ts` throw the same named `test prerequisite missing from PATH: python3` instead of a raw spawn error. `tests/release.test.ts` pins all three gate lines and both prerequisite throws.
- [Internal] SBOM scopes follow dev-only reachability: `scripts/sbom.ts` now walks the locked dependency graph from the direct devDependencies, so Biome/TypeScript platform binaries and type-only transitives carry the CycloneDX `development` scope instead of reading as required runtime components (only the seven production packages stay unscoped); pinned by a release test that runs the generator and asserts the partition.
- Portability: the gauntlet journal pick reverses with POSIX `sort -r` instead of `ls -r`, which common BusyBox `ls` builds on musl/Alpine remotes reject (the whole journal leg would read empty); `scripts/sbom.ts` joins the per-package license path through `node:path` instead of a hard-coded `/` segment; `tests/browser/run.py` is pinned `eol=lf` alongside the shell scripts. Regression pin in `tests/gauntlet.test.ts`.
- Portability: the remote `/proc` scanners (`src/desktop.ts`, `src/paseo.ts`) no longer print a shell `cannot open` diagnostic when a process exits mid-scan or a session's pid file is gone — stderr is redirected before the input redirect (dash/bash apply redirects left to right), and the Paseo pid read is grouped so its expected exit-1 answer stays silent. `scripts/demo-sortie` now fails loudly (exit 1, naming the missing conversion) on a host with no GNU `date -d`, BSD `date -r` or perl clock instead of emitting empty timestamps, and the browser harness pins UTF-8 for the fixture server's port line instead of the locale codec. Regression tests in `tests/desktop.test.ts`, `tests/paseo.test.ts`, `tests/cli.test.ts`, `tests/release.test.ts`.
- Cockpit identity closed on the last two carriers: the sign-in plate now carries the wordmark favicon (`src/loginpage.ts`, the same signal-orange paper-plane data URI as the app) instead of the browser default, and every xterm ANSI slot paints from the cockpit plate (`web/term.ts` theme) instead of leaking xterm's stock VOODOO palette into remote output; the three bare stock `Loading…` status lines (artifacts, job timeline, Nomad allocation log) now name what they read (`Reading artifacts…`, `Reading job timeline…`, `Reading allocation log…`), matching history/provisioning/Nomad-jobs. A viz test pins the sign-in favicon and every ANSI slot; a ux test pins the bare-`Loading…` absence.
- [Internal] Threat model reconciled to HEAD through `5c61e13`: the OTLP scrub locus corrected to `childEnv`/`sessionEnv` folded spawn-env strip (exact-spelling delete defence-in-depth only), and the OTLP per-request walk caps, negative `df` / torn `top` guards, profile-delete trash refusal, preset export/import gate, rejected-streaming-`exited` cleanup and named launch-budget/provisioning failures, named CLI usage lines, and hermetic `uv` resolve recorded in the risk rows and mitigation map. `SECURITY.md` corrected to name the spawn-env strip and the negative-`df` guard. No behavior change, no new threat rows.
- [Internal] Documentation reconciled where it still disagreed with the code: `docs/features.md` now routes launch copies through the provisioning queue instead of `launchCopies`/`COPIES_PARALLEL` (`POST /api/launch` submits to `Provisioning` and runs `launchCopy` per copy), states the `df`/process-walk cadence as its predicate (`n < 2 || n % 5 == 0`), and names the `/proc` starttime the kill endpoint accepts; `README.md` and features now include `/healthz` in the `x-request-id`-carrying tracked replies. No behavior change.
- Teardown cancels every pending reader and park timer it owns: a pipe-terminal close/exit and `stopAll` now cancel the stdout/stderr readers exactly like the desktop arm already did (a grandchild holding a pipe past the group kill no longer pins both streams after its tab closes), and `stopAll` clears the parked-idle collector timers so none fire into a stopped server. No behavior change for live streams.
- [Internal] Fuzz coverage closes the last persistence and fan-out gaps: `MetricHistory` (`src/history.ts`) now has a seeded store fuzz (remote-derived mounts/`comm`/numbers in, finite-or-null points and label-contract names out, garbage/torn DB files refused at open), and `bounded()` (`src/concurrency.ts`) a stateful cap/order/first-failure model fuzz. The store fuzz found real defects, now fixed: a non-finite workload `cpu` bound as NULL against the NOT NULL column threw the sample transaction (the server caught it and dropped every sample), Infinity readings stored as infinite REALs read back as non-finite points, and summed workload values near the float ceiling overflowed to Infinity on the conflict path. Non-finite readings now store as missing (`null`) and the conflict sums keep the prior finite value past the ceiling; finite behavior unchanged.
- [Internal] Portability pins: `tests/browser/sortie` resolves `scripts/demo-sortie` from its own real path (bare PATH name, relative path, and symlink spellings; plain `readlink` loop, no GNU `readlink -f`) instead of `${0%/*}`, which exec'd a nonexistent relative path under every spelling but the absolute one its spawner uses; the collector's live test now also runs under POSIX `sh` and every finite remote script (`probeScript` profiles, `journalScript`, `paseoProbe`, `componentsScript`, `DESKTOP_SCRIPT`) is executed under `sh` in tests, so a bashism cannot pass on bash/zsh legs and fail silently on dash/BusyBox-sh machines.
- [Internal] Hand-rolled duplicates removed with no behavior change: `sessionEnv` (`src/config.ts`) reuses `childEnv`'s folded strip and adds only the pinned `TERM` instead of repeating the loop; `Provisioning`'s queue-wait default is `PROVISION_RUNTIME_MS` itself instead of a second `10 * 60_000` constant (`src/provisioning.ts`); `replaceLoneSurrogates` (`src/text.ts`) delegates to the standard `String.prototype.toWellFormed()` instead of a hand-rolled surrogate walk (`hasLoneSurrogate` stays: callers need the predicate).
- Backup coverage closed two gaps the recovery inventory missed: deleting a profile now refuses (400, live script kept and listed) when its trash move fails instead of hard-unlinking past the only restore point and reporting success; and launch presets — until now browser-`localStorage`-only, with no off-browser copy — export to `sortie-manager-presets.json` and re-import by name through the same parse gate, a corrupt backup refusing loudly. Restore inventory/objectives/proof (`docs/recovery.md`).
- Error paths no longer wedge on a rejected `exited` promise: the telemetry collector, desktop, terminal, and Paseo forward streams now settle a rejected wait with the runtime's exit code so the exit cleanup (slot release, restart scheduling, socket close, tunnel stop) still runs and the failure is logged by operation instead of leaking the streaming cap or silently hanging the pane; the launch budget tail and the provisioning pump likewise log a predecessor failure and a settled job's missing worker instead of discarding them unnamed.
- [Internal] Threat model reconciled to HEAD through `8b914bd`: the OTLP-bearer env claim corrected to per-spawn `childEnv` (folded-spelling strip on every non-terminal spawn; the exact-spelling delete is defence in depth only) with the matching `SECURITY.md` claim, the OTLP per-request walk caps, brotli-preferred/login-page negotiation, single `PID_MAX` in `src/session.ts`, torn telemetry pid-row drop, capped text/log-search/profile-listing bounds, hermetic browser-harness resolve, and the `src/clock.ts` leaf recorded in the risk rows and mitigation map. No behavior change, no new threat rows.
- Text-identity folds close the last raw-spelling compares: the lanes duplicate-label check folds tile labels to NFC like the group names beside it (an NFD repo label and its NFC twin are one visible label, so both tiles now carry the disambiguating id instead of neither); `disclosure` keys its folded-card memory on the NFC title, so a fold carries across an NFD/NFC respelling; and `errFields` runs the log sink's lone-surrogate clean itself (rows also feed the `/api/logs` ring, which `Response.json` serves without that clean) and reads a non-Error whose `String()` throws as `unnameable error` instead of propagating out of `logUnhandled` and dropping the escape line.

- Keyed Nomad run/stop retries that accepted nothing (no evaluation in the cluster reply) no longer replay that failure for the full dedup window: the key frees on a null outcome, as pull/release/kill/prune already did, so the dialog's held key can retry the submit.

### Breaking changes

- **Breaking: history databases are schema-pinned, with a one-release compat window for pre-pin files.** Before: 0.10.0 opened any `SORTIE_MANAGER_HISTORY` file whose bytes passed `quick_check` and adopted its schema via `CREATE TABLE IF NOT EXISTS` (`PRAGMA user_version` 0, no pin). After: opening a file whose `user_version` does not match this build (`HISTORY_SCHEMA_VERSION` in `src/history.ts`) aborts startup naming the pin, and `backup()` re-checks the written bytes — roll back only to a snapshot written by the matching build. Migration: a routine 0.10.0 → current upgrade needs none — a version-0 file carrying exactly the 0.10.0 tables (`history_host`, `history_workload`, `history_alert`) is adopted and restamped on first open (one `history database adopted: pre-pin schema restamped` warn line), because its schema is unchanged. No action is needed for live files or pre-pin snapshots. A version-0 file with any other table set, or any future incompatible version, still refuses: restore a snapshot written by the matching build instead of copying the live file (see `docs/recovery.md`).
- **Breaking: `DELETE /api/sessions/:id/paseo` now requires a paseo session in the fleet.** Before: 0.10.0 stopped whatever forward the raw id named, with no fleet or profile lookup. After: a non-paseo or unknown session id answers 409 before any tunnel lookup, like its GET/POST siblings. Callers stopping a tunnel for a vanished session must treat 409 as "already gone" instead of expecting the former 200 `{localPort: null}`.
- **Breaking: a profile save whose preservation copy fails now refuses (400), and a relative `SORTIE_MANAGER_NOMAD` no longer loads.** Before: overwriting a profile whose `.trash/` preservation copy failed still replaced the live script and reported success (the prior version's only restore point destroyed), and a relative Nomad catalog path was accepted. After: the save refuses with the live script kept (`profile overwrite preservation failed, save refused`, `src/profiles.ts`) — the same refusal a failed delete trash move already gave — and `SORTIE_MANAGER_NOMAD` must be absolute (`config.example` already showed only absolute). Migration: make the trash directory writable, or save under a new name; use an absolute catalog path.
- **Breaking: OTLP ingest past the per-minute accepted-span budget now drops spans instead of evicting stored spans to admit them.** Before: 0.10.0 capped one request's walk but put no bound on accepted spans across requests, so max-size requests back-to-back refilled the 8,192-span store in seconds and FIFO-evicted legitimate spans (30x1,024 accepted 30,720 and erased the first 8,000 in under a minute). After: at most 8,192 new spans are accepted per minute (`MAX_MINUTE_SCOPED_SPANS`, `src/agent-telemetry.ts`); past that, new spans count dropped on `sortie_manager_otlp_spans_total{outcome="dropped"}` instead of evicting, re-deliveries still dedup, and the window rolls each minute so a rebuild lands. Senders faster than 8,192 new spans/minute must slow down or batch — their excess now drops (counted) instead of displacing stored spans. Pinned in `tests/agent-telemetry.test.ts`; `docs/agents.md` updated in step.
- Nomad read actions answer 200 (status and log reads); `run`/`stop` still
  answer 202. `POST /api/nomad` never accepted a read action: `status` was
  GET-only and `allocs`/`logs` were never actions — the only POST branch was
  `run`/`stop` at 202 in 0.10.0, unchanged; a read sent to POST still answers
  the 400 invalid-action refusal.
- **Breaking: a restored history snapshot that fails its integrity check
  now refuses to start, and `--backup-history` is the supported restore
  path.** Before: opening a damaged `SORTIE_MANAGER_HISTORY` file (for
  example a snapshot restored beside its old `-wal`/`-shm` sidecars, or
  one copied mid-write) served samples from a partially corrupt database.
  After: startup aborts naming `failed integrity check`. Move the damaged
  file and its sidecars aside and place a verified snapshot there (mode
  `0600`, private directory), rather than copying the live `.db`/`-wal`
  pair; see `docs/recovery.md`. There is no in-place repair and no
  point-in-time recovery.
- **Breaking: OTLP ingest past the per-request walk cap now drops spans
  instead of accepting them.** Before: a request of many tiny spans could
  fill the 8,192-span store and evict legitimate spans. After: at most
  64 resource spans, 64 scope spans per resource, and 1,024 spans are
  walked per request; spans past the cap count as dropped on
  `sortie_manager_otlp_spans_total{outcome="dropped"}`. Senders must batch
  to the caps instead of relying on one oversized request being accepted
  whole.
- **Breaking: a narrowly-spelled `SORTIE_MANAGER_*` variable no longer reaches
  spawned children, and every non-terminal spawn now strips the manager
  variables outright.** Before: 0.10.0 deleted only the exact-spelled
  `SORTIE_MANAGER_OTLP_TOKEN` from the server process environment, so a
  folded spelling (`sortie_manager_otlp_token`) survived in `process.env` and
  every child inherited the bearer; non-terminal spawns ran with the whole
  `SORTIE_MANAGER_*` set. After: `startServer` still deletes the exact
  spelling, and every non-terminal spawn passes `childEnv` (folded spellings
  included) so no `SORTIE_MANAGER_*` variable reaches a child; terminals pass
  `sessionEnv` (same strip plus pinned `TERM`). This is an environment
  contract, not a served response: nothing a page or API client reads changes,
  but a `sortie` shim or other child that read `SORTIE_MANAGER_*` from its
  environment now reads nothing. Fix the consumer to use argv or explicit
  config, not the inherited environment.
- **Breaking: `--help`/`--version` with trailing arguments are usage errors,
  and the server now has a one-flag CLI at all.** Before: 0.10.0's server
  parsed no CLI arguments — any argument, `--help` included, started the
  server — and `scripts/sbom.ts` did not exist. After: exactly one flag and
  nothing after it exits 0 on stdout (`-h`/`--help`, `-V`/`--version`);
  trailing garbage is usage exit 2 on stderr naming the problem, and a second
  sbom positional likewise. Scripts probing with trailing garbage now fail
  loudly instead of starting the server.
- **Breaking: a Nomad catalog with an unknown top-level key, or an inline
  `token` in a file group/other-readable, now refuses at startup.**
  Before: 0.10.0 ignored unknown keys, so a `tlsdir` typo silently read as
  absent (plaintext downgrade) and a `managd` typo dropped managed mode,
  and an inline `token` loaded from a world-readable `jobs.json`. After:
  any top-level key outside `port`/`managed`/`token`/`jobs`/`tlsDir`/
  `tokenFile` aborts startup naming the catalog invalid (see Fixed below
  for the accepted key set), and a catalog carrying an inline `token`
  must be mode `0600` like the `tokenFile`, client key and history DB
  beside it. Migration: remove or fix the unknown key; `chmod 0600` the
  catalog or move the token to a `tokenFile`.
- **Breaking: an inline Nomad `token` that is not a non-empty string free
  of control characters and lone surrogates now refuses at startup.**
  Before: 0.10.0 stored any JSON value for `token` and sent it as the
  `X-Nomad-Token` header (an empty string sent an unauthenticated request
  wearing a token's shape). After: `readNomad` rejects a non-string,
  empty, control-bearing or lone-surrogate `token` like every other
  malformed catalog field. Migration: give `token` a printable string
  value, or omit it and use a `tokenFile`.

### Fixed

- Pull, prune, and kill requests now replay under an `Idempotency-Key`: a retry after a lost response returns the first outcome instead of fetching, pruning, or signalling again.
- Nomad catalog misspellings and token exposure now refuse at startup instead of loading silently (Breaking; see Breaking changes above): `readNomad` rejects any top-level key outside `port`/`managed`/`token`/`jobs`/`tlsDir`/`tokenFile`, so a `tlsdir` typo can no longer downgrade a managed HTTPS+pinning catalog to plaintext HTTP (or a `managd` typo drop managed mode while keeping its token) behind a working panel, and a catalog carrying an inline external `token` must be mode `0600` like the `tokenFile`, client key and history DB beside it instead of handing the ACL token to every local user from a world-readable `jobs.json`. The startup `ready` line additionally logs the Nomad target port, TLS on/off and token-auth on/off (booleans only, never the token), so the log proves the configured transport; a configured history database that fails to open at startup is now logged as `cannot open history database` naming the file instead of `cannot bind` with a port that was never taken. The `config.example` release test asserts the full accepted key set on both sides.
- CLI usage errors name the actual problem on every entry point, and runtime failures stop leaking stack traces: the server parser (`parseCliArgs`, now a full `message` line not just the offending token), `scripts/sbom.ts`, and `tests/browser/run.py` say `<flag> takes no other arguments` / `--backup-history requires an absolute destination path` instead of mislabelling a known flag `unknown argument: --help`, and sbom names its second positional (`unexpected argument: b.json`); an unwritable sbom output is a clean one-line `sbom: cannot write …` exit 1 instead of a Bun trace with host paths. The demo/fake sortie stand-ins name missing subcommand arguments as usage exit 2 (`status`/`pull`/`rm`/`ssh`/`history`) and unknown commands by name, instead of a remote miss on an empty/false id or a silent exit 2. Help/version stdout exit 0, usage stderr exit 2, and the declared 0/1/2 map are unchanged.
- [Internal] Module boundaries: injected-clock seams (`wallClock`/`monoClock`) move from `src/config.ts` to leaf `src/clock.ts` over a structural `{now?}`, so `sortie.ts`/`collector.ts`/`copies.ts` no longer value-import the config load chain (`bun:sqlite` history, Nomad reader) for a clock read; `errnoCode` loses its `profiles.ts` re-export and is imported from `src/errno.ts` directly. No behavior change.
- Wire negotiation now prefers brotli at equal quality (measured smaller than zstd 19 on every built asset: entry 25,350 B vs 27,080 B, all assets 367,077 B vs 389,198 B; per-request JSON likewise br 136 B vs zstd 159 B), and the fixed login page (3,269 B) is content-negotiated through the same `negotiateJson` path (br 1,242 B, `Vary: Accept-Encoding`, `no-store` unchanged, identity on any failure) instead of shipping identity.
- [Internal] In-module drift closed: the gauntlet `truncated` flag no longer reads a `@@events` section `journalScript` never emits (the `tail -n 5001` sentinel it already carried is the signal); `termArgv` drops its second redundant `SESSION_ID` test now that the caller `id` guard is the one; the kill-endpoint pid cap moves from a server-local constant duplicated as a literal in the telemetry `top` walk to one `PID_MAX` in `src/session.ts` both bounds share; the Nomad 1 MiB file cap, the `agent/self` 200_000-byte fetch cap, and the artifact download/preview byte caps are named constants like every sibling cap instead of literals spelled three ways; and the telemetry pids walk stops fabricating a whole-line `comm` (the row's own text) on a line cut mid-fields — a torn row now drops like every other malformed one instead of reaching `top` as a killable pid whose name is its own numbers.
- [Internal] Release-tag gate guards no longer skip silently: the untagged-HEAD return in both tagged-HEAD assertions (`tests/release.test.ts`) now prints a named `SKIP tagged-HEAD …` line beside every other premise skip, and the version-tag guard runs its `tagged HEAD vs package.json` expect outside the `git describe` try, so a real mismatch at a tagged HEAD fails instead of being swallowed as "not tagged"; the skip-names test pins both lines. No production change.
- The profile panel's `Checked` stamp now reads the server-anchored clock (`ServerClock`: server `Date` header plus monotonic elapsed, `web/time.ts`) instead of the browser wall clock, so a skewed or stepped device clock no longer stamps a scan hours away from the ages on the same panel (across a DST fall-back repeat the wall stamp could even run backwards). The panel takes a live `nowMs` through its `Sampling` context, evaluated when the scan reports.
- Profile overwrite preservation copies now take the same next-after-max zero-padded trash suffix the delete path uses (`trashDest`, `src/profiles.ts`) instead of the first free `-2` slot: after the 32-copy prune evicted older copies at one clock instant, the first-free slot sorted the newest preserved version oldest, so `pruneTrash` deleted it immediately and a stale copy posed as newest — the prior version the preservation copy exists to keep was lost.
- The demo fleet (`scripts/demo-sortie`) answers the timeline, probe and artifact surfaces it advertises: a new `history <id>` command returns the started event the Timeline panel parses instead of a usage error; ssh dispatch keys on the script after `sshProbe`'s `--` separator (artifacts and session checks carry it) and routes `@@moved` journals, the `python3 -I -c` artifact reader, `@@health` nomad and blender probes to their own frames instead of the generic bench frame, so a k0s/nomad/blender/custom probe no longer shows bench numbers in `make demo`.
- [Internal] Agent rules (`AGENTS.md`, the `CLAUDE.md` symlink target): correct gate and layout claims (`make verify` includes `make sbom`; `check-deps` also gates `make test`/`verify`; `web/gauntlet.ts` is a static type import and `web/telemetry.ts` loads lazily via `insights.ts`/`lanes.ts`; `POST /api/launch` dispatches through `Provisioning`, not `launchCopies`), state the spawn-env strip (`childEnv`/`sessionEnv`) and the page-asset Origin exception, and note `docs/provenance.md` rows are for deliverable changes only.
- One night plate on every surface: the dialog scrim is now the `--night` plate at 78% (`rgba(12, 16, 13, 0.78)`) instead of an off-palette navy (`rgba(4, 9, 18, 0.78)`) beside the green-black cockpit tokens; dashboard card headings drop their sentence-case override and take the uppercase spaced placard label every other heading carries; the header primary drops its fullwidth-plus ornament and reads plain `Launch` beside the wordmark's paper-plane mark.
- [Internal] Test-suite false-confidence tightened: the Nomad catalog fuzz asserts `Namespace`/`Region`/`Stop` under the same `!== undefined` guard `readNomad` uses (a truthy guard left `Namespace: ""` unasserted — the exact empty-string slip the reader rejects), the default `requestId` mint and the `/healthz` response id assert UUID shape instead of length/truthiness (any string passed), and the mid-stream close test polls `streams_live` back to 0 and awaits terminal output instead of fixed 150/300 ms sleeps that could miss the close handlers on a loaded host. No production change.
- The cockpit identity is pinned end to end: the dialog backdrop now dims with the night plate itself (`rgba(12, 16, 13, 0.78)`, the `--night` value) instead of an off-palette navy wash (`rgba(4, 9, 18, …)`), so the one palette — green-black night, signal-orange route, B612/B612 Mono with its five-step scale, square instrument corners — carries every carrier (app, sign-in plate, favicon, terminal theme, both topology renderers) with no second palette; a viz test pins the type scale, the backdrop, and the no-gradient/no-glass/no-hover-shell absences so generated defaults cannot creep back.
- [Internal] Threat model reconciled to HEAD through `445f7b2`: `SECURITY.md`'s logging claim corrected (OTLP bad-Host/bad-bearer refusals do log `request denied` beside the tracked access line; `/healthz` joins the tracked set), collector slot claim at spawn, history `quick_check` open/backup verification, profile-overwrite preservation logging, Paseo agents-unparseable and OTLP-spans-dropped logging, `collectOutput` settle on `exited` rejection, and non-finite readings sorting as missing are recorded in the risk rows and mitigation map. No behavior change, no new threat rows.
- [Internal] Browser harness resolve is hermetic: `make test-browser` runs `uv run --no-project --no-sources --no-config --default-index=https://pypi.org/simple`, so ambient `tool.uv.sources`, user `uv.toml`/`$HOME` config and `UV_DEFAULT_INDEX` cannot redirect the `playwright==1.61.0` resolve (the harness usage line and `docs/browser-e2e.md` name the same invocation; `tests/release.test.ts` pins all three). The pin stays version-only (no committed hash or script lockfile), so it is not byte-reproducible the way `bun install --frozen-lockfile` is.
- [Internal] Per-call text and log-search work no longer scales with input size: `truncateUtf8` (`src/text.ts`) counts UTF-8 bytes code point by code point and stops at the first code point past the cap instead of encoding the whole string per call (the 2048-byte log-ring cap paid a full encode of every field on every log line; a long tail now costs O(cap) scan bytes, and a fitting string allocates nothing), `LogSearch` folds each entry's fields once at append instead of re-folding every scanned row per query (a no-hit search over the 1024-row ring measured ~19x faster; folds stay per field, so a query cannot match across a field boundary), and `listProfiles` reads through the shared 16-wide `bounded` pool instead of an unbounded `Promise.all` (a hostile profiles directory opened a descriptor per entry). Byte caps, fold semantics, grapheme-safe cuts and listing order unchanged.
- Contributor path: `make test-one FILE=text.test.ts` (bare basename) now resolves under `tests/` instead of a no-match refusal (missing basenames name `tests/<FILE>`); `bun run check`/`typecheck`/`validate` on a bare clone name `make install` instead of Bun Script-not-found for the locked binaries; new `make clean` removes the generated `sbom.cdx.json` and browser-e2e dirs without touching `node_modules`. `CONTRIBUTING.md` states the changelog/threat-model/provenance duties up front.
- Backup/restore proof hardened: `MetricHistory.backup()` now verifies the written snapshot (`quick_check` on the bytes on disk), fsyncs the parent directory, and unlinks a partial destination on failure, so a torn snapshot cannot pass an age/size check and fail only at restore; and a failed profile-overwrite preservation copy (trash unwritable) is logged by name instead of vanishing, with the trash directory fsynced after the copy. Restore procedure: `docs/recovery.md` (see also Breaking changes above).
- A failed Launch open now reports on the visible action line instead of the closed dialog's own status (`openLaunch` writes `#action-status`, the line the Preflight open failure already uses), so a boot that cannot load manager settings is seen without opening anything; the lanes empty state, a no-hit log search, and a failed provisioning load now name the remedy inline, and the Nomad action reads Submit job beside Stop job.
- Component updates are retry-safe under one `Idempotency-Key`: a keyed `POST /api/sessions/:id/components` update replays its settled outcome within the 10-minute ledger instead of re-running the remote install when the response was lost after the first run finished (a failed update frees its key so the holder retry re-runs, a key reused for another machine conflicts 409); unkeyed calls still coalesce only while in flight and a later deliberate call runs again; bulk update in the page now holds one key per machine across retries, cleared on success. Checks stay coalesce-only.
- First-paint hints cover the dashboard: the document modulepreloads the insights chunk and its static dependencies at low priority beside the lanes chunk (both lazy-import on the first fleet paint, so they no longer waterfall behind entry parse plus the fleet answer); the above-fold 400 font preload states `fetchpriority="high"` explicitly. A failed bulk-actions chunk now names the load failure instead of reading as a fleet failure after the confirm, and the history chart reserves its 230 px height before the first answer so the summary and alerts no longer jump down. First load stays inside the wire budget (HTML+CSS+entry ≈ 37.6 KB zstd).
- Error paths no longer lose work silently: `collectOutput` settles with its kept pipe output when a child's `exited` promise rejects (the documented never-throw contract of `sortieJSON`/`sshProbe` held on every other failure but this one, which rejected the collect and surfaced as an unhandled rejection); a history backup whose write or fsync fails removes its partial snapshot instead of leaving a torn file the O_EXCL contract then refused to overwrite on retry; and a Paseo reply whose daemon line parses but whose agents body does not logs the agents failure by session instead of folding it into the daemon-absent answer.
- Launch friction: the `ssh` backend’s SSH host is now required while that backend is chosen, so a blank host is stopped in the dialog naming the field instead of closing it and failing server-side; the Nomad dialog’s primary action reads Submit job (beside Stop job) and its Close names itself like the other dialogs; the fleet wall toggle reads Show/Hide desktops instead of a bare Show/Hide.
- Telemetry collector stream slots are claimed at spawn, not at construction: a collector revived after `stop()` (`start()` on the same instance) re-claims its server streaming slot through the new `onClaim` mirror of `onRelease` (`src/collector.ts`, `src/server.ts` `streamRoom`/`streamClaim`), so the 256-stream cap count and `stopAll`'s collector sweep stay exact across a stop→start revive instead of drifting short by one per revive.
- Metric sorting reads non-finite measures as missing: `compareReading` (`web/profile-views.ts`) and `sortResources` (`web/resources.ts`) treated `NaN`/`Infinity` as present values (`a - b` on `NaN` poisoned the sort, `Infinity` sorted first descending and `NaN` stuck first ascending), while the same values render `n/a` (`metric`, `formatRate`). Both comparators now sort every non-finite reading last in either direction, like `null`.
- Accessibility round 6: selecting or clearing a machine now announces through the detail hint live region (pointer picks keep focus, keyboard picks move to the heading); every overflow scroller is keyboard-reachable (card machine output, lane groups, resources table, k0s diagram); bulk gates use `aria-disabled` so their prerequisite reason stays in the tab order instead of vanishing with a natively disabled button; profile cards use `h3` under Profile (no skipped heading level) and the caution state reads “Finished or unknown” everywhere.
- [Internal] Threat model reconciled to HEAD through `42ddd4b`: the uniform one-flag CLI map, bun-ecosystem Dependabot with the CI `push` trigger scoped to `main`/`v*`, and `make verify` parity with CI are recorded in the entry-point inventory and build boundary, the remote-derived RFB `port` joins the spliced-value inventory (numeric-tested in `src/desktop.ts`), and the root `instant.ts` dedup is named; `SECURITY.md` verified unchanged. No behavior change, no new threat rows.
- [Internal] Documentation reconciled to the code it describes: features Planned no longer lists built GPU telemetry, built SQLite history retention or built fleet-change notifications as unbuilt (retention is seven days per session; CSV export and threshold browser notifications remain unbuilt), and the telemetry Built bullet now states the `df`/process-walk samples exactly (samples 0 and 1, then every fifth count, plus GPU where present); contributor docs name `curl` beside `python3`, the `bun audit` and shellcheck legs of `make check`, the full `check-deps` target list, and CI's actual triggers (pushes to `main` and release tags, plus pull requests; `make sbom` included).
- Observability blind spots closed: OTLP spans that drop for an unusable shape (wrong scope/name, zeroed ids) now count on `sortie_manager_otlp_spans_total{outcome="dropped"}` (with `accepted`/`deduped`) and warn `OTLP spans dropped` with the rid and cumulative counts instead of silently reading as `null` fleets; bad-Host/bad-bearer OTLP refusals log `request denied` beside the access line; emitted telemetry alerts count on `sortie_manager_telemetry_alerts_total{kind}` instead of log-only, so a Prometheus alert on alert-rate can fire; cookie-free `GET`/`HEAD /healthz` (Host check only, no fan-out, RED-tracked as `/healthz`) gives load balancers/orchestrators a liveness probe that never false-negatives on a dead fleet machine.
- Text-encoding residuals closed: artifact preview/download resolve either normalization spelling per path component (an NFC request for an NFD-on-disk file on a byte-exact Linux remote no longer answers 404 for a listed file, and the remote reader sizes names by their filesystem bytes instead of strict UTF-8 encoding), `drainStderr` flushes a sequence truncated at EOF as U+FFFD instead of dropping the child's last character, a profile overwrite byte-compares the prior script (a lossy decode could equate a latin-1 prior with a literal-U+FFFD re-save and skip its preservation copy), and the SBOM generator reads `package.json`/`bun.lock` with the fatal BOM-tolerant decoder every sibling JSON boundary names instead of lossy `readFileSync(..., "utf8")`.
- Accessibility round 6: every dialog returns focus to its opener on close through guarded showModal helpers in web/dom.ts (confirm, launch, profiles, doctor, artifacts, history, resources, provisioning, Nomad), including panels opened after lazy-import awaits that stranded focus on body; preset-name and profile-delete validation errors mark the field aria-invalid/describedby and move focus to it; sort direction glyphs stay aria-hidden through rebuilds; pane separator value text names wide/tall; sign-in focus ring gains forced-colors Highlight; caution blink slows 1.6s to 3.2s (still stopped under reduced motion).
- CLI exit codes and streams are uniform across every entry point: `--help`/`-h` and `--version`/`-V` print to stdout and exit 0 only with no further arguments (trailing garbage is usage exit 2 on stderr, never silent help exit 0; see Breaking changes above), on the server (`parseCliArgs`), `scripts/sbom.ts` (previously `--help` was written as the output path), the browser harness `tests/browser/run.py` (argv parsed before the playwright import, so help works with no driver installed instead of a traceback), and the demo/fake sortie stand-ins; demo env and unknown-session failures now emit the one structured `{"error":{kind,message}}` stderr object (usage exit 2, remote exit 1) instead of plain prose.
- [Internal] Contributor gate parity: `make verify` now runs `make sbom` after check+validate, so the documented full gate runs everything CI runs (CI's SBOM step previously failed only after push); `make test-one FILE=<name>` with no matching `tests/*.test.ts` basename now names the pattern instead of Bun's filter dump, and warns before `make install` that page-building suites need `node_modules`. `tests/release.test.ts` pins both.
- Rendering checks fail loudly on presented pixels: the browser full-graphics leg now screenshots the topology and scope canvases themselves and fails on a blank or clear-colour-only frame (backend name and CSS2D labels proved nothing about presented pixels), including after a resize away and back; GPU scope geometry-build and topology rebuild failures now drop to the plain renderer instead of leaving a stale picture (their catches covered only `render()`), the scope dispose tolerates a missing geometry, and the telemetry-history canvas rounds its bitmap and sets its transform instead of compounding it on repaint.
- [Internal] The manager-logs/job-timeline panels and the fleet-resources dialog mount once: `mountOperations` (`web/operations.ts`) returns when its form is already in the document and `resourceOverview` (`web/resources.ts`) inserts its dialog only when absent, so a failed-import retry or a second call no longer stacks duplicate forms, dialogs, and listeners per reopen. No behavior change on the first mount.
- [Internal] Build reproducibility closes: `make sbom` runs under `LC_ALL=C`/`TZ=UTC` and `scripts/sbom.ts` sorts its components in codepoint order instead of `localeCompare` (ICU default-locale order could differ per host; `typescript-linux-arm`/`-arm64` already swapped between the two orders), and the generator counts every `bun.lock` package line before testing the sha512 shape, exiting 1 naming the mismatch instead of emitting a partial inventory when the lockfile format changes; `make install` passes `--registry=https://registry.npmjs.org` explicitly so `BUN_CONFIG_REGISTRY` cannot override the `bunfig.toml` pin (the pin's own comment names that override). `tests/release.test.ts` pins all three.
- [Internal] One byte formatter owns the promotion rule: `web/bytes.ts` `formatBytes` replaces the drifted copies in `app.ts` (`bytes`) and `resources.ts` (`formatRate`, which read `1023.4 B/s` beside the fleet panel's `1.0 KiB` for one count); `addReading` replaces a same-instant scrape instead of keeping a duplicate `at` that shortened `ratePerS`; `networkActivity` reads missing for a non-finite or negative latest rate instead of NaN; the k0s probe cut takes `PS_ARGS_CHARS` like its siblings instead of a literal `200`.
- Determinism: profile save/delete routes now stamp `.trash/` copies on the injected server clock (`ts`, the same seam `listProfiles` uses) instead of each function's `Date.now()` default, so a seeded replay names the same trash files; Nomad status lists allocation tasks and placement failures (groups, constraint/resource reasons) in name order before its caps instead of JSON key order, so the same Nomad reply in any key spelling replays byte-for-byte.
- Determinism: a bare `logLine` inside a request now stamps the injected server clock bound in request context (`ts` via `enterRequest`), so deep artifact/Nomad/Paseo/provisioning/budget/desktop failures replay byte-for-byte instead of real `Date.now()`; profile fsync/cleanup/trash log lines take the same `now` seam as their stamps; the probe Result card sorts rows by name and the Prometheus fleet merge renders injected labels in name order, so the same remote JSON or label set in any key spelling replays byte-for-byte.
- [Internal] CI/CD wiring: Dependabot now uses the dedicated `bun` ecosystem (only it updates `bun.lock`, the sole lockfile here; the `npm` ecosystem manages package-lock/yarn/pnpm lockfiles, none present, so its PRs bumped `package.json` without the frozen lockfile CI installs from), and the CI `push` trigger is scoped to the default branch plus `v*` tags so a PR-branch push no longer runs the gate twice (push + pull_request for the same commit); `tests/release.test.ts` pins both, and NOTICE/threat model say `bun`. No gate command, runner, action or timeout changes.
- [Internal] Threat model and `SECURITY.md` reconciled to HEAD through `b641837`: the `x-request-id` guard is substring-based for both credentials (a padded session token previously bypassed the exact-match check, `src/server.ts`), the `paseo` SSH-probe and `port` sortie-command metric kinds plus first-non-flag launch counting are recorded (`src/registry.ts`, `src/sortie.ts`), and `SECURITY.md`'s opening token claim now names the cookie-free `POST /api/otlp/v1/traces` ingest exception it previously contradicted. No behavior change, no new threat rows.
- [Internal] Biome gate widened without a reformat: 71 non-recommended rules the tree already passes (verified by clean per-rule `--only` runs) are now pinned at blocking severities in `biome.json` — correctness (`noPrivateImports`, hook/dependency guards), complexity (`noDivRegex`, `useArrayFind`/`useArraySome`/`useRegexpTest`, useless-return/catch-binding), performance (sync scripts, polyfill.io, img), security (`noDangerouslySetInnerHtml` and its children variant at error), style (no default exports/enums/namespaces/substr, collapsed-branch and member-accessibility hygiene), suspicious (`noAlert`, `noForIn`, `noDeprecatedImports`, undeclared-env and untrusted-license checks), and one a11y rule — with `tests/release.test.ts` pinning the exact per-group rule set and levels so dropping one reopens its defect class loudly. `preset: "all"` stays off (48 rules fire tree-wide), the formatter stays off (no de-facto tree format; enabling it would reformat 169 files for no defect), and rules the tree does not pass (`noCommonJs`, `noConsole`, `noShadow`, `noAwaitInLoops`, `useConsistentTypeDefinitions`, …) stay off for the owning reviews. Gate command, CI step and Biome version unchanged.
- [Internal] Instant parsing deduplicated: the field-arithmetic `parseInstantMs` body (55 lines, byte-identical in both) moves from the mirrored `src/time.ts`/`web/time.ts` twins into one root leaf `instant.ts` (beside `defined.ts`, imported by both; the browser still never imports `src/`), and both twins become one-line re-exports (`ServerClock` stays browser-only in `web/time.ts`). No behavior change — `bun test tests/time.test.ts tests/fuzz-web-time.test.ts`, typecheck, and the first-load wire budget all still pass.
- Text-encoding alignment: `SORTIE_MANAGER_PROFILES_DIR` (and the default under `XDG_CONFIG_HOME`/`HOME`) now resolves like launch and doctor dirs — as given, then NFC, then NFD — so an NFD spelling of an NFC-on-disk profiles dir no longer loads as a byte-distinct twin that lists empty and splits saves on byte-exact filesystems; the log-search inputs drop `maxlength` (browser UTF-16 units vs the server's folded UTF-8 byte cap and ASCII rid cap) so non-ASCII searches the server accepts are no longer stopped at the wrong unit; and the remaining unnamed `TextDecoder`s and `readFileSync(..., "utf8")` version reads name UTF-8 explicitly (fatal, BOM-tolerant where JSON is parsed), matching the convention every other boundary already states.
- Launch-copy spawn failures now collapse to the bare `cannot run sortie` like every other spawn path: `cleanLaunchResult` (`src/sortie.ts`) takes the same spawn half `fromSortie` (`src/server.ts`) and the `launchCopy` catch (`src/copies.ts`) already had, so `/api/launch` results and provisioning views no longer carry the configured binary path.
- One chosen accent: the lavender `--magenta` primary (the interchangeable indigo-on-dark default of generated dashboards) is now signal orange `--route` `#ff8a3d` (hover `#ffa14d`), the annunciator colour already native to the B612 cockpit it sits in. The token is renamed for what it paints — the selected machine's route and the primary key — across the stylesheet, both topology renderers, terminal cursor/ANSI slot, series palette, profile diagrams, sign-in plate and favicon; contrast on night/panel/raised/selection stays at or above the old lavender on every surface.
- Friction fixes in dialogs and machine actions: launch validation now says what is wrong (required, whole number, or range) instead of only naming the field; a failed manager-settings boot names the header Retry instead of asking to try again in a moment forever; single-machine Pull work and Release disable while running (a second click no longer stacks a second call) and their failures name the retry; the Nomad dialog shows Submitting/Stopping before its confirm so a slow submit is not silent; History names how many extra sessions to deselect past eight; the dashboard empty state names the filters to clear; the desktop Reconnect button is disabled while Connecting…; and header bar buttons show a progress cursor while disabled.
- [Internal] CI wiring: the workflow now pins `LC_ALL=C`/`TZ=UTC`/`SOURCE_DATE_EPOCH=0` at scope (the base `make` and `package.json` already pin locally), so a runner image default cannot flake the reproducibility suites, and runs `make sbom` on both legs — the CycloneDX generator previously had no CI caller and a lockfile-format break would have merged green until an audit ran it by hand; `tests/release.test.ts` pins both. No gate command, runner, action or timeout changes.
- [Internal] Hot-path preparation hoisted out of per-item loops: the topology caption fit reuses one grapheme segmenter instead of constructing one per caption, the telemetry scope summary folds its nine per-key mean passes into the seconds/samples pass (same online means, one walk per draw), a profile delete compiles its same-stamp trash pattern once instead of per trash entry, and the metric-history writes prepare their fixed statements once per instance instead of looking them up per sample. No behavior change.
- Paseo SSH probes and flagged launches keep their own metric kinds instead of folding to `other`: `paseo` joins the bounded SSH-probe kinds (and the Paseo probe caller passes it, not `probe`), `port` joins the bounded sortie-command kinds, and a flagged launch (`--backend=…` before `run`/`up`) counts under its command via the first non-flag argv element.
- Portability: the gauntlet journal probe caps its `run_start` pick with `grep … | head -n 1` instead of `grep -m 1`, which BusyBox grep on musl/Alpine remotes rejects on common builds (the whole journal leg failed there); `head` is the portable cap the same script already uses for its `ls` pick and event tail.
- [Internal] Threat model reconciled to HEAD: the OTLP-token scrub is credited to every `startServer`, the `x-request-id` credential guard, `artifacts` probe kind, launch-budget count-failure cause, hard fleet cap on journal/scrape caches, profile durability logging, Nomad body-cancel, and the `--backup-history` CLI entry point are recorded with file references; `SECURITY.md` verified against the code and left unchanged. No behavior change, no new threat rows.
- The request-id credential scrub is substring-based for both credentials: a session token supplied padded (`x<token>`) as `x-request-id` was echoed and stored raw in the log ring, bypassing the exact-match check that already scrubbed the OTLP token as a substring; such ids are now replaced with a minted id.
- [Internal] Infra wiring: the CI shellcheck step now prints its version from the just-installed pinned binary by full path (`GITHUB_PATH` only reaches later steps, so the bare name resolved the runner image's own unpinned shellcheck) and `make sbom` joins the `check-deps` gate (ungated on a bare clone it exited 0 stamping `NOASSERTION` on every component instead of naming the missing install); `tests/release.test.ts` pins both.
- Accessibility round 5: the 3D topology label layer is hidden from assistive tech (the focusable map host and its live region already name the focused machine, so visual labels no longer re-enter the reading order); the sign-in page gains a viewport meta so it reflows and zooms like the app; state-chip and render-mode help moves from hover-only title text to describedby text keyboard and touch users can reach; decorative status lamps in lanes and profile chips are aria-hidden; pane splitters announce their value in pixels; toasts stay 20s (focus/hover still pauses them, and the activity log keeps every notice).
- Paseo forward starts are retry-safe: `POST /api/sessions/:id/paseo` for the local port already live (or still pending) joins/replays the one forward instead of returning 502, and a different port while a forward stands is refused; a lost response or double-click no longer needs a stop/start cycle.
- One cockpit palette end to end: the sign-in plate now carries the app's panel and hair tokens instead of an off-palette navy pair, and the primary-button hover is the named `--magenta-hover` token instead of a loose hex; the launch and preflight option failures name the action and its retry instead of a generic still-loading line.
- [Internal] Resource bounds close the last unbounded paths: the journal/scrape TTL caches and token readings now enforce the fleet bound as a hard cap (oldest settled/stale entry evicted) instead of only sweeping expired entries when a new probe happens to run, so one-shot machines cannot accumulate answers and readings for the server's life; the Nomad dialog's poll interval and visibility listener are armed once at mount and disarmed on close instead of re-arming per open behind a consumed `{once:true}` close handler, so reopening no longer stacks permanent 5 s ticks; the Nomad fuzz model now rejects empty `token`/`Namespace`/`Region` like `readNomad`, and the first-load wire budget re-baselines to the measured entry size after the display-column caption fix.
- Error-path causes no longer swallowed into bare answers: a refused managed `sortie nomad start` logs its kind/exitCode/message beside the 502, a running Paseo probe answering unparseably logs its exit code and output tail beside the null version, a response-compression fault logs its route before serving identity, the history parent check names the inner stat cause, and browser profile-probe/stats-frame/GPU-frame failures warn with their cause instead of failing silent.
- Launch-budget aggregates refuse non-counts and out-of-ceiling lifetimes: `LocalLaunchBudget.reserve` refuses 0, negative, fractional and NaN machine counts (a negative claim released would mint headroom past the cap) instead of admitting them, and a configured TTL limit above the 30-day `MAX_TTL_SECONDS` ceiling (or NaN) is clamped to it, so neither an explicit `ttlSeconds` nor the default TTL can outrun the documented maximum. A non-count current count (negative, fractional, NaN/Infinity or unsafe) now fails closed (503) like a failed read instead of admitting past the cap.
- Observability pivots closed: artifact-probe failures and the launch-budget `info` count now log with the bound `rid` (a managed-Nomad start failure logs its sortie kind/exit cause instead of a bare 502), `artifacts` gains its own bounded SSH-probe metric kind instead of folding to `other`, an empty bound `rid` no longer leaks as `rid:""` on sortie/launch-copy/ssh-probe failure lines, and a failed telemetry-stream resume names its cause before killing the stream.
- [Internal] First-load bytes: the selected-machine telemetry chunk (`web/telemetry.ts`) loads on first machine pick instead of riding the entry chunk (entry gz 28720 B → 27853 B, back inside the 28500 B wire budget; samples arriving during the load replay in order, and a failed chunk names the retry in the telemetry status instead of silently losing the charts).
- [Internal] Concurrency hardening: a telemetry-history watcher rejoining a parked-idle collector now unparks and resumes it like a browser watcher (the idle timer previously stopped the collector under the history subscription, and its interactive stream never sampled without a resume); the in-flight probe dedup and the Paseo tunnel timeout now identity-check their cleanup, so a stale `finally`/timer cannot evict a successor's entry. No behavior change on the common paths.
- [Internal] Build-review fixes: the browser harness's missing-Chromium hint and `docs/browser-e2e.md` now name `uvx playwright==1.61.0 install chromium` (the pinned driver) instead of an unpinned `uvx playwright` that floats to latest and installs a Chromium the pinned driver cannot launch; CI's timed install/check/validate steps capture the gate exit code via `|| _rc=$?` so the `gate-step:` timing line prints even when the gate fails under `bash -e` (previously dead code on failure); and the profile-trash stamp test expects the same-instant `-2` copy the trash fix preserves instead of the overwritten single copy.
- Numeric display guards: session ages name no age for a non-finite clock instead of a NaN/Infinity age poisoning the median and sort, the telemetry-history mean divides each sample before adding so opposite-signed extremes near 1e308 keep their true finite mean instead of overflowing to missing, VRAM share clamps to the 0-100 axis like memory, `gpuReadout` names non-finite readings n/a instead of literal `NaN%` text, negative byte counts keep the one-decimal form their magnitude earns, and a corrupt stored pane size falls back to no preference instead of poisoning the splitter's clamp and ARIA value.
- Portability fixes: a profile overwrite at one clock instant no longer overwrites the earlier `.trash/` copy (superseded copies now share the delete path's `-2`/`-3` suffix allocation, so every version stays recoverable and the prune tiebreak applies); workload TTL is gated on the schema advertising `run --ttl` alone, not on an OS-name check, so any POSIX host running a capable sortie build gets TTL; the demo fleet's `iso()` probes for `perl` before using it as the last date fallback instead of assuming it exists.
- [Internal] Module ownership cleanup: `errnoCode` moves from `src/profiles.ts` to leaf `src/errno.ts` shared by `config.ts`/`launch.ts`/`server.ts` (bare `NodeJS.ErrnoException` casts in `config.ts` and the inline errno read in `launch.ts` gone; re-export kept through `profiles.ts`), and the `stopSampling` re-export through lazy `web/insights.ts` gains a comment naming why the facade exists (a static import of its owner `web/profile-views.ts` would pull 490 lines into the first-load entry past its wire budget). No behavior change.
- [Internal] Agent-rules accuracy pass: `AGENTS.md` gates now name `check-tools` (`python3`/`curl` on `check`/`test`/`verify`), the full `check-deps` target list, `make test-browser` and `make sbom`; Security homes the OTLP bearer in `src/config.ts`, marks the kill `started` guard optional, and lists the remote-derived RFB `port` splice; Layout names `scripts/sbom.ts`, `drainStderr`, profile `.trash/` retention, the real `logLine` API, and the entry's static-vs-lazy `web/` split. No behavior change.
- Renderer geometry guards: GPU ribbon tangents now reject a non-finite squared length (a huge finite tangent squared to Infinity and normalized to (0, 0), collapsing the ribbon corner onto its sample), and the telemetry-history canvas caps its device-pixel scale like the viz canvases instead of trusting an unbounded ratio as a bitmap size.
- [Internal] Remove machine-written noise: one shared `drainStderr` in `src/spawn.ts` replaces the duplicated stderr-tail readers in the collector and desktop streams (with one `STDERR_KEEP`), the unused `JSON_COMPRESS_MIN_BYTES` alias is gone, and the 21 copy-pasted `process.stderr.write` captures in tests share `tests/fixtures/capture-stderr.ts`. No behavior change.
- No dead ends in the fleet and profiles: "Clear filters" on the empty fleet list now also resets the profile-view scope, so the remedy the empty state offers actually restores the machines it hid instead of re-rendering the same empty list; discarding unsaved profile edits confirms on the shared styled `ask()` dialog like every other destructive action, instead of the browser's native prompt; and action failures (bulk, artifacts, Nomad/History open, preset save, profile save/delete, dialog open) name the action and the retry instead of showing a bare error line.
- [Internal] Build hermeticity closes: `bun run validate` runs the locked Biome through the pinned bun like `tsc` (its `#!/usr/bin/env node` launcher made Node an undeclared prerequisite of the bun-only clean clone), CI's timed gate steps print their wall time on failure as well as success (`bash -e` swallowed the line exactly when a gate failed), the Makefile treats an empty `SOURCE_DATE_EPOCH` as unset like package.json's `:-0`, and the browser harness declares its `requires-python = ">=3.10"` floor in its PEP 723 metadata.
- Recoverable local state, continued: the documented history snapshot is now reachable — `bun src/server.ts --backup-history <dest>` writes one consistent, fsynced, refuse-overwrite snapshot of the configured database without serving or spawning sortie (exit 1 on failure, 2 when history is unconfigured), so a cron backup can actually run `MetricHistory.backup()`; profile overwrites now preserve the superseded script in `.trash/` (newest 32 per name, rename back to restore) instead of silently destroying it, like deletes already did. Backup, RPO/RTO and restore steps: `docs/recovery.md`.
- Dependency audit closure: the redistributed B612 font copies now carry their full OFL-1.1 texts (`web/fonts/OFL-B612.txt`, `OFL-B612-Mono.txt`, byte-checked against the pinned packages), `make sbom` emits an untracked CycloneDX 1.6 inventory from `bun.lock` (purl, license and sha512 per package, Playwright as the test-only PEP 723 pin), and Dependabot (`.github/dependabot.yml`) proposes reviewed weekly bumps for npm, pip and SHA-pinned Actions; the release tests pin the Playwright version across `run.py`, NOTICE, the e2e doc and the SBOM generator. No version changes; `bun audit` stays clean.
- First-load wire trims: the document compresses at the cached-asset level (zstd 19/gzip 9, built once per server: 19,163 B raw → 4,962 B zstd instead of 5,214 B at zstd 6), the dashboard module is imported once instead of per fleet poll, and the Nomad/provisioning dialog ticks skip fetching while the tab is hidden (each refreshes on return).
- Topology hub captions now fit by display columns instead of UTF-16 units, so a CJK, flag, ZWJ-emoji or combining-mark backend name keeps its full "running" caption at the width it renders at (and drops to the compact count only when it truly overflows); the collector and desktop stderr tails name UTF-8 explicitly and flush a sequence truncated by the child death instead of dropping it.
- [Internal] Fuzz the artifact and Nomad-catalog parsers: seeded structure-aware harnesses pin `readArtifacts` (remote entries/base64 caps, preview redaction) and `readNomad` (catalog acceptance model) invariants.
- Profile delete/save durability failures are named in the log: a failed trash move logs its cause before the hard-delete fallback, a failed trash prune logs instead of vanishing, and directory-fsync/tmp-cleanup failures after a save log their cause — the outcome is unchanged, but a lost soft-delete guarantee or durability gap is no longer silent. Nomad reads cancel the response body stream on a read error or timeout abort before rethrowing, so a failed reply cannot leave its socket pinned by a locked reader.
- Config validation fails fast at startup: a `SORTIE_MANAGER_HISTORY` path naming a directory or a missing parent stops startup naming the variable instead of failing after bind with raw `EISDIR`/`ENOENT`; a Nomad catalog with an empty `token`, `Namespace` or `Region` is rejected as invalid instead of failing at submission; the OTLP ingest token is dropped from the process environment by `startServer`, so inherited-env spawns (`sortieJSON`, `sshProbe`, collector, Paseo, desktop) cannot leak it to sortie children.
- DST-safe time rendering and trash stamps: timeline instants canonicalize to UTC so the fall-back repeated hour (1:30 AM EDT vs EST) stays distinct, history/insights/profile clocks carry the zone abbreviation like the fleet view, and profile-trash stamps zero-pad so name order stays chronological across a stepped wall clock.
- Fix profile trash losing copies: two deletes at the same clock instant no longer overwrite one trashed copy (later copies take a `-2`/`-3` suffix), and the 32-copy prune orders copies by numeric stamp instead of filename, so a stamp crossing a base36 digit-length boundary cannot make the prune discard the newest copies. A frozen-clock save/delete loop past the 32-copy cap now also keeps the newest copies: same-stamp copies take a zero-padded `_000001` sequence one past the largest suffix still present (never a reused pruned slot, which sorted a fresh copy oldest), so name order stays deletion order and renaming the lexicographically last trash file back restores the last delete.
- Document the launch-budget variables in the README configuration table: `SORTIE_MANAGER_MAX_MACHINES` (1 to 10,000 saved sessions plus reserved copies) and `SORTIE_MANAGER_MAX_TTL_SECONDS` (1 to 2,592,000 default detached lifetime), both already accepted by `loadConfig` and detailed in `docs/launch-budgets.md` but missing from the table readers reach first.
- First-paint hints match the critical path: the grouped-machines (lanes) chunk `drawTopology` imports on the first fleet paint modulepreloads at low priority beside the entry instead of waterfalling behind the entry parse and the fleet answer, and the `/api/meta` preload drops from high to low priority so it no longer competes with the entry, CSS and fleet poll it does not gate.
- [Internal] No gate check passes silently any more: missing `python3`/`sh`/`curl` prerequisites fail naming the tool instead of an early return, every premise skip (no `/proc`, root, missing `setsid`/`perl`, shallow clone) prints a `SKIP …` line to stderr saying what did not run and why, and the POSIX scrape loop asserts it ran over at least one shell; CI's install/check/validate steps are named and print their wall time (`gate-step: … Ns`). The last unannounced legs name themselves now too: a collector or scrape shell missing from `PATH` prints its own `SKIP … under <shell>` line while the sibling leg still runs, and a browser run without `TEST_FULL_GRAPHICS=1` prints `SKIP full-graphics connections scenario:` instead of omitting that leg in silence.
- [Internal] Build gates name their host tools: `make check`/`make test`/`make verify` run a `check-tools` prerequisite for `python3` and `curl` (the unpinned host tools the suites spawn), so a missing tool fails naming it instead of a bare expect mismatch, a silently skipped desktop leg, or a crashed wire-fetch child; the desktop fallback test throws the same named error on a direct `bun test` run. CI installs the pinned shellcheck under `RUNNER_TEMP`, not the home bin dir, so no home state can shadow it.
- Error logs no longer carry a stack field: `errFields` keeps only the redacted message, and the `/api/logs` ring drops any `stack` a caller logged, so internal install paths and captured values do not reach the page through the log search. A `sortie` timeout message likewise names only the command, not the joined launch argv.
- Accessibility: discarding unsaved profile edits now asks through the styled confirm dialog instead of a native prompt, which cannot run inside the modal Profiles dialog without trapping focus; the Nomad dialog's 5-second refresh no longer rewrites its status line or identical allocation rows (which moved a screen reader's cursor and flooded announcements) and defers updates while its task select holds focus; the sessions-by-creation chart gains a keyboard cursor with an announced reading; and profile metric sort buttons carry their accessible name before the first click, not only after.
- Config observability: ready line now reports launch limits, history, Nomad and OTLP-ingest state (null when off); bad SORTIE_MANAGER_NOMAD names its cause; README gains launch-budget keys.
- Name the next step when a dialog cannot load or save: Nomad shows a loading state, disables every action while busy, and reports failures with their retry; Telemetry History clears its stale chart on failure and its empty states name the fix; Artifacts, Doctor and Resources failures and the empty profiles/resource states say how to recover. Closing Profiles or loading another profile with unsaved edits asks before discarding them (Escape included).
- [Internal] Fix the Nomad submission test broken at HEAD (duplicate `keyed`/`nomad` declarations blocked `tsc`); reconcile its submission counts, and correct `AGENTS.md` gate/Layout/security claims to the tree (third shell script, Biome-on-tree validate, OTLP ingest exception, missing modules).
- Terminal launch slots are freed exactly once: the provisioning slot and launch-budget reservation behind a `/ws/launch` terminal now ignore a second release, so a socket close racing the process exit cannot drive the active count negative and admit more concurrent launches than the cap; the Nomad dialog drops its redundant discarded key mint and holds one `submitKey` key per submit across retries.
- Nomad job submits and stops are retry-safe: `POST /api/nomad` accepts an `Idempotency-Key` (10-minute bounded ledger; reuse with a different job/action is 409, a failed run frees the key) and unkeyed overlapping duplicates coalesce to one registration or stop, so a lost response or double-click no longer registers or stops a job twice; a keyed retry replays the accepted evaluation instead of submitting again, and the Nomad dialog holds one idempotency key per submit across retries like launch and release.
- Close the remaining floating dependency ranges: `overrides` in `package.json` now pins the type-only transitives upstream declares as `*`/`>=`/`~` (`@types/node`, `undici-types`, `@types/webxr`, `@types/stats.js`) at their locked versions, `package.json` declares `"license": "UNLICENSED"`, and `NOTICE` names every locked package including `@biomejs/biome` and the browser harness's Playwright pin, so a new dependency cannot ship without a license trace. No version changes; `bun audit` stays clean.
- Anchor the telemetry-history bucket grid at the requested range start instead of the host epoch, so a wall-clock step (or a fall-back repeated hour) cannot leave the first bucket empty or push a sample one bucket past the end; log lines stamp an unnameable instant as `null` instead of dropping the line.
- A machine state this build does not recognise now reads as caution (amber, "finished or unknown") instead of calm stopped/idle, so a new backend status surfaces for attention rather than hiding in the stopped count.
- Keep a typed workload lifetime: the launch draft now preserves `ttlSeconds` across a closed dialog like every other field, and the budget setup no longer clears it on open. Complete the `config.example` template with the optional Nomad, OTLP, history and launch-budget keys.
- Complete two half-wired launch actions: the kernel-log button now carries the stopped-machine reason like every other live action, and a preset's workload lifetime survives save and restore instead of being dropped.
- CLI entry point declares its contract: `bun src/server.ts --help`/`-h` and `--version`/`-V` print to stdout and exit 0 without loading config or running sortie, unknown arguments print usage to stderr and exit 2 (invalid config stays exit 2 on the stderr JSON log, runtime failures exit 1), so scripts can probe help/version and tell usage from failure by exit code alone. The demo and fake sortie stand-ins follow the same map (`--help`/`--version` exit 0 on stdout, usage exit 2 with one structured `{"error":{kind,message}}` object on stderr).
- Recoverable local state: deleting a custom profile now moves it to `.trash/` in the profiles dir (newest 32 copies kept, rename back to restore) instead of unlinking it, profile saves fsync file and directory, and the metric-history database pins WAL + `synchronous = FULL` with a consistent `MetricHistory.backup()` snapshot for off-host copies. Backup, RPO/RTO and restore steps: `docs/recovery.md`.
- Reshape the cockpit identity: B612 now leads the UI stack instead of system-ui, the blue night plate gives way to night-flight green neutrals, panel corners tighten to instrument scale, and the sign-in and history charts carry the same palette instead of a second one. Accessibility fixes in the same pass: core meters always carry min/max, pane splitters expose value text and PageUp/PageDown large steps, control borders use the contrast token, and a launch validation error is described by the status text without clobbering an existing hint.
- Count `info`, `history` and `nomad` sortie calls under their own command label and keep shutdown `cancelled` outcomes apart from failures in both the counter and the failure log; log a throwing launch-budget count and a failed Paseo tunnel forward with their cause instead of swallowing it into a bare refusal. Sync the route fuzz model with `routeOf` (history/logs/nomad/OTLP, paseo/artifacts/timeline, provisioning jobs), which had drifted behind the implementation.
- Trim per-log-line allocation in `logLine`: the row is built in one pass on a null-prototype object instead of allocating an entries array, a mapped copy and a spread copy per call (measured ~2x on a 50k-line synthetic at the same output). A `__proto__` field now logs as data instead of being swallowed.
- [Internal] Import graph is acyclic: shared log-line types live in leaf `src/logtypes.ts` (the `log.ts`/`log-search.ts`/`requestctx.ts` cycle) and shared page wire shapes (`Item`/`Card`/`Run`) live in leaf `web/types.ts`, so the lazy dashboard modules no longer type-import the entry `web/app.ts` back. No behavior change.
- Clean-clone contributor path: `make test` now names `make install` on a bare clone instead of failing page-build suites with Bun's `Could not resolve "@fontsource/..."`; recalibrate the first-load wire budget to its measured size; document the `python3` test prerequisite and the `uv`/Chromium browser-suite prerequisites in README/CONTRIBUTING.
- Fixed rate and average display math: disk/network rates that round up to a whole next unit now promote (`1023.96 B/s` reads `1.0 KiB/s`, not `1024 B/s`), and overflowing fleet/scan/history averages read as missing instead of `Infinity`; profile meters clamp to 0-100%.
- Fix Unicode matching leftovers: fleet and log search fold capital ẞ to ss like ß, and Prometheus counter lookups and history workload terms drop lone surrogates to the U+FFFD spelling stored for them.
- Terminals fall back to pipes when the host cannot open a PTY (headless CI sandboxes, restricted `/dev/ptmx`, minimal musl images), so launch/attach/components sockets still run the validated argv instead of refusing to spawn; the collector's NVIDIA leg uses plain `timeout 1` so BusyBox hosts report GPU data instead of silently dropping it.
- Surface dropped-error causes instead of swallowing them: a throwing telemetry history write no longer escapes collector startup or skips its retry, a failed provisioning copy names its cause, and failed optional Nomad status reads are logged before degrading.
- Name what to do next when manager logs, the job timeline, provisioning jobs or a Paseo forward fail, and confirm artifact downloads. Show a loading state in the provisioning queue instead of a blank list.
- Reconcile the threat model and `SECURITY.md` with HEAD: optional launch budgets, builder-enforced argv invariants, opener/permission headers, and the desktop-stall module now match the code.
- Cancel a truncated Nomad reply's unread tail and stop desktop/telemetry stderr readers with their streams, so neither pins a socket or pipe past its owner.
- Check TypeScript, tests and JSON with Biome. Validate required values at runtime and preserve gaps in chart data.
- Compress polled API JSON on the wire: GET replies at or above 1 KiB negotiate zstd/br/gzip (cheap per-request level, `Vary: Accept-Encoding`) at the one `/api/` finish point, so fleet, gauntlet, history, and log polls shrink instead of resending identity bytes; small, POST, and undecodable-encoding replies stay identity and `no-store` is unchanged.
- Biome now also enforces undeclared-dependency, import-extension, import-cycle, skipped-test, `var`, namespace-import, re-export-all and iframe-sandbox rules the tree passes, pinned in `tests/release.test.ts`.
- Bound `sortie -o json` nesting at parse time and fuzz the JSON tree cleaners plus OTLP, Paseo, timeline and query parsers, so a deeply nested backend answer cannot fail the request path.
- Terminal and launch-copy builders now enforce their own session-id, command and copy-count rules for every caller, not only the HTTP entry points.
- [Internal] Harden the CI gate wiring: full-history checkout so the changelog/tag tests run in CI instead of silently skipping, per-ref concurrency that never cancels a release-tag run, fail-closed shellcheck platform pairing (OS+arch) instead of an arch-blind chained expression, arch-scoped Bun cache keys, and a `make test-browser` uv check plus a named-path `CHROMIUM` failure.
- Name page-build chunks from content independent of Bun output order.
- Fixed Unicode matching on the log-search and history-workload paths: log search now folds NFC, full case folding (ß to ss) and final sigma like the fleet filter, with its 256 limit counted in folded UTF-8 bytes; history workload lookups fold to the NFC form stored for them; artifact paths with lone surrogates are rejected instead of passing the U+FFFD check to the wire; Nomad and Paseo decoders name UTF-8 explicitly and the Nomad catalog decodes fatally (BOM-led catalogs parse, invalid UTF-8 is rejected). Tests cover each case.
- Fix the GPU scope trace mapping: values now rise from the chart bottom like the Canvas 2D trace instead of starting at the top edge and clipping above the chart.
- Remove fabricated type evidence: dedup claims carry no placeholder promise, gauntlet agent maps keep their null prototype when sorted, log rows and artifact entries are built field-by-field, doctor cleaning shares one tree walk, and the desktop socket narrows once to its typed form.
- Never echo the session token as a request id, expose the profiles directory in `/api/meta`, or name the configured sortie path in page-visible spawn errors.
- Complete the bare spawn-error rule for `sshProbe`: probe and gauntlet per-machine tails no longer name the configured sortie path or spawn exception (detail stays in operator logs); reconcile the threat model with capability-probed remote tools and hashed font variants.
- Provisioning job ids and settled-job retention now read the injected clock and job-id source (`Config.now`/`Config.jobId`), so a seeded replay lists the same ids and expires the same jobs as the first run.
- Probe remote tools by capability so BusyBox/musl images without `readlink`, `timeout` or a `python3` name still serve Paseo status, artifact browsing and desktop fallback.
- One palette everywhere: the sign-in page now quotes the app's cockpit tokens (night plate, panel, magenta route, selection) instead of its own pink/blue set, and the dashboard ring, session timeline and telemetry-history series derive from the shared `COLORS` palette in `web/series.ts` instead of two orphan hex lists; the timeline drops its gradient fill for a flat trace, and B612 leads the UI font stack with `system-ui` only as the pre-webfont fallback.
- [Internal] CI cache key hashes `.bun-version` beside `bun.lock` (a Bun bump changes cache layout while the lockfile may not), every CI step carries a timeout so a wedged step names itself, the shell-script list is one `SHELL_SCRIPTS` entry shared by `make shellcheck` and `bun run check`, `make test-one FILE=tests/browser/run.py` points at `make test-browser`, and the browser harness names the fix for a missing `PATH` or an uninstalled bundled Chromium.
- Log the cause behind Nomad HTTP and oversized-reply failures, invalid artifact probe replies, and a live terminal pipe read, and keep a failed Paseo status refresh and failed resource samples visible instead of falling back silently.

- First-paint wire trimmed: GET API 200 replies revalidate (private/no-cache plus strong ETag, 304 on match; non-GET and errors keep no-store) so the head meta/sessions fetch preloads are reusable by the first fetch instead of discarded; the B612 700 and B612 Mono preloads (32,292 B) drop, only the 400 face preloads and the rest ride the CSS at paint with font-display swap; the telemetry chunk (3,756 B) modulepreloads low beside the entry instead of waterfalling behind entry parse and first pick; and a failed distro-mark chunk now names the missing mark beside the OS text instead of losing it silently.
- Provisioning launches join across keyed and unkeyed retries: an unkeyed duplicate of a keyed in-flight launch (or a keyed retry of an unkeyed one) now replays the same job instead of provisioning a second fleet, and the adopted key replays within retention; a lost response retried without the page's key no longer launches twice.

### Breaking changes (continued)

- **Breaking: spawn errors no longer name the configured sortie path, and
  `/api/meta` no longer carries `profilesDir`.** Before: a missing-binary
  reply read `cannot run <configured path>: <detail>` (for example
  `/api/gauntlet` returned that path verbatim), and `GET /api/meta`
  included the absolute `profilesDir`. After: both read the bare
  `cannot run sortie` (the path and detail remain in the operator log
  line), and `/api/meta` omits `profilesDir` — drop the field; the shipped
  page never read it. A request id equal to the session token is likewise
  no longer echoed back as `x-request-id` or stored in the log ring: a
  fresh id is minted instead.
- **Breaking: error log rows no longer carry a `stack` field, and a
  `sortie` timeout names only the command.** Before: `errFields` put a
  redacted `stack` (or `null`) on every error row, the `/api/logs` ring
  served it to the page, and a timeout read
  `sortie <joined argv> timed out after <ms> ms`. After: rows carry only
  the redacted `error` message, the ring drops any `stack` a caller
  logged, and the timeout reads `sortie <command> timed out after
  <ms> ms` — drop any `stack` matching; parse the command, not the argv.

## [0.10.0] - 2026-12-12

- Validate HTML and CSS with lockfile-pinned Biome. No separate Java or checker download is required.

## [0.9.0] - 2026-12-12

- Display profile details and resource metrics independently, share simultaneous probes and fetch Paseo status in one SSH call. Preserve keyboard focus when an overview finishes loading.
- Reuse SSH connections between recurring profile scans and when opening details. Idle collectors stop polling and expire after 45 seconds.
- Show active AMD GPU utilization, VRAM and temperature through Linux sysfs. Defer host inventory for snapshots and avoid a second full journal scan.
- Reduce fleet snapshot CPU and traffic by skipping process scans and redundant filesystem and GPU reads. Count each session once in Gauntlet totals.
- Wrap fleet and machine metrics on narrow screens and enlarge mobile action buttons.
- Return keyboard focus to the original machine control when leaving details.
- Place backend labels beside connection nodes and show running and total machine counts in both renderers.
- Wrap workload metrics on narrow screens, keep worker table headings visible and group Nomad placement fields.
- Show observed k0s peer paths and filter workers by direct, peer relay, DERP, idle, offline or unknown paths.
- Condense repository documentation and comments. Require a clarity and completeness review whenever documentation changes.
- Filter Blender workers by frame reporting and sort by the fraction of each assigned range started.
- Sort workload tables by resource use and compare average readings across the last 24 completed scans.
- Fold individual dashboard cards. Pause workload sampling while folded and retain readings when sorting.
- Preview large machine groups inline and expand them individually without losing the selected machine.
- Fold Machines and Topology independently. Drag either divider or use arrow keys to resize it. The browser remembers both sizes.
- Group the fleet by workload, backend, repository or health. Keep connections available separately.
- Show workload readings for the selected profile, including Blender frame ranges, worker utilization, cluster health and job results.

## [0.8.0] - 2026-12-12

- Keep the topology visible alongside Gauntlet totals, scope resource samples to the filtered list and keep dialog actions accessible on narrow screens.
- Add profile views, a session creation chart, median session age, profile and state breakdowns, and a k0s reference diagram distinguishing the external peer relay from the control path.
- Show machine identity and session details on separate lines, reveal bulk actions on selection and prioritize failed machines by default. Saved sort choices still apply.

## [0.7.0] - 2026-12-12

- Inspect disk and network rates, set optional machine and lifetime limits, and configure managed Nomad catalogs with mutual TLS and ACL credentials.
- Run the [Chromium walkthrough](docs/browser-e2e.md) against local fixtures with `make test-browser`.

- Add an optional Nomad catalog for job submission, stop, scheduling status, allocation CPU and RSS, worker session mapping, and bounded task logs. Managed catalogs can wake Sortie's local Nomad server on writes.
- Show Sortie session names and searchable labels. Authenticated Prometheus scrapes include `sortie_manager_machine_info`, keyed by the session ID used in `sortie.session.id`.
- Correlate Gauntlet reviews with microagent runs from authenticated OTLP/HTTP JSON traces. The ingestion route has its own request metrics and access-log label.
- Add NVIDIA GPU utilization, per-session chart history and observed duration, and disconnect alerts to machine telemetry.
- Show progress for bulk pull, component checks and updates, and release. Cancel queued targets or retry failed ones.
- Show the Paseo daemon version and running and total agent counts where supported. Start and stop loopback SSH forwards from the machine panel.
- Open a terminal in the session directory and browse session artifacts with bounded text previews and downloads.
- Search recent redacted manager logs and inspect Sortie lifecycle events in a machine's job timeline.
- Compare fleet CPU, GPU, memory and filesystem snapshots. Save copy count and attachment in named presets, queue detached launches, and track or cancel queued copies.
- Persist opt-in SQLite metric history for session and workload comparisons. Route alerts to history and local logs. Show NVIDIA VRAM and temperature alongside utilization.

Add entries with the change they ship. Every commit touching `src/` or `web/` must update this file (`tests/release.test.ts`). Test-, docs- and CI-only commits are exempt. At release, move the section under a new version heading and bump `package.json` `version`, the single source for the manifest, tag and changelog. Update `SECURITY.md` and `docs/THREAT_MODEL.md` in that commit (a test fails when they drift).

## [0.6.0] - 2026-12-12

- [Internal] macOS CI coverage: the launch-dir normalization tests now expect the input spelling on normalization-insensitive filesystems (APFS) and the stored spelling on byte-exact ones (Linux); the `src/launch.ts` comment no longer calls APFS NFD-storing. No behavior change.

### Fixed

- Desktop connect no longer forks `tr` once per remote process to find the VNC port (`src/desktop.ts` `DESKTOP_SCRIPT`): a single `grep -l -e -rfbport` picks the candidate `/proc/*/cmdline` files first, cutting discovery from ~2 s to ~0.03 s on a host with ~1,450 processes. Remote machines now need `grep` for port discovery (without it the port falls back to 5901, as before when `tr` was missing).

## [0.5.0] - 2026-12-12

- [Internal] Module-boundary pass: request context leaves the log sink (`src/requestctx.ts`, structural `SortieCounter`, so `log.ts` no longer imports `registry.ts`), capped concurrency leaves process spawning (`src/concurrency.ts` `bounded()`), and desktop socket delivery plus login-page bytes leave the entry file (`src/desktopws.ts` `wsDesktopSend`, `src/loginpage.ts` `LOGIN_PAGE`); `src/server.ts` keeps auth, routing and wiring only. No behavior change.
- [Internal] Self-metrics and fleet-page writers share Prometheus label escaping (`src/promlabel.ts`). `age()` computes `since()` once.
- [Internal] Documentation audit: desktop connector doc now names both branches (bash `/dev/tcp`, else a `python3` socket pump); `src/log.ts` names `enterRequest` (in `src/server.ts`) as the request-context binder, not the removed `runInRequest`; docstrings added for exported APIs that had none (`parseInfo`/`toMetrics`, `routeOf`, `redact`/`redactDeep`, `buildPage`, `parseProbe`, `copyCount`, `PROFILE_NAME` and the profile CRUD functions, `HISTORY`/`warpRow`/`LAMP_COLOR`); `AGENTS.md` module map completed for `src/promlabel.ts` and the desktop connector.
- [Internal] Test-quality pass: direct pins for `termArgv` (every kind's exact argv, `show`'s 7-40 lowercase-hex window at both boundaries, `components` check/update verbatim), `redactDeep` (nested values and keys), `escLabel` and `cleanLoneSurrogates`; tightened loose assertions (cached-ls replay `kind`/`exitCode`, ssh failure-line count, byte-exact served fonts, journal/scrape probe deltas) and made the `stopAll` desktop test assert the stream process dies, not only the socket closes.
- [Internal] Agent-rules pass: `AGENTS.md` Layout now names `src/promlabel.ts`, and its login, streaming-cap, CI/validate and changelog claims match the code and the `make` targets.
- [Internal] Portability pass on the claimed Linux/macOS hosts and POSIX-sh remotes: the pid-kill starttime guard now counts `/proc/<pid>/stat` field 22 after the parenthesised comm (a comm holding spaces/parens no longer misreads a later field); CRLF Prometheus pages merge identically to their LF twins instead of rendering empty; the demo fleet's seeded jitter uses a portable LCG instead of bash `RANDOM` (whose sequence differs between bash 3.2 and 5), so a pinned demo replays byte-for-byte on either; CI fetches the shellcheck tarball for the runner's actual architecture instead of assuming it from the OS.

### Fixed

- Fractional telemetry counters now read as missing instead of feeding rates (`src/stats.ts` `parseSample`): a fractional `ctxt` or TCP retransmit count, a fractional netdev rx/tx/error field, and fractional disk sectors or busy-ms each made that reading (`ctxtPerS`, `tcpRetransPerS`, the interface/disk row) missing, extending the whole-count rule already applied to loadavg counts, `oom_kill`, meminfo/TCP-inuse reads and filesystem sizes. Whole counts, including exponent spellings of them, are unchanged.
- Sortie JSON documents keep a `__proto__` key as data (`src/sortie.ts` `cleanLoneSurrogates`/`cleanDoctorReport`): both tree walks assigned rebuilt keys onto a plain object, so a remote `__proto__` field set the result's prototype and vanished from the served JSON (its redacted doctor value with it). Both now build with `Object.fromEntries`, which defines the key as an own property.
- A remote per-core index past 1024 is a malformed line, dropped at parse (`src/stats.ts` `parseSample`, `MAX_CORE_INDEX`): `cores[]` is index-sized, so a `cpu100000000` line from a hostile machine sized a 100M-slot sparse array that `toMetrics` then walked hole-by-hole (seconds per sample) and JSON-serialized to the browser — an allocation sized by remote text, the one shape the telemetry parsers had not bounded. Legitimate core indices are unaffected.
- A keepOnClose terminal's orphan-reap timer is no longer stranded by a duplicate socket close or left live across shutdown (`src/server.ts`): the close handler now clears any timer a previous close armed before arming a new one (overwriting the handle made the earlier timer uncancellable, so the process group could be killed twice), clears it when the process already exited, and `stopAll` clears it for parked keepOnClose terminals instead of letting it fire into a stopped server. The desktop python-fallback test now skips on hosts already running a VNC server, whose `/proc` cmdline the script's port discovery would otherwise pick over the test's fake (`tests/desktop.test.ts`).
- Doctor reports and launch-copy failures now mask credential-shaped values (`src/sortie.ts` `cleanDoctorReport`/`cleanLaunchResult`, applied in `src/server.ts`): these two reachable stdout/stderr payloads were the last display paths returned unredacted while the `fromSortie` envelope, probe tails, logs and metrics labels already masked them (`src/redact.ts`). A `sortie doctor` check message or a launch failure naming a credential flag handed its value to the page verbatim; both now read `[redacted]` like every other remote tail. The desktop stream's close reason takes the same mask.
- `make run`/`make demo` now refuse a bare clone without `node_modules` (via `check-deps`), naming `make install` instead of starting the server and answering every page with a 503 `Bundle failed`; `make check-vnu` refuses any JRE whose major is not 21 (CI pins temurin 21.0.5+11), so local validate cannot silently run under a different JVM than CI. The page-build reproducibility test now also varies the checkout path itself, not only cwd/locale/TZ.
- Document and API responses gain `Cross-Origin-Opener-Policy: same-origin` and a denying `Permissions-Policy` (camera/microphone/geolocation/payment) alongside the existing CSP/nosniff/frame headers (`securityHeaders` in `src/server.ts`): the page never uses those features or an opener link, so the grants are removed without behavior change.
- Metrics HELP text folds to NFC and blank short names fall back to the full name (`src/metrics.ts`, `web/app.ts`): HELP strings spelled NFD previously rode to Prometheus un-folded while labels already folded, and a machine whose short name is blank (or folds to blank) showed an empty fleet label instead of its id. Same values, unfolded spellings only.
- `SECURITY.md` redaction claim and threat-model T9/§4/§5 now match the shipped doctor/launch/`fromSortie`-success redaction above (they still named those payloads unredacted after the fix landed). Display-only; no behavior change.

### Breaking changes

- **Unknown perf samples are refused instead of relabelled, and unreached
  timings are refused instead of logged.** Before: an unknown
  `POST /api/perf` transfer `type` was silently logged as `http`, and an
  all-zero `ttfb`/`load` sample (a clock that never reached the work)
  passed the non-decreasing check and was logged. After: an unknown
  `type` is a 400, and `ttfb === 0` or `load === 0` is a 400. Callers
  averaging perf samples must not send unknown protocols or zero timings
  expecting them to be recorded.
- **Case-variant `SORTIE_MANAGER_*` keys now stop startup.** Before: a
  lower- or mixed-case spelling (`sortie_manager_port=9999`, including the
  Turkish dotted/dotless-I foldings) matched no known key and was silently
  ignored while the server ran on defaults. After: startup aborts naming
  the variable (`variable names are case-sensitive`). Remove every
  case-variant spelling; the exact `SORTIE_MANAGER_*` names are unchanged.
  Empty values still count as unset.
- **The CSP `connect-src` no longer names the default port 7777.**
  Before: a server bound on any other port also allowed page sockets to
  `ws://127.0.0.1:7777` (and localhost/`[::1]` at 7777). After: only the
  bound port is named. Page code that (unusually) opened sockets to a
  second sortie-manager on 7777 from a page served on another port is now
  refused by the browser; the normal same-origin page is unaffected.
- **Unmatched routes are denied before they are 404s.** Before: a path
  matching no handler answered 404 to anyone. After: the fall-through runs
  the same `denied()` check as matched routes (cookie always; acting verbs
  also Origin), so an unauthenticated or cross-origin request to an
  unknown path is 401/403/421, not 404. Authenticated same-origin callers
  still get 404.
- **`top` rows carry only killable pids, and launch `envFile`/`image`
  refuse the gauntlet and shell profiles under both launch forms.**
  Before: pid 0 and pids past the kill cap (4194304) appeared in `top`
  with an end button that could only 400, and `envFile`/`image` were
  accepted with the `gauntlet`/`shell` profiles. After: such pids never
  reach `top`, and `envFile`/`image` with those profiles are a 400
  (`script profiles only`). Consumers reading `top` must tolerate the
  missing rows; launch callers must drop `envFile`/`image` for those
  profiles.
- **A host or preset name starting or ending with ZWJ/ZWNJ is refused.**
  Before: `host: "\u200dbox.example"` was accepted and shown as
  `box.example` while sortie received the joined string, and a preset
  named `"\u200dabc"` coexisted invisibly with `"abc"`. After:
  `launchArgv` refuses such a host (400) and `validName` refuses such a
  preset (the preset is dropped on load). Interior ZWJ/ZWNJ stay allowed.
- **A stale process kill is refused instead of signalling a recycled
  pid.** Before: `POST /api/sessions/:id/kill` took only `pid` and sent
  SIGTERM to whatever owned that pid when the kill ran. After: the
  telemetry `top` rows carry `started` (the process's `/proc` starttime,
  ticks since boot) and the page sends it with the kill; a `started` that
  is not a non-negative safe integer is a 400, and a starttime that no
  longer matches the pid is refused remotely instead of signalling the
  new process that inherited the pid. Omitting `started` keeps the
  pid-only kill, so existing API callers keep working — but such a kill
  no longer has the recycled-pid guard. Telemetry consumers must
  tolerate the new `top[].started` field.
- **Check and update are blocked on a stopped machine.** Before: the
  buttons were hidden for non-running machines, but a machine that stopped
  after selection kept a clickable action until the next poll. After:
  `act()` refuses `check`/`update` with the state named, like every other
  ssh-backed kind. (Page-only; no API change.)

### Added

- Refusals outside `/api` now log. Before: a bad-Host or bad-Origin refusal on
  `/login` and a bad-Host refusal on `/metrics` answered 421/403 with no log
  line, and a `GET /login?t=` query-token probe was refused silently, so a
  guessing burst against those paths left no trace (only `/api` denials and
  `POST /login` refusals logged). After: each logs `request denied`/`login
  refused` with `rid`, `route` and `reason` (`bad host`, `bad origin`,
  `query token`); the presented token value is never logged. `/api` denial
  lines now carry `route` too, and a missing-font error carries the request id.

- Misspelled configuration names now stop startup in every spelling, and a
  profiles dir naming an existing file stops startup too. Before: a padded
  ` SORTIE_MANAGER_PORT=9999` was silently ignored (server ran on 7777),
  terminal children inherited case-variant `SORTIE_MANAGER_*`/`xdg_config_home`
  names, and `SORTIE_MANAGER_PROFILES_DIR` naming a regular file passed
  startup then failed every profile save downstream. After: one folded-key
  check rejects padded, case-variant and Turkish-İ spellings naming the
  variable, `sessionEnv` strips by the same fold, and an existing
  non-directory profiles path aborts startup naming the variable.
- Login throttling: after 10 refused sign-ins in 60 seconds, even a correct
  token is refused (401, indistinguishable from a wrong token) until the
  window slides past; a successful sign-in clears the window. A guessing
  burst no longer gets an unbounded number of attempts.
- `sortie_manager_streams_live` no longer undercounts after a spawn
  failure: a failed spawn is counted in the total without ending a live
  gauge it never claimed.
- Login attempts are counted (`sortie_manager_logins_total{outcome}`) and
  every refusal is also a `login_refused` page failure: a guessing burst
  shows as refusals climbing while successes stay flat. A successful login
  logs `login accepted` at info, and each `login refused` warn now names
  the reason (`throttled`, `malformed body`, `bad token`) alongside the req id.
- Stream and profile-skip logs carry the request id where one is bound
  (WS terminals/desktop/telemetry, collector callbacks), telemetry ends name
  their kind/outcome like the other streams, a cached `ls` failure re-logs
  under each asking request's id (`cached: true`), and every skipped
  custom-profile reason (not a regular file, oversize, no shebang) logs at warn.

### Changed
- Static-analysis strictness is now pinned against silent loosening, and the
  one loose equality in page code is strict. Before: `tsconfig.json` already
  enabled the full strict set plus `useDefineForClassFields` candidates, but
  `tests/release.test.ts` pinned only nine of those flags, so dropping
  `noUnusedLocals`, `noImplicitReturns`-adjacent guards, `verbatimModuleSyntax`
  or any other enabled flag passed the gate unnoticed; `web/app.ts` folded
  search fields with `f == null`. After: `useDefineForClassFields` is enabled
  (the tree passes it), the release test pins every strictness flag the tree
  passes (including `allowUnreachableCode: false` / `allowUnusedLabels:
  false` and `skipLibCheck` staying on for the lib.dom/@webgpu/types GPU
  conflict) and still excludes `noPropertyAccessFromIndexSignature`, which
  the tree does not pass (254 errors), and the fold uses strict null checks.
  No runtime behaviour changes.
- The head preloads the first fleet poll (`/api/sessions`) beside meta, so the fleet list starts downloading with the HTML instead of waiting for the entry chunk to parse; and telemetry samples arriving while the tab is hidden no longer rebuild the detail DOM per sample, their redraw deferred to the return. No payload, timing or visible value changes.
- Sortie JSON responses are credential-redacted before they reach the browser (doctor reports, launch-copy results, and every `fromSortie` success: sessions list/status, pull, rm, prune), and document/login responses carry `object-src 'none'` plus a `Permissions-Policy` denying camera/microphone/geolocation/payment/usb/serial/bluetooth (the login page's relaxed CSP gains `connect-src 'self'`). Before: a credential sortie printed in a failed-check message or launch result was served verbatim, and the headers left plugin embedding and powerful features to browser defaults. After: every string in those payloads passes the same `redactDeep`/`redact` walk as probe/journal/scrape lines, and the headers name the denial explicitly. Consumers must tolerate `[redacted]` in place of a credential-shaped value in doctor/launch/session payloads.

- Gauntlet `byAgent` maps now serialize in agent-name order on the wire
  (`parseJournal` and the fleet `aggregate` in `src/gauntlet.ts`), not journal
  encounter order. Concurrent reviews end in varying order, so the same run
  replayed with a different completion order previously produced different
  `GET /api/gauntlet` bytes; the browser display already sorted by name/tokens
  and is unchanged. No values change.
- Asset responses no longer re-hash and re-copy the body on every request: the
  SHA-256 ETag is memoised per bytes object (one hash per distinct asset, not
  per serve) and the body is handed to `Response` directly instead of through a
  second `Buffer.from` copy. A warm request for the largest chunk drops from
  ~1.6 ms to ~0.1 ms of serve-path CPU. ETags, encodings and 304 behaviour are
  unchanged (equal bytes in a different buffer still produce the same tag).
- The `sortie ssh` probe queue dequeues in O(1) (head index) instead of an
  `Array.shift()` memmove per probe completion: under a wedged fleet with a
  full 512-waiter queue, every completion previously copied the whole queue.
- Unhandled-escape and agent-list lines are now replay-stable: the global
  capture stamps `logUnhandled` lines with the injected clock (`cfg.now`,
  installed after `loadConfig` in `main`) instead of the real wall clock, and
  the fleet agent ranking breaks token ties by name while the run card lists
  agents by name, so neither ordering nor the escape timestamp depends on
  JSON key arrival order or real time. A fixed-clock replay reads identically
  twice.
- Removed dead or single-use wrappers with no observable change: the
  test-only `attentionLines` alias of the toast lines, the unused title
  parameter threaded into terminal setup, and the one-element
  width/opacity loop around the potato scope stroke (now set directly).
- Topology and scope draws do less repeat work for the same picture: a topology
  draw groups the fleet and computes its layout once and hands both to the
  renderer (the layout carries its groups home) instead of grouping and laying
  out again inside each renderer, and the GPU scene clear walks its children
  backward instead of copying them first. Drawn output is unchanged; the cuts
  are pinned bit-exact in `tests/hotpath-exact.test.ts`.
- Clean-clone contributor gates now name the missing step: `make check`,
  `typecheck` and `validate` refuse a tree with no `node_modules` (naming
  `make install`) instead of dying `tsc: command not found`, and
  `make verify`/`validate` default `VNU_JAR` to `.scratch/vnu.jar` (the
  `make fetch-vnu` destination) instead of requiring a manual export.
  `bun run validate` defaults `VNU_JAR` the same way (see below) and still
  exits 2 naming it when the jar file is missing.
- The topology hover tip is hidden by `display:none` (`.topo-tip[hidden]`)
  alone instead of a redundant `aria-hidden`: VNU warns on the combination
  with `hidden`, so `make validate` now passes with zero warnings.
- The CSP `connect-src` is re-scoped to the port actually bound when the
  configured port is ephemeral (0): a page served from an ephemeral bind
  can open its WebSockets instead of being refused by a policy naming
  port 0.
- Credential redaction widened: spaced separators (`TOKEN = x`,
  `x-api-key : x`), colon-less header values and quoted JSON keys
  (`"password":"x"`) are redacted instead of leaking the value after the
  separator. Displayed remote/log text that previously showed such a
  value now shows `[redacted]` in its place.
- A duplicate session cookie no longer blocks sign-in: when another
  loopback app plants a same-name cookie, the last value wins (the login
  cookie is the later writer), instead of the first match failing auth
  forever.
- A failed release frees its idempotency key: a failed `POST
  .../release` under an `Idempotency-Key` no longer replays that failure
  for the rest of the window — the next submit re-runs `sortie rm`. A
  successful release stays replayable.
- Percent readings saturate instead of overflowing, and non-decimal
  telemetry counters are treated as missing (`null`/`n/a`) instead of
  being parsed loosely. Missing telemetry is still never coerced to zero.
- Malformed telemetry and fleet counters clamp or read as missing instead
  of fabricating values: a negative CPU field makes that CPU read missing
  (no fabricated 100%), a malformed `ctxt` makes `ctxtPerS` missing, a
  counter that overflows on sum or scaling (CPU field totals, network
  error sums, disk sectors converted to bytes) reads as missing instead
  of being stored as `Infinity`, an over-range meminfo/TCP count reads as
  missing instead of a fabricated zero, and a malformed per-core CPU line
  holds its core's slot so later cores keep their own index, a
  negative/fractional pid row is dropped from `top`, fleet totals floor
  and clamp counts at zero, and a torn network line (cut before field 11)
  is missing instead of a fabricated `tx=0` rate. A mid-line `@@end` in
  remote content is data, not framing. Missing telemetry is still
  `null`/`n/a`, never zero.
- Remote probe scripts are POSIX `sh` only (no `pipefail`, `head` pipe,
  `ps -C`, or GNU `df -T`): they now run on dash/BusyBox/BSD watched
  hosts. A failed or oversized Prometheus scrape is rejected whole by
  `curl --max-filesize` instead of truncated into a partial page, and the
  gauntlet process list and `df` fallback work where procps/GNU df are
  absent. Page behavior on Linux hosts is unchanged.
- Unhashed asset URLs (`/xterm.css`, fonts, `/novnc/`) now revalidate on
  every use (`max-age=0` + `must-revalidate`, ETag 304 when unchanged)
  instead of a year-long `max-age`: changed bytes after an upgrade are
  never served stale. Hashed chunks stay immutable.
- The merged `/metrics` page renders canonically (families and samples
  sorted): the same sample set renders byte-identically regardless of
  scrape/`ls` order. Prometheus queries are unaffected.
- `bun run validate` defaults `VNU_JAR` to `.scratch/vnu.jar` (the
  `make fetch-vnu` destination) like `make validate`, instead of exiting
  2 unset on a clean clone. With `VNU_JAR` set or the jar present it is
  unchanged; a missing jar or java still exits 2 naming the path/tool.
  It now also re-verifies the jar sha256 via `make check-vnu` like
  `make validate`, instead of trusting any present file.
- Build entry points share one timestamp base and one pinned runtime:
  the Makefile `SOURCE_DATE_EPOCH` default is now `0` like the
  `package.json` scripts (was the HEAD commit time, so `make` and
  `bun run` stamped different epochs on the same tree), `tsc` runs via
  pinned `bun` instead of its undeclared Node shebang, `buildPage`
  pins `sourcemap: "none"`, and CI runs `make install`/`make check`/
  `make validate` instead of `bun` directly so prerequisite gates
  (`check-bun`/`check-deps`/`check-vnu`) cannot be skipped by drift.

### Fixed

- **Error paths that swallowed or misnamed failures:** the browser `api()` timeout now covers the response-body read, not only headers, so a body stalled mid-transfer fails as a network error instead of hanging the poll; the bare login page bounds its sign-in post (15 s), names a network failure as unreachable (not an expired link), and refuses to sign in when the token cannot be cleared from the address bar; a throwing desktop socket send logs and tears the stream down through the stall path instead of resolving as delivered; a launch `dir`/`profileFile`/`envFile` that cannot be stat-ed for permission reasons is refused as "cannot be checked" with the cause instead of "does not exist"; request-body UTF-8/JSON refusals carry the underlying parse cause; a scalar terminal frame logs like the non-JSON arm instead of dropping silently.

### Security fixes

- Release process now has a written checklist (`CONTRIBUTING.md` "Releasing"):
  bump `package.json` (single source) with the `[Unreleased]` → version-heading
  move and the `SECURITY.md`/`docs/THREAT_MODEL.md` prose copies in one commit,
  verify, then tag `vX.Y.Z` (never move a published tag; the parked
  `[Unreleased]` breaks ship only under the next bump, not `v0.4.0` on this
  tree). Docs-only; no behavior change.
- Desktop delivery is backpressured and a stalled reader is torn down after
  30 s instead of holding a streaming slot for the socket's life, a stats
  subscriber whose send fails is dropped and closed instead of pinning its
  collector, and a metrics sample whose `exported_*` rename collides with a
  label the page already carries is dropped instead of voiding the fleet
  page. Page behavior is otherwise unchanged.
- Login throttling and port-scoped CSP above; spaced-credential redaction
  above; deny-by-default on unmatched routes and the bound-port-only CSP
  `connect-src` above.
- Installs no longer trust Bun's built-in lifecycle-script allowlist
  (`trustedDependencies: []` in `package.json`, recorded in `bun.lock`), the
  registry is pinned in-tree (`bunfig.toml`), and `bun run check` now runs
  `bun audit`. No dependency versions changed.
- CI shellcheck is one sha256-pinned 0.10.0 tarball on both legs instead of
  the noble apt pin (`0.10.0-2`, gone once its pocket rotates) on Linux and
  a floating Homebrew install on macOS, so both legs lint the same version
  and neither can break with no commit here.
- Identical unkeyed `POST /api/launch` calls in flight now coalesce to one
  run instead of provisioning a second fleet (double submit, two tabs); a
  later identical call after it settles is a deliberate new launch. Keyed
  launches are unchanged.
- Disabled controls and stale fields now say why: bulk and machine actions
  name the ticked/running precondition in their title, the attach hint is
  described to assistive tech only while shown, empty fleet/dashboard
  states explain themselves, and selection honors `prefers-reduced-motion`
  (instant, not smooth, scroll).
- `AGENTS.md` gate text now names `bun audit` in `bun run check`, the
  `CHANGELOG.md`/`docs/provenance.md` same-commit rules, the POSIX-`sh`
  remote-script constraint, and the vendored web assets; redacted
  remote/log text is marked display-only (never parse it back).

## [0.4.0] - 2026-12-11

### Changed

- Dependency hygiene: `@types/three` 0.187.0 stays a dev dependency
  (three 0.187.0 ships no types of its own, so `tsc` needs them; its
  runtime transitives -- rapier3d-compat, tween.js, fflate,
  meshoptimizer, webxr types -- are never loaded by page code), and
  `@fontsource/b612` / `@fontsource/b612-mono` stay production
  dependencies (the page is built at request time by the running server,
  so a production-only install must still resolve them; the server strips
  the inlined fonts and serves the checked-in `web/fonts/*.woff2` copies,
  byte-identical by test). CI now verifies the sha256 of the downloaded
  `vnu.jar` before running it (vnu publishes only a floating `latest`
  release). No page behavior changes. The meta hint is now
  `<link rel="preload" as="fetch">` (was `rel="prefetch"`, which the Nu
  checker rejects for `as="fetch"` -- the preload is the valid form and
  fetches identically) and the redundant `aria-hidden` on the hidden
  topology tip is gone, so `make verify` passes against the pinned jar.

### Breaking changes

- **Unknown `SORTIE_MANAGER_*` variables now stop startup instead of being
  ignored.** Before: a misspelled or retired key (for example
  `SORTIE_MANAGER_PROT=9999` or a stale `SORTIE_MANAGER_SESSION_TOKEN`) was
  silently ignored and the server ran on defaults. After: startup aborts
  naming the variable and listing the known keys. Remove or rename every
  `SORTIE_MANAGER_*` variable that is not `SORTIE_MANAGER_PORT`,
  `SORTIE_MANAGER_SORTIE`, `SORTIE_MANAGER_INTERVAL`, or
  `SORTIE_MANAGER_PROFILES_DIR`; an empty value still counts as unset.
  `XDG_CONFIG_HOME` (and `HOME`, when it falls back to `$HOME/.config`) is
  now validated only when `SORTIE_MANAGER_PROFILES_DIR` is unset, so an
  explicit absolute profiles dir is no longer blocked by a relative
  `XDG_CONFIG_HOME` or `HOME`.
- **SSH probe series on `/metrics` now carry a `kind` label.** Before:
  `sortie_manager_ssh_probes_total`,
  `sortie_manager_ssh_probe_duration_seconds` and the in-flight gauge were
  keyed only by outcome. After: they also carry `kind`
  (`journal`, `scrape`, `probe`, `components`, `kill`, anything else folds
  to `other`), so a journal storm reads apart from a scrape storm.
  Prometheus queries and alerts that match the old series without the
  `kind` label must add it (or aggregate with `sum by` over `kind`)
  or they stop matching. The unlabelled in-flight total still exists.
- **Terminal component updates refuse an unknown `mode`.** Before: any
  `mode` other than `check` (including a misspelling) silently ran an
  update. After: `/ws/term?kind=components` accepts only `check` and
  `update`; anything else is refused instead of updating the machine.
- **Invalid timing samples are refused instead of logged.** Before: an
  inverted `POST /api/perf` sample (backwards `ttfb`/`load` timings) was
  accepted and logged, and a non-finite or negative duration landed in
  the fastest histogram bucket as 0. After: inverted samples are a 400,
  and invalid durations record no histogram sample (the request counter
  still counts). Consumers averaging perf samples or reading histogram
  `_count` must expect those samples to be missing, not zero.
- **`/metrics` without the session cookie no longer serves fleet data.**
  Before: a cookie-free scrape returned every running gauntlet's merged page
  (machine/repo labels, token counts) and fanned out over `sortie ssh`.
  After: cookie-free `GET /metrics` returns only this process's own
  `sortie_manager_http_*` / `sortie_manager_ssh_*` series. The fleet page
  requires the `sortie_manager` session cookie (Host check still applies on
  both). Migration: point a local Prometheus at the unauthenticated endpoint
  for self-series only, or scrape the fleet page with the cookie attached;
  there is no compatibility window because the old behaviour disclosed
  fleet data to every local process.
- **Terminal children no longer inherit `SORTIE_MANAGER_*` or
  `XDG_CONFIG_HOME`.** Before: spawned shells carried the manager's
  environment. After: every `SORTIE_MANAGER_*` variable (and
  `XDG_CONFIG_HOME`, which only relocates the profiles dir) is stripped from
  terminal children, so no fleet-wide credential is readable from a remote
  workload's environment. Scripts that relied on inheriting these variables
  must set them explicitly inside the terminal.
- **The page assets and `/` now require the session cookie, and responses
  carry hardening headers.** Before: `GET /` and its chunks could be fetched
  without the cookie and carried no CSP. After: `/`, chunks, fonts, and
  `/novnc/` require the cookie (401 without), and document/API responses
  carry `Content-Security-Policy`, `X-Content-Type-Options: nosniff`,
  `X-Frame-Options: DENY`, and `Referrer-Policy: no-referrer`. Bookmarked
  asset URLs from a previous start stop working, as they already did for
  `/api/*`.
- **`make install` refuses any Bun other than the pinned 1.4.5.**
  Before: `bun install` accepted whatever Bun was on `PATH`. After: the
  version check in the `Makefile` (from `packageManager` in `package.json`)
  exits 2 unless Bun is exactly 1.4.5; `.tool-versions` and `.bun-version`
  carry the same pin for mise/asdf. Upgrade or pin Bun 1.4.5 to install.
- **`SORTIE_MANAGER_*` values with surrounding whitespace are trimmed, and
  whitespace inside `SORTIE_MANAGER_SORTIE` is rejected.** Before: padded
  values failed integer/absolute-path validation or were used verbatim.
  After: padding is ignored for every key; a sortie name containing
  whitespace now fails startup naming the variable. Invalid values still
  stop startup before anything binds or spawns.
- **`GET /api/doctor` returns a failed-check report instead of an error
  envelope.** Before: a doctor run with failing checks surfaced as an error
  response. After: it returns HTTP 200 with `{ok: false, checks: [...]}` so
  the page can show per-check status. Consumers parsing only the error
  envelope must handle the report shape.
- **View-only desktops are enforced server-side.** Before: `viewOnly=1`
  thumbnails relied on the page client to not send input. After: the server
  drops RFB input messages (keys, pointer, clipboard text) on those
  sockets, so a modified client cannot send input to a preview either.
- **Launch specs are tightened: `providerOpts` needs the provider backend,
  a spec `detach` flag is ignored, and invisible characters are rejected.**
  Before: `providerOpts` was accepted with any backend, `detach: true`
  in the spec emitted `--detach`, and values carrying C1 controls,
  zero-width/bidi characters, a BOM or a lone surrogate passed through
  (spawn rewrote a lone surrogate to U+FFFD). After: `providerOpts`
  without `backend: "provider"` is a 400, `--detach` is inserted by the
  server after the command as before (a spec flag now has no effect), and
  such characters are a 400 naming the field. Field length now counts
  code points, so an astral character counts once (4096 emoji previously
  failed as 8192 units; now accepted).
- **Saved profiles: CRLF/CR line endings are stored as LF, and scripts
  with a lone surrogate or NUL are rejected.** Before: the script was
  stored verbatim, so a CRLF shebang could not exec on the machine.
  After: `PUT /api/profiles/:name` normalizes to LF (the `script` in the
  reply is the normalized text) and rejects lone surrogates/NUL with a
  400; names that are Windows device names (`con`, `aux`, `com1`, …) are
  refused and no longer listed.

### Added

- Fleet actions are now safe to run twice. `POST /api/sessions/:id/release`
  accepts an `Idempotency-Key`: a retry of one logical release replays the
  first result within 10 min instead of re-running `sortie rm`, and a key
  reused with a different payload is 409. Overlapping unkeyed
  release/pull/prune/kill calls for one machine (or one pid) coalesce to a
  single run. The page now holds one key per launch/release submit across
  retries (minting a fresh key per attempt would have made every retry look
  new); a changed payload or a completed submit mints a new key.
- The terminal launch (`/ws/launch`) and component updates are now safe to
  run twice. A launch socket carrying `idem` (the page mints one per submit,
  as it does for copies) is refused with 409 when the same key already
  provisioned a machine, so a double submit or a reconnected socket cannot
  launch a second fleet; sockets without a key run as before. Overlapping
  gauntlet/microagent updates of one machine — HTTP or terminal, bulk or
  single — now run once and share the result instead of racing the same
  binary renames; a later deliberate update runs again.
- Fixed the broken `bun run check` gate: a missing `SESSION_ID` import in
  `src/sortie.ts` and stale `assetResponse` call signatures in the tests.
- Static analysis is now blocking in CI: `.github/workflows/ci.yml` runs
  `bun run check` and `bun run validate` on every push and pull request
  (with shellcheck and vnu.jar installed), `tsc` rejects unreachable code
  and unused labels, and `bun run check` runs `shellcheck` on the shell
  scripts when it is installed.
- Observability: SSH probe series now split by kind (`journal`, `scrape`,
  `probe`, `components`, `kill`) — `sortie_manager_ssh_probes_total`,
  `sortie_manager_ssh_probe_duration_seconds` and the in-flight gauge carry a
  `kind` label (anything else folds to `other`), so a journal storm reads apart
  from a scrape storm. A spawn failure in `sshProbe` now logs like every other
  probe failure. `sortie -o json` failures log one `sortie command failed` line
  (command, kind, exit code, duration, error; `usage` stays silent) and each
  failed launch copy logs `launch copy failed` with its copy index and stderr.
  Telemetry retries carry an incrementing `attempt`. `/api/perf` is its own
  metric route instead of `other`, and `sortie_manager_process_uptime_seconds`
  is always present on `/metrics`.
- Structured JSON log lines on stderr (`request`, `ssh probe failed`,
  `telemetry stream ended`, …) and an `x-request-id` header on every `/api`
  and `/metrics` reply (echoed when the caller sends a bounded valid id,
  else minted); the request's log lines carry the same id.
- This process's own Prometheus series on `/metrics`:
  `sortie_manager_http_*` (route × status class, duration histograms, 5xx
  counter), `sortie_manager_ssh_*` (probe outcomes, duration, in-flight
  and waiting gauges), `sortie_manager_sortie_*` (`sortie -o json` calls
  by command and outcome, with durations; timeouts named),
  `sortie_manager_streams_*` (finished streaming spawns by kind and
  outcome, live spawns against the 256 cap, cap refusals by kind), and
  `sortie_manager_page_failures_total` (page/asset failures by label).
  At most 256 streaming spawns (terminal, desktop, telemetry) may be live
  at once; further spawns are refused instead of queued unbounded.
- `SIGTERM`/`SIGINT` now stop the telemetry collectors and the listener
  (a `shutdown signal` log line) instead of orphaning their process
  groups; a second signal forces exit. The telemetry stall watchdog
  derives from `SORTIE_MANAGER_INTERVAL` (at least 60 s, two intervals
  plus 30 s), so a 60 s interval cannot trip its own watchdog.
- `Idempotency-Key` deduplication for `POST /api/launch`: a retry of one
  logical launch under the same key within 10 minutes replays the first
  result instead of launching again; reusing a key with a different payload
  is rejected. Requests without a valid key run as before.
- Bounded child output and process-group kill on timeout for every spawn
  (`src/spawn.ts`): output collection is capped and a timed-out probe kills
  the whole group instead of leaving a lingering `sortie ssh`.
- `make help`, `make test-one FILE=…`, and `make shellcheck` targets;
  `bun run check` also syntax-checks `scripts/demo-sortie` and
  `tests/fixtures/fake-sortie`, and `bun run validate` exits 2 with a
  message when `VNU_JAR` is unset instead of failing obscurely.
- Flat instrument-panel look (no glow), WCAG 2.2 AA keyboard, naming,
  contrast, and focus fixes; GPU colour/clock/device-loss corrections;
  reproducible page chunk names and precompressed, long-cached assets.

### Changed

- Failed SSH probes are no longer cached for their TTL: `journal`,
  `scrape`, and `lsCached` evict failures immediately, and a missing sortie
  binary makes `GET /api/gauntlet` answer 502 instead of per-machine
  errors. One dead machine no longer poisons a fleet answer.
- Rates and totals guard against non-finite values (missing telemetry stays
  `null` end to end and `n/a` on screen, never coerced to zero).
- Text cuts are grapheme-safe with UTF-8 byte truncation and lone-surrogate
  handling (`src/text.ts`); instants are strict and cache clocks monotonic.

### Security fixes

- Restricted unauthenticated `/metrics` and stripped terminal credentials to prevent token leaks through terminal environments (see Breaking changes).
- Blocked the VNC view-only bypass server-side and added hardening headers.

## [0.3.0] - 2026-12-11

### Added

- Machine desktops over VNC (`/ws/desktop`), a desktop wall of view-only
  previews, and Clone (prefills the launch form from a machine).
- Desktop tab tools include fullscreen, Ctrl+Alt+Del, clipboard send,
  screenshot and Reconnect after stream end.
- Terminal tabs for remote commit diffs (`git show`) and kernel logs (`dmesg --follow`).
- End-process button (SIGTERM) per busiest-process row.
- Fleet activity strip: lamp changes, arrivals, and departures between
  polls, with toasts, opt-in browser notifications, and a failed count in
  the tab title.
- Start-page fleet summary cards (needs attention, by backend/profile/
  repo/gauntlet version, top throughput, longest running); idle-machine
  card; shift-click range ticking.
- Launch presets (whole form, saved in the browser) and multi-machine
  launches: 1–20 copies of one spec through `POST /api/launch`, four at a
  time, each failure named.
- Bulk check/update of gauntlet and microagent on ticked running gauntlet
  machines from the fleet bar.
- Launch via `sortie run` (sortie 0.17+) with fallback to `sortie up`
  (0.15, 0.16), picked from `sortie schema`.
- Telemetry: disk busy %, packet errors/drops, TCP retransmits, OOM kills;
  threshold toasts (disk ≥90%, memory pressure ≥10%, new OOM kill).
- UI rebuilt for large fleets (200 machines): one-line rows, grouping,
  sorting, dot-grid topology, per-panel scrolling.
- `Makefile` with `install`, `run`, `check`, `test`, `typecheck`,
  `validate`, `demo` targets.
- The `simple-icons` package is no longer a dependency: the 14 distro
  marks the page uses are copied into `web/distro.ts` (Simple Icons is
  CC0-1.0; see `NOTICE`). No page change.

> The 0.2.0 and 0.3.0 sections below were written after those tags were
> cut (neither release shipped a changelog); they summarize the tagged
> trees and are not contemporaneous release notes.

## [0.2.0] - 2026-12-11

### Added

- Initial release of the fleet cockpit: fleet list, topology diagram,
  live `/proc` telemetry, terminals, launch form, gauntlet totals,
  profile panels (gauntlet, k0s, nomad, bench, geekbench, blender, custom
  scripts), component updates, preflight (`sortie doctor`), and prune.
  This release shipped without `CHANGELOG.md`. The 0.4.0 changelog added this section retrospectively.
- Fleet Prometheus page at `/metrics` merging every running gauntlet's
  loopback metrics, labelled `machine` and `repo`, with live tok/s from
  gauntlet's output-token counter falling back to the 10-minute journal
  rate.
- Full (three.js WebGPU/WebGL2) and potato (Canvas 2D) graphics, with
  potato as the fallback when both GPU APIs fail.
- Dependencies pinned to exact versions and Bun pinned via
  `packageManager`.
