# Changelog

All notable consumer-visible changes to sortie-manager are recorded here,
grouped by impact. The format follows [Keep a Changelog](https://keepachangelog.com/).
Version numbers follow semantic versioning with pre-1.0 semantics: minor
releases may contain breaking changes, which are marked **Breaking** below.

## [Unreleased]

Nothing yet. Add entries here in the same change that ships them; move the
section under a new version heading at release time, and bump `package.json`
in the same commit so the manifest, the tag, and this file cannot drift.
`package.json` `version` is the single source: `SECURITY.md` and
`docs/THREAT_MODEL.md` name it in prose and must be updated in that same
release commit (a test fails when they drift).

## [0.4.0] - 2026-12-11

### Changed

- Dependency hygiene: `@types/three` removed (three 0.187.0 ships its own
  types; the `@types/three` metadata dragged in unused runtime packages --
  rapier3d-compat, tween.js, fflate, meshoptimizer, webxr types -- that no
  runtime code loaded), `@fontsource/b612` and `@fontsource/b612-mono`
  moved from production to dev dependencies (only their build-time CSS
  inlining is used; the server strips it and serves the checked-in
  `web/fonts/*.woff2` copies, which stay byte-identical by test), and CI
  now verifies the sha256 of the downloaded `vnu.jar` before running it
  (vnu publishes only a floating `latest` release). No page behavior
  changes; `bun install --frozen-lockfile` installs 33 packages instead
  of 40 and `bun audit` is clean. The meta hint is now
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
  `XDG_CONFIG_HOME` is now validated only when
  `SORTIE_MANAGER_PROFILES_DIR` is unset, so an explicit absolute profiles
  dir is no longer blocked by a relative `XDG_CONFIG_HOME`.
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
  counter) and `sortie_manager_ssh_*` (probe outcomes, duration, in-flight
  and waiting gauges).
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

- Unauthenticated `/metrics` confinement and terminal-credential stripping
  (see Breaking changes).
- VNC view-only bypass blocked server-side; hardening headers added;
  token leak through terminal environments closed.

## [0.3.0] - 2026-12-11

### Added

- Machine desktops over VNC (`/ws/desktop`), a desktop wall of view-only
  previews, and Clone (prefills the launch form from a machine).
- Desktop tab tools: fullscreen, Ctrl+Alt+Del, clipboard send, screenshot.
  Desktop Reconnect after the stream ends.
- Commit diff (`git show` from the machine) and kernel log (`dmesg
  --follow`) terminal tabs.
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

## [0.2.0] - 2026-12-11

### Added

- Initial releases of the fleet cockpit: fleet list, topology diagram,
  live `/proc` telemetry, terminals, launch form, gauntlet totals,
  profile panels (gauntlet, k0s, nomad, bench, geekbench, blender, custom
  scripts), component updates, preflight (`sortie doctor`), and prune.
- Fleet Prometheus page at `/metrics` merging every running gauntlet's
  loopback metrics, labelled `machine` and `repo`, with live tok/s from
  gauntlet's output-token counter falling back to the 10-minute journal
  rate.
- Full (three.js WebGPU/WebGL2) and potato (Canvas 2D) graphics, with
  potato as the fallback when both GPU APIs fail.
- Dependencies pinned to exact versions and Bun pinned via
  `packageManager`.
