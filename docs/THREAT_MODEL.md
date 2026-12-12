# Threat model: sortie-manager

Last reviewed: 2026-12-12 (HEAD through `5c61e13`). Checked against the code at release 0.10.0 plus the post-0.10.0 commits on HEAD (CI gate hardening, builder-enforced launch invariants, dropped-error surfacing, token/install-path leak fixes completed for `sshProbe`, capability-probed remote tools, hashed font variants, Nomad/artifact/terminal failure-cause logging, substring `x-request-id` credential scrub, bounded `paseo`/`port` metric kinds, uniform one-flag CLI map with the `--backup-history` mode, bun-ecosystem Dependabot with the CI push trigger scoped to `main`/`v*`, `make verify` parity with CI (`check`+`validate`+`sbom`), root `instant.ts` dedup, collector stream-slot claim at spawn, history `quick_check` open/backup verification with partial-snapshot unlink, profile-overwrite preservation-failure logging, Paseo agents-unparseable logging, `collectOutput` settle on `exited` rejection, non-finite metric readings sorted as missing, folded `SORTIE_MANAGER_*` spawn-env strip on every non-terminal spawn (`childEnv`, `src/childenv.ts`), OTLP per-request walk caps, negative `df` sizes and non-finite Nomad indexes read as missing, torn telemetry pid rows dropped, profile-delete refusal on trash-move failure, preset export/import, rejected streaming `exited` settling into logged exit paths, hermetic browser-harness `uv` resolve, per-spawn `childEnv` strip on non-terminal spawns, brotli-preferred and login-page negotiation, bounded profile listing, folded-on-append log search, capped text truncation, CLI/sbom failure lines, `src/clock.ts` leaf; §7). The optional launch budgets in §8 (`SORTIE_MANAGER_MAX_MACHINES`/`SORTIE_MANAGER_MAX_TTL_SECONDS`, `src/config.ts`/`src/launch.ts`/`src/launch-budget.ts`) and the builder invariants in T7/§5 are part of that HEAD check. T9/§4/§5 redaction covers doctor reports, launch-copy results and `fromSortie` successes (`cleanDoctorReport`/`cleanLaunchResult`/`redactDeep`). The staged [Unreleased] changes in `CHANGELOG.md` (including the `/api/meta` `profilesDir` removal below) are covered as they land.

2026-12-11 review history, in order:

- After query-token login was refused, corrected fragment-only login and relaxed page CSP, CI build boundary, loopback `connect-src` restricted to the bound port, error/log/label credential redaction and telemetry/journal counter bounds.
- Rechecked HEAD after T9 redaction widened. Telemetry/journal bounds remain within T3 parser caps. Corrected login throttle, splice inventory and T3 negative counters.
- Updated login throttle and last-match cookie reading (T1, boundary 1), bare credential prefixes (T9), negative/torn telemetry counters and mid-line `@@end` framing (T3), deny-by-default fall-through and keepOnClose orphan reap (§5). Corrected T3 residual, T8 round-number cap and stale `SECURITY_HEADERS`/`LOGIN_HEADERS` names.
- Updated desktop backpressure/stall teardown and dead stats socket closure (T5, §5), metrics rename-collision sample drops (§4, §5), telemetry overflow-to-missing and percent saturation (T3, §5).
- Covered fractional telemetry counts and per-process CPU cap (T3, §5), login/stream and outside-`/api` refusal logging (T1, T11, boundary 1, §5, §6), terminal-send pause (T5, §5), custom-profile skip logging (§5) and pinned no-sourcemap page build (boundary 5, §5).
- 2026-12-12 HEAD pass (post-0.10.0 commits): reconciled the launch budgets (§8, T4, §6, §1 inputs) and the builder-enforced argv invariants (T7, §5) to `src/config.ts`/`src/launch.ts`/`src/copies.ts`/`src/launch-budget.ts`; added the `Cross-Origin-Opener-Policy`/`Permissions-Policy` headers to T12/§5 (already in `SECURITY.md`); corrected the desktop-stall module to `src/desktopws.ts` (§5, `SECURITY.md`); qualified the single-listener claim for the optional managed Nomad server (§8); and recorded the dropped-error surfacing (telemetry-history, provisioning-copy and optional-Nomad reads) in §5/T11. No new threat rows.
- 2026-12-12 post-`fb8f180` HEAD pass: recorded the Nomad/artifact/terminal failure-cause logging and the browser-side visible-failure logging (`9c96b07`, T11/§5 — `nomad request failed` in `src/server.ts`/`src/nomad.ts`, `artifact probe failed`/`artifact response invalid` in `src/artifacts.ts`, live-socket `terminal pipe read failed` in `src/server.ts`, `console.warn` sample/status failures in `web/resources.ts`/`web/profile-views.ts`/`web/paseo.ts`); corrected the HTML-sink wording (fixed-markup `insertAdjacentHTML` panels exist, T3/§4); corrected the OTLP-Host log omission and the malformed-target 421 (boundary 1/T1/T11, §5); named the history SQLite store as an asset and a server-side persistent store (§1/§3); and named the OTLP-token env deletion (`main`, `src/server.ts`). No new threat rows; no app code changed.
- 2026-12-12 HEAD reconciliation (post-`fb8f180`, through `86f0de5`): corrected the OTLP-token scrub locus to every `startServer` (§2); recorded the `x-request-id` credential guard and empty-rid suppression (§5), the `artifacts` probe kind (T11/§5), the launch-budget count-failure cause (§5/T4), the hard fleet cap on journal/scrape caches and readings (T5/§5), profile durability-failure logging and Nomad body-cancel (§5), the reachable `--backup-history` CLI (§1/§8), and the closed error-path pivots (§5). No new threat rows; documentation only.
- 2026-12-12 HEAD reconciliation (through `b641837`): corrected the `x-request-id` guard to substring matching for both credentials — a padded session token (`x<token>`) bypassed the prior exact-match check and was echoed/logged raw (`src/server.ts` fetch handler; §5) — and recorded the `paseo` SSH-probe and `port` sortie-command metric kinds plus first-non-flag launch counting (`src/registry.ts`, `src/sortie.ts` `metricKind`, `src/server.ts`, `src/paseo.ts`; T11/§5). `SECURITY.md` corrected this pass: its opening token claim now names the cookie-free `POST /api/otlp/v1/traces` ingest exception (dedicated bearer, `src/server.ts`), which the blanket `/api/*` wording contradicted. No new threat rows.
- 2026-12-12 HEAD reconciliation (through `42ddd4b`): recorded the uniform one-flag CLI map (exactly-one `-h`/`--help`/`-V`/`--version` to stdout exit 0, trailing garbage usage exit 2 on stderr — server `parseCliArgs` in `src/server.ts`, `scripts/sbom.ts` `SBOM_HELP`/`sbomArgs`, browser harness and stand-ins; §1 CLI, boundary 5), the bun-ecosystem Dependabot with the CI `push` trigger scoped to `main` plus `v*` tags and `make verify` now running `check`+`validate`+`sbom` to mirror CI (boundary 5, §5/§7), the remote-derived RFB `port` numeric-tested in-script as a spliced value beyond fixed strings (`src/desktop.ts` `DESKTOP_SCRIPT`; T7), and the root `instant.ts` dedup behind the `src/time.ts`/`web/time.ts` re-exports (T3). `SECURITY.md` verified against the code and left unchanged. No new threat rows; documentation only.
- 2026-12-12 HEAD reconciliation (through `445f7b2`): corrected `SECURITY.md`'s logging claim — OTLP bad-Host/bad-bearer refusals do log `request denied` beside the tracked access line (`src/server.ts`, `tests/agent-telemetry.test.ts`), and `/healthz` joins `/api/*`+`/metrics` in the tracked set (§5, T11); recorded the collector slot claim at first spawn with revive re-claim (`streamRoom`/`streamClaim`, `Collector.takeSlot`/`onClaim`, `src/server.ts`/`src/collector.ts`; T5/§5), history open/backup `quick_check` verification with partial-snapshot unlink and parent-dir fsync (`src/history.ts`; §8), profile-overwrite preservation-failure and trash-prune logging plus byte-compare prior check (`src/profiles.ts`; §5/T10), Paseo agents-unparseable logging (`src/server.ts`; §5/T11), `collectOutput` settling on `exited` rejection so the never-throw contract holds (`src/spawn.ts`; §5), non-finite readings sorted as missing (`compareReading`/`sortResources`, `web/profile-views.ts`/`web/resources.ts`; T3), and OTLP-spans-dropped warning with cumulative counts (`src/server.ts`; §5/T11). No new threat rows; documentation only.
- 2026-12-12 HEAD reconciliation (through `8b914bd`): corrected the OTLP-bearer env claim — the mechanism is now per-spawn `childEnv` in `src/childenv.ts` (applied in `src/sortie.ts`/`src/server.ts`/`src/collector.ts`/`src/paseo.ts`) stripping every folded `SORTIE_MANAGER_*` spelling and `XDG_CONFIG_HOME` from every non-terminal child, with the exact-spelling `delete` in `startServer` retained defence-in-depth only (§2 secrets flow/§5); `SECURITY.md` gains the matching claim (it was silent, so no narrower false claim stood). Recorded the OTLP per-request walk caps (64 resource / 64 scope / 1,024 spans, over-cap counted dropped, §8 — already in §8 text since `1131db6`, now also T5/§5), brotli-preferred wire negotiation including the login page (§1), `PID_MAX` single source in `src/session.ts` shared by the kill endpoint and the telemetry `top` walk (kill row in §1, §5), and the torn `top` row drop narrow (a line cut mid-fields is dropped; a cut exactly at rss keeps an empty `comm`) in T3. Recorded three DoS bounds that shipped without a model row (`9658076`): capped text walks in `src/text.ts` (stop at the byte cap instead of encoding the whole string once per log field), log-search folds at append instead of per query (`src/log-search.ts`), and `listProfiles` on the 16-wide `bounded()` pool (`src/profiles.ts`; T5/§5). Named the hermetic browser-harness resolve (`uv run --no-project --no-sources --no-config --default-index=https://pypi.org/simple`, Makefile `test-browser`, `tests/browser/run.py`; boundary 5 — the pin stays version-only, no committed hash). `SECURITY.md` telemetry bullet now names torn pid rows dropped and the `PID_MAX` range. No new threat rows; documentation only. Clock-leaf ownership (`src/clock.ts` `wallClock`/`monoClock`) is named in §5 so the locus matches server imports.

- 2026-12-12 HEAD reconciliation (through `5c61e13`): corrected the OTLP scrub locus — the exact-spelling env delete is now defence-in-depth only; the mechanism is `childEnv` (folded `SORTIE_MANAGER_*` strip) on every non-terminal spawn and `sessionEnv` (same strip plus `TERM`) on terminals (`src/childenv.ts`, `src/server.ts`, `src/sortie.ts`, `src/collector.ts`, `src/paseo.ts`; boundary 2, secrets flow, §5); recorded the OTLP per-request walk caps (64 resources / 64 scope-spans / 1,024 spans, excess counted dropped, `src/agent-telemetry.ts`; T5/§8), negative `df` sizes and non-finite Nomad indexes reading as missing (`src/stats.ts`, `src/nomad.ts`; T3), torn pid rows dropped from `top` (`src/stats.ts`; T3), profile-delete refusal on trash-move failure with no hard-unlink fallback (`src/profiles.ts`; T10/§5), preset export/import merging by name through the same `parsePresets` gate with corrupt backups refused (`web/presets.ts`; §1), rejected streaming `exited` promises settling into logged exit paths in collector/desktop/terminal/Paseo plus named launch-budget/provisioning failures (`src/collector.ts`, `src/server.ts`, `src/paseo.ts`, `src/launch-budget.ts`, `src/provisioning.ts`; T5/§5/T11), named CLI usage lines and clean sbom exit 1 (`src/server.ts`, `scripts/sbom.ts`; §1 CLI), and the hermetic `uv` browser-harness resolve (boundary 5). `SECURITY.md` corrected this pass: its spawn-env and telemetry claims now name `childEnv`/`sessionEnv` and the negative-`df` guard. No new threat rows; documentation only.

No new threat rows from the HEAD recheck or subsequent passes. `package.json` version 0.10.0 is tagged `v0.10.0`. Version 0.4.0 was never tagged. Its changelog heading reflects the then-current manifest. Assign an owner and review cadence before relying on this document. The repository names neither. `SECURITY.md` makes no broader claim.

This is a living, risk-ranked map, not a vulnerability list. Point fixes belong
to sec-review; this document records where they belong. Every entry point,
boundary, and mitigation below names the file that implements it, so the next
pass can re-verify each line against the code.

## Summary, risk-ranked

sortie-manager is a single-operator, loopback-only web app whose every route
can open a shell on every remote machine in the fleet (`src/config.ts`,
`src/server.ts`). Possession of the one session token is therefore equivalent
to shell access on all machines, a launch budget on the operator's cloud
backends, and write access to profile scripts. The design defends that token
well against browsers (Host, Origin, `SameSite=Strict`) and defends remote
shell commands well against injection (server-built argv, validated IDs;
the builders themselves enforce the session-id, copy-count and
non-empty-command rules, `src/launch.ts` `termArgv`, `src/copies.ts`
`detachedArgv`/`launchCopies`). Optional operator-set launch budgets
cap saved-session count and workload TTL when configured (§8). It
does not distinguish local processes from the operator, and it trusts remote
machine output more than a compromised workload can be trusted not to abuse.

| # | Threat | Boundary | Risk | Status |
|---|--------|----------|------|--------|
| T1 | Session token theft or local-process impersonation gives shell on the whole fleet | browser ↔ server | High | Token is 256-bit (32 random bytes, `TOKEN_BYTES`), per-start, timing-safe compared, `HttpOnly` (`src/server.ts`); refused logins are throttled (10 per 60 s sliding window, claimed before the body is read so a concurrent burst cannot slip past, success clears it; past the cap even the right token gets the same 401 and the refusal logs `login refused` with rid and reason only, never the presented value; bad-Host/Origin refusals on `/login` and bad-Host on `/metrics` log `request denied` with rid+route+reason, a `GET /login?t=` probe logs `login refused` reason `query token` likewise without the value, and a malformed request target that `new URL` rejects answers the bare 421 with no denial line at all (`src/server.ts` fetch handler); attempts are counted in `sortie_manager_logins_total{outcome}` and refusals as `login_refused` page failures), and the cookie reader takes the last same-name cookie so a cookie planted by another loopback app cannot shadow the login cookie (`src/server.ts` `cookieOf`); but the token never expires within a run, and any local process can spend the throttle budget to lock the operator's own login out for the window (see §6). The printed link carries it in the URL fragment (`/login#<token>`), which browsers never send to the server, and `GET /login?t=` is refused (401) (`src/server.ts`); it is still printed to stdout. Host checks stop browsers, not local processes that can set headers freely. Fix → sec-review |
| T2 | One shared principal: any token holder can launch, kill, release, prune, update components fleet-wide, and write profile scripts | browser ↔ server | High | By design (single operator). No per-action authorization exists to restrict. Recorded, not a defect to "fix" without a multi-user design |
| T3 | Remote machine output (telemetry, journal, `run.log`, `ps` args, metrics page) is parsed by the server and rendered in the browser | remote machine → server → browser | High | Browser renders sampled text via `textContent`. Lazy panels insert only fixed, bundled markup strings via `insertAdjacentHTML` (artifacts/resources/provisioning/Nomad/Paseo/operations and the presets TTL field, `web/artifacts.ts`, `web/resources.ts`, `web/provisioning.ts`, `web/nomad.ts`, `web/paseo.ts`, `web/operations.ts`, `web/presets.ts`); no remote or caller string flows into those markup constants. Server parsers coerce numbers and cap sizes (`src/stats.ts`, `src/gauntlet.ts`, `src/metrics.ts`, `src/probes.ts`): negative uptime/load/OOM reads and psi `avg10` over 100 read as missing (`null`), never as quiet-machine values (`src/stats.ts`), and a journal `run_start` stamp is stored trimmed, as `parseInstantMs` accepted it (`src/gauntlet.ts`, via the root `instant.ts` re-exported by `src/time.ts`). Since the last pass the parsers reject negative readings per field: CPU times, `ctxt`, OOM kills, uptime/load, running/total counts, net/disk/filesystem counters and TCP retransmits read as missing (`null` or a skipped row) on a negative field (`src/stats.ts` `parseSample`/`cpuTimes`), `mem`/`tcpInUse`/`pageKiB` match digit runs only (meminfo/sockstat readings likewise, so a negative spelling never matches and reads as missing there too), a torn netdev line cut before field 12 is skipped rather than read as zero, and a process row whose pid is not a safe integer in 2..4194304 (`PID_MAX` in `src/session.ts`, shared with the kill endpoint) is dropped so it never shows as a killable pid — likewise a `pids`-walk line cut mid-fields (before the `comm` slot exists) is dropped rather than read with its whole-line text as a fabricated `comm`, while a line ending exactly at rss keeps its row with an empty `comm`; `rate()` returns `null` when the counter falls. Remaining residual (narrowed): negative ticks/RSS inside a valid-pid row still parse via `numField` in the `pids` walk and stay in the sample, clamped or skipped only at display (`src/stats.ts` `busiest` skips ticks below base and clamps the RSS share, so no negative rate reaches the wire from it; a non-finite reading sorts as missing in the browser comparators `compareReading`/`sortResources`, `web/profile-views.ts`/`web/resources.ts`); a `df` row with a negative size or used past its size is skipped whole (`sizeKiB < 0 || usedKiB < 0 || usedKiB > sizeKiB`, `src/stats.ts`), and a torn `top` row cut before field 20 (no `comm`/`started` tail) is dropped whole rather than shown partial (`src/stats.ts`); display integrity only (no shell, no allocation sized by the value); rejecting negatives in the `pids` fields at parse is a sec-review fix candidate. A row whose `started` is not a non-negative safe integer is dropped at parse, so no `top` row can carry a start the kill endpoint would refuse (`src/stats.ts` `parseSample`); fractional or negative running/total counts, OOM kills and filesystem sizes, and a filesystem used larger than its size, likewise read as missing or are skipped, and per-process CPU is capped at 100% per reported core (`src/stats.ts` `parseSample`/`busiest`). Counters that overflow on sum or scaling (CPU field totals, network error sums, disk sectors converted to bytes, over-range meminfo/TCP counts) read as missing in the same pass, and percentages saturate rather than overflowing to infinity (`src/stats.ts` `cpuTimes`/`parseSample`/`round1`/`busiest`). Framing hardened the same way: a mid-line `@@end` in remote content is data, not a frame terminator (`src/frames.ts` `splitFrames` requires a line-start terminator). A hostile workload still controls every string and can flood the telemetry stream; see T5. Terminal output is the exception: remote bytes go to xterm (`web/term.ts`), so terminal escape sequences from a hostile workload run in the page's terminal renderer, not as HTML |
| T4b | Launch/release retry duplicates billed machines or re-runs `rm` | browser ↔ server | Medium | Mitigated for `POST /api/launch` and, when it carries `idem`, `/ws/launch`: keyed requests compare validated payload hashes and return 409 on mismatch. Queued REST launches replay while the job is retained (§8). WebSocket launch claims use the 10-minute, 512-entry ledger (`src/idempotency.ts`, `src/server.ts`). `POST /api/sessions/:id/release` with a key replays likewise; with one, `pull`/`prune`/`kill` replay the settled outcome likewise (payload-hashed per machine and, for kill, pid — a failed outcome frees the key); without one, overlapping releases/pulls/prunes/kills coalesce to one run. An unkeyed `POST /api/launch` has no cross-retry replay (no token to join), but an identical launch still in flight coalesces to that one run — keyed and unkeyed launches of one spec join one in-flight job in either arrival order (an unkeyed job adopts a joining caller key), so a retry that lost the key cannot provision a second fleet while the first runs; a later identical call after it settles is a deliberate new launch. A `/ws/launch` socket without `idem` is a new launch on reconnect. The page holds one key per submit across retries (`web/app.ts` `submitKey`), so a lost-response retry replays instead of re-minting; the Prune button disables itself for its submit |
| T4 | No rate limiting or quota on token-authenticated actions | browser ↔ server | High | Provisioning queues and live tools have concurrency limits, and request caps include 20 launch copies, 512 Gauntlet IDs and 512 KiB per request body. Repeated authenticated requests can still provision indefinitely when the optional budgets are unset, and within them when set: `SORTIE_MANAGER_MAX_MACHINES` (1..10000 saved sessions plus pending reservations, fail-closed on a failed count, `src/launch-budget.ts`/`src/server.ts`) and `SORTIE_MANAGER_MAX_TTL_SECONDS` (1..2592000, `src/launch.ts` `workloadTTL`) bound admission only when the operator configures them, and cap local saved sessions, not cumulative spend or external launches (§8). For sign-in, refused `POST /login` attempts are throttled (10 failures per 60 s window, claimed synchronously before the body read so concurrent guesses cannot slip past; a success clears the window), `LOGIN_MAX_FAILURES`/`LOGIN_WINDOW_MS` in `src/server.ts` |
| T5 | Denial of service: unbounded queues and streams | server ↔ local `sortie`, server ↔ remote machines | Medium | `sshProbe` semaphore (16 running, ≤512 waiting; past that a probe is refused at once, `src/server.ts`); per-call text/log work stops at its cap (`utf8ByteLengthCapped`/`truncateUtf8` in `src/text.ts` count to the byte cap and stop instead of encoding the whole string once per log field; `LogSearch` folds each entry's fields once at append, per field, so a no-hit search over the 1,024-row ring does not re-fold every row per query, `src/log-search.ts`; `listProfiles` reads through the 16-wide `bounded()` pool instead of an unbounded `Promise.all`, so a hostile profiles dir cannot open a descriptor per entry, `src/profiles.ts`); the OTLP ingest walk is capped per request (64 resource spans, 64 scope spans per resource, 1,024 spans; over-cap spans count as dropped, `src/agent-telemetry.ts`, §8); one telemetry `sortie ssh` per watched machine id, its unframed tail capped at 2 MiB (`src/collector.ts`); at most 256 live streaming spawns (`/ws/term`, `/ws/desktop`, collector streams), refused past the cap (`src/server.ts`); view-only RFB hold capped and copied out of the chunk buffer (`src/desktop.ts`); desktop delivery pauses at the pipe on socket backpressure and a reader that never drains is torn down after 30 s (`wsDesktopSend`/`DESKTOP_STALL_MS` in `src/desktopws.ts`), and a stats subscriber whose send fails is dropped and closed so it cannot pin its collector (`src/collector.ts` `send`); `sortieJSON` calls may wait 10 minutes (`src/sortie.ts`) with request timeouts disabled for `/api/*` and `/metrics`; the journal/scrape TTL caches and token readings also enforce `MAX_FLEET_IDS` (512) as a hard cap (oldest settled/stale evicted), so one-shot machines cannot accumulate answers for the server's life (`src/server.ts`) |
| T6 | Unauthenticated (cookie-free) `/metrics` served fleet data and triggered SSH fan-out | local process ↔ server | Medium | Fixed: cookie-free `/metrics` serves only this process's `sortie_manager_*` series (`selfMetrics`, `src/server.ts`); the fleet page requires the session cookie. Any local process can still forge the Host header for the self series; treat those counts as readable by every local user |
| T7 | Shell injection through values spliced into remote scripts | server → remote shell | Medium | Mitigated where checked: the spliced values are `SESSION_ID` (`src/session.ts`, re-tested in each script builder), integer `pid` (2..`PID_MAX`, `src/session.ts`) plus non-negative safe-integer `started` in the `kill` route (`src/server.ts`; `PID_MAX` is the single source both that route and the telemetry `top` walk bound share), hex `COMMIT_ID` for terminal `show` (`src/launch.ts` `termArgv`), positive-integer `intervalS` in `collectorScript` (`src/stats.ts`, config-bounded 1..60 in `src/config.ts`), and the regex-validated remote-derived `sock` path in the Tailscale probe below (`src/probes.ts`), and the remote-derived RFB `port` in `DESKTOP_SCRIPT` (numeric-tested in-script before it reaches `python3`/`python` or `/dev/tcp`, `src/desktop.ts`); the argv builders enforce their own rules for every caller, not only the HTTP entry points (`termArgv` refuses a non-`SESSION_ID` id for every kind, `detachedArgv` refuses an empty argv, `launchCopies` re-checks the 1..20 copy count, `src/launch.ts`, `src/copies.ts`); component scripts are fixed strings and the desktop script's only variable is that numeric-tested port (`src/server.ts`, `src/collector.ts`, `src/probes.ts`, `src/metrics.ts`, `src/gauntlet.ts`, `src/desktop.ts`, `src/components.ts`). The k0s Tailscale probe also parses remote `ps` output into shell variables (`src/probes.ts`): the socket is confined to a plain absolute path and the beside-daemon client runs only when owned by the probe user or root; a same-uid plant gains nothing the probe user could not already do. Re-check there each pass |
| T8 | "View-only" desktops (fixed server-side) | browser ↔ remote VNC | Medium | Thumbnails connect with `viewOnly=1`; the server drops RFB input messages (KeyEvent, PointerEvent including its extended form, ClientCutText, XVP, QEMUExtendedKeyEvent) before the pipe and forwards only display messages (SetPixelFormat, FramebufferUpdateRequest, EnabledContinuousUpdates, ClientFence barrier, SetExtendedDesktopSize) (`src/desktop.ts` `viewOnlyFilter`, applied in `src/server.ts`). A full desktop socket still passes input by design. Unknown or oversized messages hold the remainder (trimmed to the 4096-byte cap, `VIEW_ONLY_MAX_MESSAGE_BYTES` = 8 + 255×16 + 8, one maximal PointerEvent) rather than forwarding unframed bytes (the page also sets `rfb.viewOnly` client-side, `web/desktop.ts`, but enforcement is server-side) |
| T9 | Credential values in remote output reach the screen | remote machine → browser | Medium | `redact()` masks credential flag values (including quoted values, URL passwords and `curl -u` passwords) in every displayed probe line (processes, run log, result, commits/worktree), before grapheme cuts, plus probe/component/journal/scrape/kill error tails, the `sortieJSON` error envelope (`fromSortie`, `src/server.ts`), every structured log string field and error message — no `stack` field is logged or served (`src/log.ts` `logLine`/`errFields`, `src/log-search.ts` ring), and fleet metrics label values re-emitted after escaping and HELP text (`src/metrics.ts`); the credential-shaped matchers live in `src/redact.ts` (`redact`, a leaf module so `src/log.ts` and `src/metrics.ts` need no probe-domain import). Nameless bare credential prefixes are masked too (`ghp_`/`gho_`/…, `github_pat_`, `sk-`, `xox[bpras]-`, `AKIA`/`ASIA`, `BEGIN … PRIVATE KEY`; `SECRET_BARE` in `src/redact.ts`), hint-gated per line so ordinary lines skip the scans, with name runs bounded to 64 chars either side of the credential word so a crafted long word cannot stall the event loop (`tests/fuzz-redact.test.ts` pins planted-secret masking and idempotence). Doctor reports (`redactDeep(cleanDoctorReport(...))`, both exits), launch-copy results (`cleanLaunchResult` plus `redactDeep` in `src/copies.ts`) and `fromSortie` success payloads (`redactDeep(r.data)`) are redacted the same way. Spawn-error tails to the page are bare (`cannot run sortie`, no configured path, no exception detail) on every spawn path: `sortieJSON`, `launchCopies`, `POST /api/launch`, the terminal/launch sockets and `sshProbe` (probe/gauntlet per-machine tails, `src/server.ts`); the log keeps path and detail via `errFields`. Still not redacted: telemetry top-process `comm` (`src/stats.ts`, 15-char kernel name, low risk), and terminal output including git `show` (`web/term.ts`) — a workload printing its own secret there still shows it to the token holder. Redaction is shape-based, not a guarantee: an unlisted flag spelling or a bare secret value passes |
| T10 | Profile scripts are stored secrets-plus-code, returned to the browser | server ↔ profiles dir, browser | Medium | Scripts are written `0o700`, capped at 256 KiB, name-checked, atomically renamed and fsynced (file and directory, `src/profiles.ts`); an overwrite byte-compares the prior version and preserves it to trash first — a preservation failure logs `profile overwrite preservation failed` and the prior version is not recoverable from trash — and later executed on remote machines by design. `GET /api/profiles` returns every script body to the token holder. Deletes soft-delete to `.trash/` (newest 32 per name kept) and refuse when the trash move fails (400, live script kept and listed, no hard-unlink fallback; `src/profiles.ts` `deleteProfileLocked`), so a mistaken delete is recoverable only while that restore point exists; nothing off-host is automatic ([recovery](recovery.md)) |
| T11 | Repudiation: actions unattributable beyond the shared token; log retention unbounded | server | Low | Structured JSON lines on stderr (`src/log.ts`): every `/api/*`, `/metrics` and `/healthz` request logs route/status/duration with `x-request-id` (`src/server.ts` fetch wrapper; tracked set `startswith /api/` plus `/metrics`/`/healthz`), plus startup, sortie-launch failures (`src/copies.ts`) and SSH/telemetry/desktop/terminal failures, each HTTP-caused dependency line carrying the request's `rid`; ssh probes split by kind (including `artifacts` and `paseo`, each its own bounded kind, `src/registry.ts`), sortie calls by command (including `port`; a flagged launch counts under its first non-flag argv element, `src/sortie.ts` `metricKind`), streams by kind and outcome, and page-build failures by label, OTLP spans by ingest outcome (`sortie_manager_otlp_spans_total{outcome=accepted|dropped|deduped}`; deduped only for a same kind+parent re-delivery of a stored spanId — a colliding spanId with a different kind/parent counts dropped and never overwrites the stored span, `src/agent-telemetry.ts`), and emitted telemetry alerts by kind (`sortie_manager_telemetry_alerts_total{kind}`, history log route) on `/metrics` (`src/registry.ts`); unhandled rejections/exceptions log one structured error line via logUnhandled before fatal exit (main only); perf samples log at debug; no actor identity exists (one token), no rotation shipped. WebSocket opens and acting-route *intent* (which machine, pid, launch spec) are not logged, so the shared token still makes actions unattributable |
| T12 | Browser hardening residual: no HSTS (loopback HTTP, nothing to upgrade); headers do not stop same-UID readers | browser ↔ server | Low | Fixed: document/API/asset/503 replies carry CSP (`default-src 'none'`, `script-src 'self'`, same-origin styles/fonts, loopback-only `connect-src` at this server's bound port (`ws://127.0.0.1:<port>`, `ws://localhost:<port>`, `ws://[::1]:<port>` from `cfg.port`, 7777 by default, never a wildcard or another port, `frame-ancestors 'none'`), `nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, `Cross-Origin-Opener-Policy: same-origin`, denying `Permissions-Policy` (camera/microphone/geolocation/payment/usb/serial/bluetooth/sensors/`interest-cohort` all `()`) (`securityHeaders(port)` / `loginHeaders(port)` wrapping `cspFor(port)`, `src/server.ts`; granted per-server from `cfg.port` inside `startServer` as per-server lets, re-scoped to the bound port after listen so a configured port 0 names the port actually listened on). Exception: the bare `GET /login` page carries a relaxed CSP (`script-src 'unsafe-inline'`, `style-src 'unsafe-inline'`, still `default-src 'none'` and no framing, `loginHeaders(serverPort)`, `src/server.ts`) because its inline fragment-reading script would otherwise be blocked; the `POST /login` reply and its errors carry the strict policy. `/metrics` carries `nosniff`/`DENY`/`no-referrer`/denying `Permissions-Policy` without CSP or COOP (not a document). `GET /` and its chunks require the cookie via `denied()`; see T1 for same-UID residual |

## 1. Attack surface inventory

The HTTP and WebSocket listener binds `127.0.0.1:<port>` (default 7777) using
`Bun.serve` in `src/server.ts` and `BIND_HOST` in `src/config.ts`. Paseo
can open managed loopback forwards (§8). The manager reaches remote gauntlet
metrics (9464), Nomad (4646), kubelet health (10248) and VNC (5901+) through
`sortie ssh` (`src/metrics.ts`, `src/probes.ts`, `src/desktop.ts`). The
optional Nomad catalog uses a separate local HTTP or HTTPS listener (§8).

| Entry point | Auth | Effect | Ref |
|---|---|---|---|
| `GET /`, `GET /chunk-*.js|css`, `GET /fonts/*.woff2` (canonical B612 names, plus hashed variants `<face>-<hex>.woff2` served from the canonical file), `GET /xterm.css` | cookie + Host | App shell and its split bundle, precompressed with ETag/`Vary`; hashed chunks immutable, unhashed font/xterm URLs max-age=0 + must-revalidate (ETag 304); hashed font variants serve the canonical bytes under the same identity, never an attacker-chosen file | `src/page.ts` `buildPage`, `src/assets.ts` `assetResponse`, `src/server.ts` serving |
| `GET /login` (+ `POST /login` `{t}`) | Host check; `POST` also Origin check; no cookie required | Fragment page (content-negotiated br/zstd/gzip via `negotiateJson`, `Vary: Accept-Encoding` on encoded and identity replies alike; identity fallback never fails the sign-in): reads the token from `#<token>` (never sent to the server), clears it from the address bar (a failed clear names the risk in the status line and stops, rather than leaving the token in the URL silently), and posts it back under a 15 s abort bound (a network failure is named unreachable, distinct from an expired-link refusal); `POST` sets the session cookie and redirects to `/`. A query `?t=` token is refused (401) even when correct; refused sign-ins are throttled (10 per 60 s sliding window, claimed before the body await) and logged with rid and reason only, never the presented value (`throttled`/`malformed body`/`bad token`/`query token`); a success logs `login accepted` | `src/assets.ts` `negotiateJson`, `src/server.ts` (`LOGIN_PAGE`, `/login` handler) |
| `GET`/`HEAD /novnc/(core\|vendor)/**/*.js` | cookie + Host | noVNC modules from the pinned package | `src/server.ts`, `src/desktop.ts` |
| `GET /api/*` JSON replies | cookie + Host (per-route as above) | `Cache-Control: private, no-cache` with a strong ETag on GET 200 replies (304 on If-None-Match match, so a cached fleet answer is never served stale: every reuse revalidates against the server, and a changed body never matches the old tag; non-GET and non-200 replies keep `no-store`); GET bodies at/above 1 KiB are content-negotiated (br/zstd/gzip at a cheap per-request level, `Vary: Accept-Encoding`, correct `Content-Length`) at the one `/api/` finish point, so a reply is never cached under the wrong encoding key and no route can serve a body its client cannot decode; sub-floor, POST, and compressor-failure replies stay identity (GET identity replies carry `Vary` too) | `src/assets.ts` `negotiateJson`, `src/server.ts` (`compressJson`) |
| `GET /api/meta` | cookie + Host | Sortie schema, interval, optional launch limits, Nomad job IDs and history availability (no profiles directory, no configured binary path — both operator-log only) | `src/server.ts` |
| `GET /api/sessions`, `/api/sessions/:id` | cookie + Host | `sortie ls` / `status` passthrough | `src/server.ts`, `src/sortie.ts` |
| `GET /api/history` | cookie + Host | Read bounded metric history, workloads and alert events when enabled | `src/history.ts`, §8 |
| `GET /api/logs` | cookie + Host | Search recent redacted manager request logs | `src/log-search.ts` |
| `GET /api/sessions/:id/timeline` | cookie + Host | Read bounded local lifecycle event results | `src/timeline.ts`, `src/sortie.ts` |
| `GET /api/sessions/:id/artifacts` | cookie + Host | List, preview or download files from the session artifacts directory (either NFC/NFD spelling of a component resolves on a byte-exact remote; spellings only select among names under the artifacts dir, every component still passes `validPath`/`valid()` and the `O_NOFOLLOW` opens) | `src/artifacts.ts`, §8 |
| `GET /api/sessions/:id/probe?profile=` | cookie + Host | One probe script over `sortie ssh`, cards parsed from output | `src/server.ts`, `src/probes.ts` |
| `GET /api/gauntlet?ids=` (≤512) | cookie + Host | Journal and scrape per machine (45 s / 10 s caches), recent agent trace counts | `src/server.ts`, `src/gauntlet.ts` |
| `POST /api/otlp/v1/traces` | ingest bearer + Host | Ingest OTLP/HTTP JSON trace identifiers for agent counts | `src/server.ts`, `src/agent-telemetry.ts`, §8 |
| `GET` / `POST /api/nomad` | cookie + Host; POST also Origin | Read catalog job status or task logs, submit or stop a job; run/stop (+ optional `Idempotency-Key`): overlapping unkeyed calls coalesce to one submission, a keyed retry replays within 10 min, mismatch is 409 | `src/server.ts`, `src/nomad.ts`, `src/idempotency.ts`, §8 |
| `GET` / `POST` / `DELETE /api/sessions/:id/paseo` | cookie + Host; writes also Origin | Read daemon version and agent counts or start/stop a loopback forward | `src/server.ts`, `src/paseo.ts`, §8 |
| `GET /api/doctor?backend&profile&dir` | cookie + Host | `sortie doctor`; `dir` must be an existing absolute directory | `src/server.ts` |
| `GET /api/profiles` | cookie + Host | Built-ins plus every custom script body | `src/server.ts`, `src/profiles.ts` |
| `POST /api/perf` | cookie + Host + Origin | Navigation Timing sample (timings, byte counts, protocol, save-data); validated numbers only, logged, never retained or returned | `src/server.ts`, `web/app.ts` `reportLoadTiming` |
| `POST /api/sessions/:id/pull` | cookie + Host + Origin | `sortie pull`; overlapping pulls of one machine coalesce to one run; an `Idempotency-Key` retry replays the settled outcome | `src/server.ts`, `src/idempotency.ts` |
| `POST /api/sessions/:id/release` `{force}` (+ optional `Idempotency-Key`) | cookie + Host + Origin | Stops telemetry, `sortie rm` (deletes the deploy key, per UI text); a keyed retry with same payload replays within 10 min, mismatch is 409, overlapping unkeyed calls coalesce | `src/server.ts`, `src/idempotency.ts`, `web/app.ts` |
| `POST /api/sessions/:id/components` `{mode}` | cookie + Host + Origin | Remote `gauntlet update` / `microagent update` (check or update, update takes an optional `Idempotency-Key`), output tail returned; overlapping same-mode calls for one machine coalesce to one run, a keyed update retry replays its settled outcome within 10 min (a failed update frees its key, mismatch is 409); unknown modes refused | `src/server.ts`, `src/idempotency.ts` |
| `POST /api/sessions/:id/kill` `{pid[, started]}` | cookie + Host + Origin | `kill <pid>` on the machine, pid 2..`PID_MAX` (`src/session.ts`, 4194304, shared with the telemetry `top` walk bound); overlapping kills of one pid coalesce to one SIGTERM, and an `Idempotency-Key` retry replays the settled outcome instead of re-running the remote shell; when `started` (the pid's /proc starttime, ticks since boot, from the telemetry row) is present, the remote shell re-checks `/proc/<pid>/stat` field 22 in the same command and refuses a recycled pid before signalling | `src/server.ts`, `src/stats.ts`, `src/idempotency.ts` |
| `POST /api/prune` | cookie + Host + Origin | `sortie prune`; overlapping prunes coalesce to one run; an `Idempotency-Key` retry replays the settled outcome | `src/server.ts`, `src/idempotency.ts` |
| `POST /api/launch` `{spec, count}` (+ optional `Idempotency-Key`) | cookie + Host + Origin | Wait for results from the shared provisioning queue. A key replays the same payload for the retained job, and a mismatched payload returns 409. Identical unkeyed jobs coalesce while active | `src/server.ts`, `src/launch.ts`, `src/provisioning.ts`, §8 |
| `GET /api/provisioning` | cookie + Host | Read recent job and per-copy state | `src/provisioning.ts`, §8 |
| `POST /api/provisioning`, `DELETE /api/provisioning/:id` | cookie + Host + Origin | Enqueue a validated detached launch or cancel a job's queued copies | `src/server.ts`, `src/provisioning.ts`, §8 |
| `PUT`/`DELETE /api/profiles/:name` | cookie + Host + Origin | Write/delete a launch script in the profiles dir | `src/profiles.ts` |
| `GET /metrics` | Host only without cookie; cookie for fleet page | Without cookie: this process's `sortie_manager_*` series only, no SSH. With cookie: merged fleet Prometheus page; triggers fleet scrape fan-out | `src/server.ts`, `src/metrics.ts` |
| `GET`/`HEAD /healthz` | Host only, no cookie | Liveness only (`ok`): proves the event loop turns; no sortie/SSH fan-out, never fleet readiness; tracked in RED/access logs like `/metrics` | `src/server.ts`, `src/route.ts` |
| `/ws/stats?id=` | cookie + Host + Origin | One shared `sortie ssh` per machine id. `summary=1` selects a fixed two-frame warmup on new streams without history. Recurring profile scans use `summary=watch` to wait for fixed server commands on stdin. At most 32 idle connections share the streaming cap, yield to active streams and expire after 45 seconds. No client script input | `src/server.ts`, `src/collector.ts`, `src/stats.ts` |
| `/ws/term?kind=&id=&mode=` | cookie + Host + Origin | Terminal: attach, logs, shell, session shell, components, dmesg, git show; a components update overlapping one for the same machine is refused (409) | `src/server.ts`, `src/idempotency.ts` |
| `/ws/launch?spec=&idem=` (query JSON) | cookie + Host + Origin | Detached launch with terminal; spec validated like `POST /api/launch`; a valid `idem` key claims the launch so a retry under it cannot provision twice (409 on duplicate or payload clash) | `src/server.ts`, `src/launch.ts`, `src/idempotency.ts` |
| `/ws/desktop?id=` | cookie + Host + Origin | Raw RFB pipe to the machine's VNC server (bash `/dev/tcp` where present, else a probed `python3`/`python` socket pump, fails closed with neither) | `src/server.ts`, `src/desktop.ts` |

Inputs from outside the trust boundary: every query parameter and JSON body
above; environment variables `SORTIE_MANAGER_PORT`, `SORTIE_MANAGER_SORTIE`,
`SORTIE_MANAGER_INTERVAL`, `SORTIE_MANAGER_PROFILES_DIR`, `SORTIE_MANAGER_NOMAD`,
`SORTIE_MANAGER_OTLP_TOKEN`, `SORTIE_MANAGER_HISTORY`,
`SORTIE_MANAGER_HISTORY_WATCH`, `SORTIE_MANAGER_ALERT_ROUTES`,
`SORTIE_MANAGER_MAX_MACHINES`, `SORTIE_MANAGER_MAX_TTL_SECONDS`, `XDG_CONFIG_HOME`,
`HOME` (the last two only when the default profiles dir uses them;
`src/config.ts`; any other `SORTIE_MANAGER_*` name aborts startup),
plus — because Bun auto-loads `.env` files from the working
directory into `process.env` before startup (real environment wins, `.env`
git-ignored; `config.example` is the commented template) — any such file beside
the checkout silently setting the same
variables (a misconfiguration, not a bypass: validation still fail-fasts);
local filesystem paths named by `dir`, `envFile`, `profileFile` (existence
and type checked in `src/launch.ts`); `sortie schema`
output, which defines the accepted backends and profiles at startup
(`src/sortie.ts`); and all remote output listed under T3. Browser
`localStorage` presets are re-validated before use (`web/presets.ts`).

Scheduled work: none on the server. The page polls (fleet 15 s, probe 30 s,
gauntlet 60 s; `web/app.ts`); the server retries dead telemetry streams every
5 s and expires its caches (`src/server.ts`, `src/collector.ts`). The journal/scrape TTL caches and the token-readings map enforce `MAX_FLEET_IDS` (512) as a hard cap — oldest settled/stale entry evicted — not only as a sweep on new probes (`src/server.ts`). Telemetry
and desktop stderr tails are capped at 2 KiB kept text (`src/collector.ts`,
`src/server.ts`); in-flight cache/dedup entries outlive their TTL until they
settle, so a slow probe cannot be duplicated by an early expiry
(`src/server.ts` `ttlCached`, `src/idempotency.ts`).
CLI (operator-only, no listener): `bun src/server.ts --backup-history <dest>` writes one consistent, fsynced, refuse-overwrite history snapshot without serving or spawning sortie (exit 1 on failure, 2 when history is unconfigured; `src/server.ts` `main`/`parseCliArgs`, §8). The rest of the CLI map is uniform across every entry point — `src/server.ts` (`parseCliArgs`), `scripts/sbom.ts` (`SBOM_HELP`/`sbomArgs`, one optional output path), the browser harness (`tests/browser/run.py`, argv parsed before the playwright import), and the demo/fake sortie stand-ins (`scripts/demo-sortie`, `tests/fixtures/fake-sortie`): exactly one `-h`/`--help` or `-V`/`--version` with no further arguments prints to stdout and exits 0 before any config is read or file touched; trailing garbage, an unknown flag, or a bad `--backup-history` destination is usage exit 2 with help on stderr, the line naming the actual problem (`<flag> takes no other arguments` for a known flag with trailing args, `--backup-history requires an absolute destination path`, `unexpected argument: <arg>` for the sbom second positional) rather than mislabelling a known flag unknown (`src/server.ts` `parseCliArgs`/`CliParse`, `scripts/sbom.ts` `sbomArgs`, `tests/browser/run.py`); the sbom generator's unwritable output is a clean one-line `sbom: cannot write <path>: <detail>` stderr exit 1 with no stack trace (`scripts/sbom.ts`), and the stand-ins name missing subcommand arguments as structured usage exit 2 (`scripts/demo-sortie`, `tests/fixtures/fake-sortie`).

Browser-side durable state: `localStorage` presets (re-validated on read; export/import merge by name through the same `parsePresets` gate, a corrupt backup refusing the whole import rather than silently dropping presets, `web/presets.ts` `serializePresets`/`mergePresets`),
 and the notify preference (`web/alerts.ts`); no server-side
session store beyond the per-start token in memory, except the optional
operator-configured telemetry-history SQLite file (§8, `src/history.ts`), a
private user-owned file (`SORTIE_MANAGER_HISTORY`) holding bounded samples and
alerts when enabled.

## 2. Trust boundaries and data flow

1. **Browser ↔ server (loopback HTTP/WebSocket).** The only authentication
   point is `/login`: a 256-bit random token generated per start
   (`crypto.getRandomValues`, `src/server.ts`), compared in constant time
   (SHA-256 both sides, then `timingSafeEqual`, so length does not short-circuit),
   stored in an `HttpOnly; SameSite=Strict` cookie. The printed link carries
   the token in its fragment (`/login#<token>`); fragments are never sent to
   the server, logged, or put in a `Referer`, and the bare login page posts
   the fragment back same-origin (`POST /login`, Origin-checked) to set the
   cookie. A query `?t=` token is refused outright (401), even when correct
   (`src/server.ts`). Every
   `/api` and `/ws` request then passes `denied()`: Host allowlist always,
   Origin allowlist for writes (non-GET/HEAD `/api`) and WebSockets, cookie always — read-only `GET`/`HEAD` under `/api` check Host and cookie but not Origin (`denied()` `acts` flag, `src/server.ts`). There is no TLS;
   on loopback the boundary is the operating system's user separation, which
   the Host check does not strengthen against non-browser local clients. Refused logins are throttled (10 per 60 s, `src/server.ts`) and `cookieOf` reads the last same-name cookie, so a cookie planted by another loopback app cannot shadow the login cookie. One refusal in this boundary does not log a `request denied` line: a malformed-Host request target that `new URL` rejects answers the bare 421 before any rid/route exists (`src/server.ts` fetch handler). The OTLP route's bad-Host/bearer refusals log `request denied` (`bad host`/`bad OTLP bearer`) beside the tracked access line (§5). Cookie-free `GET`/`HEAD /healthz` is a liveness exception like `/metrics`: Host check only, body `ok`, no sortie/SSH fan-out — it proves the event loop turns, never fleet readiness (`src/server.ts`, `src/route.ts`).
2. **Server ↔ local `sortie` binary (privilege transition).** The server user
   gains whatever `sortie` can do: cloud backends, SSH, deploy keys. The
   browser never supplies argv (repository rule in `AGENTS.md`); the server
   builds every command (`launchArgv`, `termArgv`, `componentsScript`,
   `sortieJSON` in `src/launch.ts`, `src/components.ts`, `src/sortie.ts`). The
   binary itself is trusted: `SORTIE_MANAGER_SORTIE` may name a `PATH` entry
   or absolute path (`src/config.ts`), and terminal spawns inherit the server
   environment minus the `SORTIE_MANAGER_*` prefix (`sessionEnv`,
   `src/config.ts`) — the session token is never stamped into a terminal
   child's environment, so a remote workload cannot read it from
   `/proc/<pid>/environ` (`src/server.ts`). Every non-terminal spawn instead
   passes `childEnv` (`src/childenv.ts`, same folded strip, no `TERM` pin):
   `sortieJSON` (`src/sortie.ts`), `sshProbe`/desktop (`src/server.ts`),
   the collector (`src/collector.ts`) and Paseo forwards (`src/paseo.ts`).
   The configured path is itself an operator-only fact: spawn-error tails to the page stay bare (no path, no exception detail); the log keeps both (`src/server.ts`, `src/sortie.ts`). Non-terminal spawns pass `childEnv` and terminals `sessionEnv` (`src/childenv.ts`): both strip every folded `SORTIE_MANAGER_*` spelling (and `XDG_CONFIG_HOME`); `sessionEnv` adds the pinned `TERM` only (secrets flow, §5).
3. **Server ↔ remote machines via `sortie ssh` (privilege transition).**
   Server-built scripts run as the machine user. Values spliced into them are
   limited to validated session ids, integer pid + starttime, a hex commit id,
   positive-integer interval, the regex-validated Tailscale socket path, the
   numeric-tested remote RFB port, and
   fixed strings; everything else travels as argv elements (`src/server.ts`,
   `src/probes.ts`, `src/gauntlet.ts`, `src/metrics.ts`, `src/desktop.ts`,
   `src/stats.ts`, `src/launch.ts`, `src/components.ts`, `src/paseo.ts`).
   Return traffic crosses back as untrusted data (T3).
4. **Remote loopback services.** Gauntlet's metrics port (from the last
   `OTEL_EXPORTER_PROMETHEUS_PORT` in `~/.sortie/<id>/env`, digits only, else
   9464), Nomad's client API, kubelet healthz, and the passwordless VNC server
   are trusted to be the services they claim to be; their responses are parsed
   defensively in `src/metrics.ts` and `src/probes.ts`. Env file *values* are
   never returned: the metrics scrape reads only the port, the journal probe
   only the names `GAUNTLET_HOME`/`XDG_STATE_HOME` (`src/gauntlet.ts`). The k0s
   Tailscale probe runs a beside-daemon `tailscale` client only when remote
   `ps` names an absolute daemon path, that client file is owned by the probe
   user or root, and the `--socket` value is a plain absolute path; otherwise
   PATH lookup decides (`src/probes.ts`, T7).
5. **Build → runtime.** Dependencies are exact-pinned with a lockfile
   (`package.json`, `bun.lock`, integrity-checked in `tests/release.test.ts`;
   registry pinned in `bunfig.toml`, `trustedDependencies: []` so no package
   runs install lifecycle scripts implicitly, and `make check`
   (via `bun run check`) runs
   `bun audit`, and the page build pins `sourcemap: "none"` so an emitted map
   cannot embed absolute source paths and ship as a chunk (`src/page.ts`)),
   and CI (`.github/workflows/ci.yml`, `contents: read` only, Ubuntu + macOS)
   runs the same `make check`, `validate`, and `sbom` steps before merge
(`push` scoped to `main` plus `v*` tags, `pull_request` on every PR), local
`make verify` runs `check`+`validate`+`sbom` to match (Makefile `verify`),
pinning Bun via `.bun-version` and the
   locale/timezone/`SOURCE_DATE_EPOCH` base at workflow scope, pinning shellcheck
   0.10.0 (sha256-pinned tarball, both legs), and Biome via the frozen lockfile.
   `make sbom` (`scripts/sbom.ts`) emits an untracked CycloneDX 1.6 inventory
   from `bun.lock` (purl, license, sha512 per package; Playwright as the
   test-only PEP 723 pin, resolved hermetically by `make test-browser`:
   `uv run --no-project --no-sources --no-config --no-managed-python
   --python-preference only-system
   --default-index=https://pypi.org/simple`, Makefile `test-browser`
   (refusing any `uv` but 0.13.15),
   `tests/browser/run.py` — ambient `tool.uv.sources`/`uv.toml`/`$HOME`
   config and `UV_DEFAULT_INDEX` cannot redirect the resolve, and no
   managed interpreter is downloaded; the pin
   stays version-only with no committed hash or script lockfile, so the
   harness is not byte-reproducible the way `bun install
   --frozen-lockfile` is); Dependabot (`.github/dependabot.yml`) opens
   reviewed weekly bump PRs for bun, the `bun`-ecosystem lockfile, pip, and
   SHA-pinned Actions. Every action
   is pinned to a full commit SHA with its version named beside it
   (`actions/checkout` v4.2.2, `oven-sh/setup-bun` v2.2.0,
   `actions/cache` v4.2.3 for the
   lockfile-keyed bun install cache), never a floating major tag. Both runner
   labels are pinned to a release (`ubuntu-24.04`, `macos-26` -- boundary 5 in
   section 5); neither floats on a `-latest` label that can move OS majors
   under the gate without a commit here.
   The browser harness resolves hermetically: `make test-browser` runs `uv 0.13.15 run --no-project --no-sources --no-config --no-managed-python --python-preference only-system --default-index=https://pypi.org/simple` (`Makefile`, `tests/browser/run.py`), so ambient `tool.uv.sources`/`uv.toml`/`$HOME` config cannot redirect the resolve, the index is pinned to PyPI, the tool version is refused unless exact, and only the declared system Python runs (no downloaded managed interpreter); the `playwright==1.61.0` pin is a version pin only (uv verifies wheels against the index at resolve time, not against a committed hash — not reproducible to the byte the way `bun install --frozen-lockfile` is; `docs/browser-e2e.md`). `scripts/demo-sortie` and `tests/fixtures/fake-sortie` are stand-ins that
   must never be pointed at real backends. The one `SORTIE_MANAGER_SORTIE`
   override also selects these stand-ins: pointing it at a script in a
   writable directory treats that script as the trusted `sortie` binary
   (boundary 2), so the demo is safe only as an unprivileged local stand-in.

Secrets flow: the session token enters at process start, lives only in memory
and the cookie, and is printed once to stdout (`src/server.ts`). The optional OTLP ingest bearer (`SORTIE_MANAGER_OTLP_TOKEN`, 43–128 base64url chars, `src/config.ts`) authorizes only `POST /api/otlp/v1/traces` (§1/§8); `startServer` deletes it from the process environment on every serving start, and `main` deletes it again after `loadConfig` (`src/server.ts`), so inherited-env spawns (`sortieJSON`, `sshProbe`, collector, Paseo, desktop) cannot hand it to sortie/ssh children even from a non-`main` server start, and `sessionEnv` strips the whole `SORTIE_MANAGER_*` prefix from terminal children (§2) — but a local process that can read the manager's own environment before that delete, or the operator's shell history/config, still holds it. That delete is defence in depth only, never the mechanism: every non-terminal spawn passes `childEnv` (`src/childenv.ts`, the same folded strip as `sessionEnv` minus the `TERM` pin) — `sortieJSON` (`src/sortie.ts`), `sshProbe` and desktop (`src/server.ts`), the collector (`src/collector.ts`), Paseo forwards (`src/paseo.ts`) — so no folded spelling (case variant, Turkish İ, padded name) of any `SORTIE_MANAGER_*` key, bearer included, reaches a child even when the parent env still holds it; a var set after a spawn starts is not retroactively stripped from that live child. Every non-terminal spawn passes `childEnv` (`src/sortie.ts`, `src/server.ts`, `src/collector.ts`, `src/paseo.ts`) and terminals pass `sessionEnv` (`src/server.ts`): both strip every folded `SORTIE_MANAGER_*` spelling (and `XDG_CONFIG_HOME`; `sessionEnv` adds the pinned `TERM` only, `src/childenv.ts`), so a folded-case, Turkish-I, or padded spelling cannot ride into a child the way the former exact-spelling parent-env delete allowed; that delete now remains in `startServer`/`main` as defence in depth only, never the mechanism (`src/server.ts`) — but a local process that can read the manager's own environment before startup finishes, or the operator's shell history/config, still holds it. Cloud and SSH
credentials never enter this app; `sortie` holds and uses them. Custom profile
scripts may embed secrets and are stored as plain files under the profiles
dir (`src/profiles.ts`). Launch `message` text is sent to the cloud agent; the
form warns "no secrets: the provider reads this" (`web/index.html`).

## 3. Assets and impact

- **Remote shells on every fleet machine** — the asset all others hang from.
  Theft of the token (T1) is remote code execution as the machine user on each
  machine, plus reading any checkout, run log, or desktop it can reach.
- **Machine contents**: pulled work and uncommitted diffs, `run.log` result
  JSON, process lists, desktop screens and clipboard (`src/probes.ts`,
  `src/desktop.ts`, `web/desktop.ts`).
- **Spend and lifecycle**: launches create billed machines; release and prune
  destroy machines and their deploy keys (T2, T4).
- **Local checkout and profile scripts**: launch runs a chosen local directory
  and an uploaded script on remote machines (`src/launch.ts`,
  `src/profiles.ts`).
- **Telemetry history store, when configured**: the operator-named SQLite file
  (`SORTIE_MANAGER_HISTORY`, `src/history.ts`) holds bounded metric samples,
  workload names and alert details; it omits process arguments and environment
  values (§8). Corruption or disclosure of that file misstates fleet history;
  it grants no shell by itself.
- **Availability** of the page and of each machine's telemetry stream (T5).
- **Fleet metadata**: machine ids, repos, hosts, and token counts, readable
  only with the cookie through `/metrics` (T6); cookie-free scrapes see only
  this process's own series.

## 4. Threats per boundary (STRIDE)

**Browser ↔ server.** Spoofing: any local process that learns the token, or
reaches the server with forged Host/Origin headers and no cookie against
`/metrics` only (T1, T6). Tampering: cross-site writes are refused by the
Origin check and `SameSite=Strict`; a token holder needs no bypass. Repudiation:
shared token; HTTP requests are logged with `x-request-id` but the log has
no actor and acting intent is not attributable (T11). Information disclosure: error messages carry sortie's and ssh's stderr tails —
redacted where they pass the shared `redact()`/`redactDeep()` (the error envelope, probe
tails, launch-copy results, doctor report and `fromSortie` successes; T9;
`src/server.ts`, `src/sortie.ts`, `src/copies.ts`). Elevation of privilege: the
token is the whole privilege set (T2). Denial of service: T4/T5.

**Server ↔ local `sortie`.** Tampering: a hostile `SORTIE_MANAGER_SORTIE` or
`PATH` entry replaces the trusted binary (`src/config.ts`); this is operator
configuration, so the threat is a compromised environment, not the browser.
Spoofing of `sortie schema` output widens accepted backends/profiles within
that same trust. The child env is stripped per spawn, not by trust in the
binary: terminals get `sessionEnv`, every non-terminal spawn `childEnv`
(`src/config.ts`; applied in `src/sortie.ts`, `src/server.ts`,
`src/collector.ts`, `src/paseo.ts`), so a `sortie` shim or an `ssh` remote
cannot read the manager's `SORTIE_MANAGER_*` values (OTLP bearer included,
any folded spelling) from its own environment.

**Server ↔ remote machines.** Tampering/injection: T7. Information
disclosure: credential flag values in process lines reached the UI once and
are now redacted on probe/component display, probe/component/journal/
scrape/kill error, log, metrics-label, doctor-report, launch-copy and
`fromSortie`-success paths (T9; history in
`docs/provenance.md`).
Denial of service: a workload that floods stdout grows the telemetry buffer
(capped: unframed tail 2 MiB, `src/collector.ts`; view-only hold trimmed,
`src/desktop.ts`) and presses the bounded `sshProbe` queue (T5); a long
remote string no longer costs a full-size encode per log field (capped walks
stop at the byte cap, `src/text.ts`), a no-hit log search no longer re-folds
every ring row per query (fold at append, `src/log-search.ts`), and a hostile
profiles dir no longer opens a descriptor per entry at once (16-wide
`bounded()` pool, `src/profiles.ts`). Elevation: the desktop pipe reaches a
passwordless VNC server; the SSH session is its only authentication
(`src/desktop.ts`); view-only preview sockets drop RFB input server-side (T8). The fallback pump probes `python3` then `python` by `command -v` (`src/desktop.ts`); Paseo status and artifact browsing likewise probe python/readlink/timeout by capability with fallbacks (`src/paseo.ts`, `src/artifacts.ts`), so a BusyBox/musl image without those names still answers instead of failing open.

**Remote output → browser.** Spoofing/tampering of displayed values: a machine
can label its metrics `machine`/`repo` to collide with fleet labels; the merge
renames clashing labels to `exported_*`, drops a sample whose `exported_*` rename would itself collide with a label the page already carries (either order), and drops lines Prometheus would reject (`src/metrics.ts` `addPage`). Script injection through displayed strings: no remote-string HTML sink was found; sampled/probe text renders via `textContent`, and the only `insertAdjacentHTML` calls insert fixed bundled markup constants with no remote interpolation (`web/artifacts.ts`, `web/resources.ts`, `web/provisioning.ts`, `web/nomad.ts`, `web/paseo.ts`, `web/operations.ts`, `web/presets.ts`) — keep it that way.
Terminal tabs are the deliberate exception: remote bytes render in xterm
(`web/term.ts`) and desktops in RFB (`web/desktop.ts`); escape handling there
is the renderer's, not this app's.

Recurrence watch, from `docs/provenance.md`: secrets in displayed process
lines or a new error/log/label path, failed scrapes reported as success (curl exit status in `src/metrics.ts`), and
invalid metric lines poisoning a whole Prometheus page, torn or negative telemetry counters read as real values (a `pids`-walk line cut mid-fields once reached `top` with its own numbers as its `comm`, `src/stats.ts` `parseSample`), a mid-line `@@end` ending a frame early, a login-throttle check/record race under concurrent guesses (now claimed before the body await, `src/server.ts`), and a manager credential reaching a child env through an un-folded env spelling the exact-name delete missed (now stripped per spawn by `childEnv`/`sessionEnv`, `src/childenv.ts`). All are classes
a new probe or parser can reintroduce.

## 5. Mitigations mapping

| Control | Covers | Where |
|---|---|---|
| Bind `127.0.0.1` only | Network reachability of every route | `src/config.ts`, `src/server.ts` |
| Host allowlist (421), Origin allowlist for writes/WS (403), cookie for `/api`+`/ws` (401); unmatched paths run the same `denied()` at the fall-through before the 404, so a new handler cannot ship past the gate | DNS rebinding, CSRF, unauthenticated API/WS | `denied()` in `src/server.ts` |
| 256-bit per-start token (32 bytes), constant-time compare (hashed, no length short-circuit), `HttpOnly; SameSite=Strict` cookie; refused sign-ins throttled to 10 failures per 60 s sliding window, claimed before the body read/await (atomic under concurrent guesses), same 401 whether throttled or wrong, success clears the window, refused attempts log only the rid and reason (`throttled`/`malformed body`/`bad token`), counted as `login_refused`; last-match cookie reading | Token guessing (rate + timing), planted-cookie shadowing, browser theft of cookie | `src/server.ts` (`main`, `/login`, `cookieOf`; `LOGIN_MAX_FAILURES`/`LOGIN_WINDOW_MS`) |
| Server-built argv only; launch fields enum/path/length/control checked; builders enforce their own invariants for every caller (`termArgv` SESSION_ID gate for all kinds, `detachedArgv` non-empty command, `launchCopies` 1..20 count) | Flag injection from the browser, including a flag-shaped id reaching `attach`/`logs`/`dmesg` argv or a bare `--detach` spawn | `src/launch.ts`, `src/copies.ts`, `src/server.ts`, `src/sortie.ts` |
| `SESSION_ID` gate before every remote-script splice (re-enforced inside `termArgv` for every terminal kind, not only at the HTTP entry points); integer pid (2..`PID_MAX`, one constant in `src/session.ts` shared by the kill route in `src/server.ts` and the telemetry `top` walk in `src/stats.ts`) and non-negative safe-integer starttime; hex commit id; positive-integer interval; regex-validated Tailscale socket path | Remote shell injection; flag-shaped terminal ids | `src/session.ts`, `src/server.ts`, `src/probes.ts`, `src/gauntlet.ts`, `src/metrics.ts`, `src/stats.ts`, `src/launch.ts`, `src/components.ts`, `src/copies.ts` |
| Body ≤512 KiB (counted as bytes arrive, fatal UTF-8); script ≤256 KiB, `#!` required, `0o700`, atomic rename, name regex + reserved device names; profile delete refuses on trash-move failure with no hard-unlink fallback (`src/profiles.ts` `deleteProfileLocked`) | Oversized/traversal profile writes | `src/server.ts`, `src/profiles.ts` |
| `securityHeaders(port)` on documents/API/assets/unknown-endpoint/503/`POST /login` replies (CSP with `connect-src` loopback sockets at the bound port only, re-scoped after listen so port 0 names the bound port, `nosniff`, `X-Frame-Options: DENY`, `no-referrer`, `Cross-Origin-Opener-Policy: same-origin`, denying `Permissions-Policy`); relaxed `loginHeaders(port)` (`script-src 'unsafe-inline'`) on the bare `GET /login` page only; subset without CSP/COOP on `/metrics` (still `nosniff`/`DENY`/`no-referrer`/denying `Permissions-Policy`) | Framing, sniffing, referrer leakage of the token URL, opener/permission grants to embedded or future page code | `src/server.ts` (`securityHeaders`, `loginHeaders`, granted inside `startServer`) |
| Bounded `collectOutput` + `GROUP_SPAWN` on every spawn: capped stdout/stderr (drained past cap), timeout kills the process group, and a rejecting `exited` promise settles with the kept output instead of rejecting the collect (`src/spawn.ts` `exitedSettled`); telemetry unframed tail ≤2 MiB and stderr tails ≤2 KiB; view-only RFB hold ≤4096 bytes (`VIEW_ONLY_MAX_MESSAGE_BYTES`, copied out of the chunk buffer, never a subarray pinning it); at most 256 live streaming spawns (`/ws/term`, `/ws/desktop`, collector streams), refused past the cap and never queued (collector slots claimed at first spawn via `takeSlot`/`onClaim` and re-claimed on revive after `stop()`, room-checked without increment at construction via `streamRoom`/`streamClaim`, `src/server.ts`/`src/collector.ts`); a rejecting streaming `exited` promise (`exitedSettled`, `src/spawn.ts`) settles into the logged exit cleanup (slot release, restart scheduling, socket close, tunnel stop) in collector/desktop/terminal/Paseo instead of leaking the slot or hanging the pane (`src/collector.ts`, `src/server.ts`, `src/paseo.ts`); a full terminal send pauses the socket until drain (`sendBinary` returning < 0 pauses, `drain` resumes, `src/server.ts` `/ws/term` data handler) instead of silently discarding PTY output; desktop delivery via `wsDesktopSend`/`DESKTOP_STALL_MS` in `src/desktopws.ts` (30 s stall teardown); desktop stdin closed (EOF) and stdout reader cancelled on exit and on socket close; a keepOnClose terminal client still running past the 30 s production grace (`ORPHAN_MS`) after its socket closes is group-killed (the remote tmux run is untouched) | A child/grandchild buffering without bound or surviving its timeout; socket spam pinning processes+fds for the server's lifetime | `src/spawn.ts`, `src/sortie.ts`, `src/server.ts`, `src/collector.ts`, `src/desktop.ts`, `src/desktopws.ts` |
| Terminal launch, component and release ledgers claim before running (10 min / 512–1024 keys, payload-hash mismatch 409; in-flight entries outlive TTL until settled; claims released only by their hash); REST provisioning records each job before dispatch (64 jobs, 30-minute retention after completion, payload-hash mismatch 409); pull/prune/kill (keyed retries replay; unkeyed overlap coalesces) and Nomad run/stop, Nomad and component-update keyed retries replay the accepted evaluation | Retried REST or WebSocket launches provisioning duplicate billed machines; retried `release` re-running `rm`; overlapping or lost-response-retried component updates racing renames or re-installing; overlapping pull/prune/kill duplicating remote effects; a retried Nomad submit registering the job (or a retried stop re-deleting it) a second time | `src/idempotency.ts`, `src/server.ts` |
| `x-request-id` echo/mint + structured access/error log lines (`src/log.ts`), probe kinds split on `/metrics`; a supplied rid containing either credential as a substring (session token or OTLP token — padding such as `x<token>` does not bypass the scrub) is replaced with a minted id before echo, log, and `/api/logs` storage (`src/server.ts` fetch handler), and an empty bound rid is suppressed on dependency lines (`ridField`, `src/requestctx.ts`) | Uninvestigable failures; unbounded header flooding the log; a credential echoed as/logged under the rid; `rid:""` noise hiding the pivot; a journal storm hidden behind a scrape storm | `src/log.ts`, `src/requestctx.ts`, `src/registry.ts`, `src/server.ts`, `src/copies.ts` |
| Request-scoped ALS binding (`enterRequest`/`runInRequest`, `src/log.ts`): dependency failure lines (`sshProbe`, `sortieJSON`, launch copies) carry the response rid, a throwing telemetry-history observer is isolated and logged (`telemetry history observe failed`, `src/collector.ts`) instead of escaping into the stream, a failed provisioning copy names its redacted cause (`provisioning copy failed`, `src/provisioning.ts`), failed optional Nomad status reads log before degrading (`nomad optional read failed`, `src/nomad.ts`, `src/server.ts`), failed Nomad actions log `nomad request failed` with the redacted `cause` (`src/server.ts`, `src/nomad.ts`), failed artifact probes log `artifact probe failed`/`artifact response invalid` with the redacted cause instead of a bare browser 502 (`src/artifacts.ts`, `src/server.ts`), live-socket terminal read failures log `terminal pipe read failed` while the pre-spawn and post-accept reads keep their distinct swallow/named labels (`src/server.ts`), finished local calls land on the serving Registry, a refused managed `sortie nomad start` logs its kind/exitCode/message (`sortie command failed`, `src/server.ts`), a running Paseo probe answering unparseably logs its exit code and output tail (`src/server.ts`), a Paseo agents response that fails to parse logs `paseo agents unparseable` with rid/id and exit code (`src/server.ts`), an OTLP batch that drops spans logs `OTLP spans dropped` with cumulative accepted/dropped/deduped counts (`src/server.ts`), a response-compression fault logs its route before identity fallback (`src/server.ts`), a failed telemetry-stream resume names its cause before the stream is killed (`telemetry stream resume failed`, `src/collector.ts`), a launch-budget count failure names its cause (`launch budget count failed`, `src/launch-budget.ts`), a settled launch-budget/provisioning job whose worker is missing logs instead of discarding unnamed (`src/launch-budget.ts`, `src/provisioning.ts`), profile save/delete durability failures log their cause (`profile trash move failed, delete refused`, `profile trash prune failed`, `src/profiles.ts`), and a refused login logs rid and reason only (`throttled`/`malformed body`/`bad token`/`query token`), never the presented value | A 502 whose cause cannot be found in the log; one request failure attributed to another; a token-guessing burst invisible to the operator | `src/log.ts`, `src/registry.ts`, `src/server.ts`, `src/sortie.ts`, `src/copies.ts`, `src/nomad.ts`, `src/artifacts.ts` |
| noVNC path allowlist, cookie required | Serving arbitrary package files | `src/desktop.ts`, `src/server.ts` |
| `denied()` logs every fall-through, debug-page, asset, and WebSocket refusal (and bad-Host `/login`, bad-Origin `POST /login`, bad-Host `/metrics`+`/healthz`) as `request denied` with rid, bounded route (`routeOf`), and reason — except one refusal that logs no such line: a malformed request target `new URL` rejects (bare 421, boundary 1); the OTLP route's bad-Host/bearer refusals log `request denied` with reason `bad host`/`bad OTLP bearer` beside their tracked access line; authenticated terminal/desktop/stats stream refusals and spawn/read/send failures log with rid plus id/kind/outcome, failed Nomad/artifact/terminal causes log as in the ALS row above, and every skipped custom profile logs `custom profile skipped: …` with rid and file (browser-side visible failures in `web/resources.ts`/`web/profile-views.ts`/`web/paseo.ts` surface via `console.warn`, not the server log) | A refused or skipped request, stream, or profile file leaving no pivot to investigate from | `src/server.ts`, `src/route.ts`, `src/profiles.ts`, `src/nomad.ts`, `src/artifacts.ts`, `web/resources.ts`, `web/profile-views.ts`, `web/paseo.ts` |
| `sshProbe` semaphore (16 running, ≤512 waiting, refused past that), per-call text/log work capped at its byte/walk bound (`src/text.ts` capped walks stop at the cap; `LogSearch` folds at append per field, `src/log-search.ts`; `listProfiles` on the 16-wide `bounded()` pool, `src/profiles.ts`), OTLP ingest walk capped per request (64 resource / 64 scope / 1,024 spans, `src/agent-telemetry.ts`), journal/scrape caches and token readings hard-capped at `MAX_FLEET_IDS` (512; oldest settled/stale evicted, never an in-flight entry duplicated by expiry) plus the `ls` cache, provisioning ≤20 copies per submission, four concurrent local processes across both launch transports, and 80 queued copies, metrics page ≤2 MiB with 5 s curl and `--max-filesize` (wget fallback leg on curl-less musl machines: one fetch to a temp file, same cap, no truncation); Nomad reads cancel the response body stream on a read error or timeout abort before rethrowing so a failed reply cannot pin its socket (`src/nomad.ts`) | SSH fan-out amplification; unbounded one-shot cache/readings growth for the server's life; a wedged Nomad reader holding its socket | `src/server.ts`, `src/copies.ts`, `src/metrics.ts`, `src/nomad.ts` |
| Metrics parser drops invalid lines, escapes labels, renames collisions, and drops a sample whose `exported_*` rename collides with an existing label (either order) | One machine poisoning the fleet page | `src/metrics.ts` (`addPage`) |
| Negative/torn/overflowing telemetry readings rejected per field (CPU, `ctxt`, OOM, uptime/load, counts, net/disk/fs, TCP retransmits; torn netdev rows skipped and `pids`-walk lines cut mid-fields dropped, a cut exactly at rss keeping an empty `comm`; over-range meminfo/TCP counts and sums/products past the float range read as missing, percentages saturate; out-of-range pids (2..`PID_MAX`, `src/session.ts`), torn rows cut before field 20, and rows whose `started` is not a non-negative safe integer dropped; negative `df` sizes/used-past-size skipped whole; fractional counts, over-full filesystems and per-process CPU past 100% per core read as missing or capped); mid-line `@@end` is data, not framing | A hostile workload fabricating plausible counters, zero rates, or early frame ends | `src/stats.ts` (`parseSample`, `cpuTimes`, `busiest`), `src/frames.ts` (`splitFrames`) |
| Credential-flag and bare-prefix redaction (quoted values, URL passwords, `curl -u` passwords, and nameless `ghp_`/`sk-`/`AKIA`-shaped tokens included, hint-gated with bounded name runs) in all displayed probe lines, probe/component/journal/scrape/kill error tails, the `sortieJSON` error envelope (`fromSortie`) and its success payloads, doctor reports, launch-copy results, structured log string fields and error messages (no `stack` field logged or served), and fleet-page label values and HELP text (T9) | Secret display | `src/redact.ts`, `src/probes.ts`, `src/server.ts`, `src/sortie.ts`, `src/copies.ts`, `src/log.ts`, `src/metrics.ts` |
| `textContent` rendering for sampled/probe text; `insertAdjacentHTML` only with fixed bundled markup constants (no remote interpolation); presets re-validated from `localStorage` | XSS from remote strings and stored JSON | `web/`, `web/presets.ts` |
| Config validated at startup (ports, ranges, absolute paths, trim/empty handling, whitespace-free sortie name, unknown `SORTIE_MANAGER_*` keys rejected in any case/padding spelling (folded the same way terminal (`sessionEnv`) and non-terminal (`childEnv`) children are stripped — one fold, both strips, `src/childenv.ts`; folded the same way `childEnv`/`sessionEnv` strip every spawn child, `src/childenv.ts`), no manager var (session-token bearer included, every folded spelling) reaches any non-terminal child (`sortieJSON`, `sshProbe`, collector, Paseo, desktop) because each of those spawns passes `childEnv(process.env)` at spawn, profiles dir naming an existing non-directory rejected, `XDG_CONFIG_HOME`/`HOME` validated only when the default profiles dir uses them); invalid values abort, effective values (incl. launch limits, history/Nomad state, OTLP on/off; no token values) logged on `ready` (`readyFields`); a taken port names itself; SIGTERM/SIGINT stops collectors and the listener instead of orphaning detached streaming groups; telemetry stall bound derives from the configured interval so a 60 s interval cannot race its own watchdog | Environment accidents, stray `.env` files | `src/config.ts`, `src/server.ts` `main` |
| Exact-pinned dependencies and lockfile, registry pinned in-tree, no implicit lifecycle-script trust, audit in the check gate (explicit `--registry`); the browser harness resolves hermetically (`uv 0.13.15 run --no-project --no-sources --no-config --no-managed-python --python-preference only-system --default-index=https://pypi.org/simple`, Makefile `test-browser`) so ambient uv config/index, a floating uv version, or a downloaded managed interpreter cannot redirect the Playwright pin (version-only, no committed hash — not byte-reproducible) | Supply-chain drift, registry redirection, install-time code execution, known-vulnerable tarballs, ambient-resolve redirection of the test harness | `package.json`, `bun.lock`, `bunfig.toml`; pinned in `tests/release.test.ts`; `Makefile`, `tests/browser/run.py` |
| CI pins both runner releases (`ubuntu-24.04`, `macos-26`, not the floating `-latest` labels that move OS majors under the gate without a commit here), shellcheck 0.10.0 as one sha256-pinned tarball on both legs (the noble apt pin `0.10.0-2` vanished when its pocket rotated, so `ubuntu-24.04` pins the release the pin can break under; the Homebrew install floated, so the legs linted different versions; and `macos-latest` moved OS majors 15 to 26 without a commit here; the tarball pairing is fail-closed on OS+arch, so an unknown arch fails the fetch instead of taking the other leg's binary), `permissions: contents: read` with `persist-credentials: false` and full-history checkout (`fetch-depth: 0`, or the `git log`/`git tag` release tests silently skip in CI), 15 min job timeout, per-ref concurrency cancel (never cancels a release-tag run), lockfile-pinned Biome, every action pinned to a full commit SHA, bun cache scoped by OS+arch+lockfile | Runner rollover breaking the gate; apt-pocket rotation breaking the shellcheck install; legs linting different shellcheck versions; checkout token inherited by steps running downloaded third-party code; wedged job at the 6 h default; superseded pushes racing; a cancelled tag run silently dropping the release gate; the changelog-touch rule never enforced in CI; CI/local validation drift; cross-arch cache poisoning | `.github/workflows/ci.yml`, `Makefile`; pinned in `tests/release.test.ts` |
| CSP (`default-src 'none'`, `script-src 'self'`, `img-src 'self' blob: data:` for the desktop screenshot download, `worker-src 'self' blob:`, `base-uri 'none'`, `form-action 'self'`, no `unsafe-inline`/`unsafe-eval` on documents/API/assets; loopback-only `connect-src` `ws://127.0.0.1:<port>`/`ws://[::1]:<port>`/`ws://localhost:<port>` at this server's bound port only (7777 by default)), `nosniff`, `x-frame-options: DENY`, `referrer-policy: no-referrer`, `cross-origin-opener-policy: same-origin`, denying `permissions-policy` (camera/microphone/geolocation/payment/usb/serial/bluetooth/sensors/`interest-cohort` all `()`) — the bare `GET /login` page is the one exception (`script-src 'unsafe-inline'` for its fragment script, `loginHeaders(port)`) | Clickjacking, MIME sniffing, script-injection narrowing, socket exfiltration to arbitrary hosts | `cspFor(port)`/`securityHeaders(port)`/`loginHeaders(port)` in `src/server.ts`; document policy pinned in `tests/server.test.ts` |
| Structured stderr log per `/api`+`/metrics`+`/healthz` request (rid, route shape, status, duration; error rows carry the redacted message only, no `stack`); `x-request-id` on tracked replies; elapsed reads (cache lifetimes, token rates, probe/HTTP durations, uptime) take the monotonic injected clock (`monoClock`, `src/clock.ts` leaf) so a wall step cannot stretch/void a TTL, log stamps take `wallClock` (`src/clock.ts`) | Repudiation partially; incident pivot; a wall-clock step voiding or stretching a cache/rate window | `src/log.ts`, fetch wrapper in `src/server.ts`, `src/clock.ts` (`wallClock`/`monoClock` over structural `{now?}`, value-imported by `src/sortie.ts`/`src/collector.ts`/`src/copies.ts` without the `config.ts` load chain) |
| Optional `Idempotency-Key` on REST launch, release, Nomad run/stop and component update (payload-hash mismatch → 409; a settled failure -- including a Nomad reply that accepted nothing -- frees its key, so the held-key retry re-runs instead of replaying the failure); the page holds one key per submit across retries | Duplicate launches/releases and duplicate Nomad registrations/stops on retry | `src/idempotency.ts`, `src/server.ts` launch/release/Nomad routes, `web/app.ts`, `web/nomad.ts` |
| Bounded spawns: `GROUP_SPAWN` + `collectOutput` drains past cap, kills process group on timeout (probe 60 s/8 MiB, `sortieJSON` 10 min/16 MiB); `sortieJSON` also refuses a document nested past `MAX_JSON_DEPTH` (1000, `src/sortie.ts`) as a protocol error, and the JSON tree cleaners (`mapJsonStrings` in `src/redact.ts`) walk iteratively, so a deeply nested answer cannot overflow the stack or fail `Response.json` stringification; every non-terminal spawn passes `childEnv` (folded `SORTIE_MANAGER_*`/`XDG_CONFIG_HOME` strip, `src/childenv.ts`) and terminals `sessionEnv` (same strip plus `TERM`), so no manager credential rides into a `sortie`/ssh child env and the exact-spelling delete in `startServer` is defence in depth only | Flooding/wedged machine holding server; a bearer/token read from a child env or `/proc/<pid>/environ` | `src/spawn.ts`, `src/server.ts`, `src/sortie.ts`, `src/redact.ts`, `src/config.ts`, `src/collector.ts`, `src/paseo.ts` |

Gaps with no mitigation: T1 (token lifetime/exposure to same-UID readers; guessing throttled at sign-in, see section 5), T4 (authenticated-action quotas; sign-in throttled, actions not; the optional launch budgets in §8 bound local saved sessions/TTL only when configured),
T5 (queue bounds beyond per-call timeouts/caps and the 256 streaming-spawn cap), T11 residual (actor
attribution, log rotation, attributable audit of acting intent). T12 is mitigated except HSTS (n/a on loopback HTTP). Single
point of failure: the session token carries T2, T4, and T10 at once; T8 is
mitigated for preview sockets by `viewOnlyFilter`.

## 6. Abuse cases (hostile token holder)

Documented from code paths only; the token holder is the operator, so these
bound impact, not intent.

- **Unbounded spend**: repeat `POST /api/launch` with `count: 20`, or open
  `/ws/launch` repeatedly. The manager caps concurrent provisioning, queued copies and local provisioning runtime; no cumulative quota
  (`src/copies.ts`, `src/server.ts`). When the optional `SORTIE_MANAGER_MAX_MACHINES` budget is set, admission
  stops at that many saved local sessions plus pending reservations (fail-closed
  on a failed count, `src/launch-budget.ts`); it does not cap cumulative spend
  or launches made outside this process (§8). Idempotency keys do not change this:
  `Idempotency-Key` dedup (`src/idempotency.ts`, T4b) only stops a retry that
  reuses one valid key with the same payload; a caller minting a fresh key
  per request—or no key—provisions every time; keys only stop one logical
  operation running twice, not a deliberate repeat.
- **Fleet destruction**: `release` (with `force`), `prune`, and `kill` on
  arbitrary pids. Bulk release appears when machines are selected. Changing
  profile views clears the selection. The k0s diagram is a static lab reference.
  Observed peer paths come from the selected worker’s existing read-only probe.
  The resource dialog samples the filtered list using the existing telemetry streams.
  Confirm dialogs are client-side (`web/app.ts` `ask()`); direct API calls skip them because the
  server has no confirm step.
- **Resource exhaustion**: open `/ws/stats` for hundreds of ids (one SSH
  process each), many `/ws/term` shells, or repeated `/api/gauntlet?ids=`
  just inside the 45 s cache window (`src/server.ts`).
- **Data scraping**: `GET /api/profiles` returns all script bodies; session
  passthrough reveals every machine's repo, host, and checkout (`src/server.ts`).
- **Input to "view-only" desktops**: a full `/ws/desktop` socket (no `viewOnly=1`)
  passes RFB input by design; a `viewOnly=1` preview socket drops it server-side (T8).
- **Unauthenticated local scrape**: `GET /metrics` without the cookie needs
  no login and triggers no SSH; it returns only this process's series. The
  fleet fan-out (one per 10 s scrape cache, plus one `sortie ls` per 15 s)
  requires the cookie (`src/server.ts`).
- **Login-throttle lockout**: any local process can spend the refused-login
  budget (10 per 60 s, `src/server.ts` `LOGIN_MAX_FAILURES`) and lock the
  operator's own fragment login out until the window slides past; the token
  itself still works after, and every refusal logs `login refused` with rid and
  reason only (`throttled`/`malformed body`/`bad token`/`query token`), never the
  presented value.

## 7. Documentation claims checked

- `README.md`: "binds only 127.0.0.1 and rejects other Host and Origin
  headers" — corrected: Origin is checked for writes and WebSockets, per
  `AGENTS.md` and `denied()` in `src/server.ts`.
- `README.md` / `docs/features.md`: desktop thumbnails described as
  "view-only" — now enforced server-side via `viewOnly=1` (T8); a plain
  `/ws/desktop` socket remains full-input by design.
- `AGENTS.md`: "checks Host, Origin (for writes and WebSockets) and the
  session cookie on every `/api` and `/ws` route; `/metrics` without the
  cookie checks Host only and serves this process's own series" — verified
  against `src/server.ts`, with one addition: `/login` does not require the
  cookie, and the `/metrics` fleet page does.
- `SECURITY.md` states only what the code does, names no disclosure address
  (none is published in this repo), and points here for the model. Reconciled
  in this pass: security headers are present (T12), HTTP requests *are*
  logged with `x-request-id` (T11), "no audit log" in `SECURITY.md` now
  reads as the narrower acting-intent gap, and the redaction claim names
  the error envelope, log fields and fleet-page labels it now covers
  (T9) instead of probe lines alone. The header bullet's Origin reference
  pointed at T2; the check itself is T1/boundary 1, so it now reads so.
- Response path: no intake automation exists (`SECURITY.md`); the same
  `x-request-id` pivots a `/metrics` anomaly, an access/error log line, and a
  sortie failure (`src/log.ts`). Stream refusals, spawns and ends and denied
  requests now log with rid plus id/kind/outcome or route/reason (`src/server.ts`);
  WebSocket *opens* and acting-route *intent* (which machine, pid, launch spec)
  remain unlogged (T11).
- Component updates are described in `src/components.ts` (`componentsScript`)
  as checksum-verified and atomic; that verification lives in
  gauntlet/microagent, not in this repo, and is not re-checked here.
- This model's earlier passes claimed: no security headers anywhere (T12 —
  contradicted by `securityHeaders` in `src/server.ts`), audit limited to
  startup/500 console lines (T11 — superseded by `src/log.ts`), and
  redaction limited to probe `processes` (T9 — widened to every displayed
  probe line plus error tails). All three corrected above; none left as a
  mitigation claim.
- This pass corrected, against the code: the unbounded `sshProbe` queue and
  telemetry buffer (§4/T5 - now bounded and capped), view-only holds as
  uncapped (T8 - now trimmed to `VIEW_ONLY_MAX_MESSAGE_BYTES`), redaction as
  unquoted-only (T9 - quoted values now masked), the Tailscale probe as
  unqualified `ps` trust (T7/boundary 4 - absolute path, ownership, plain
  socket), and log coverage as access-only (T11/section 5 - launch-copy
  failures and per-kind ssh series now logged/counted).
- This pass corrected, against the code: the login entry point as a query
  token that sets the cookie (now fragment-only: `GET /login?t=` is refused
  401 even when correct, and only the fragment `POST` sets the cookie --
  section 1, boundary 1, T1; `src/server.ts`, `tests/server.test.ts`), the login
  page as carrying the strict CSP (the bare `GET /login` page alone carries
  the relaxed `loginHeaders` with `script-src 'unsafe-inline'` -- T12,
  section 5), and "no CI configuration exists" (`.github/workflows/ci.yml`
  runs the same `check`/`validate` gate on Ubuntu + macOS with
  `contents: read`, pinned Bun/shellcheck/Biome, pinned `ubuntu-24.04`
  runner and pinned `macos-26` runner, and SHA-pinned actions
  -- boundary 5). The strict CSP also scopes `connect-src` to loopback
  `ws://` hosts at the bound port, not bare `ws:`/`wss:` and not a second hardcoded default port (`securityHeaders(port)`, `src/server.ts`). Its
  `img-src 'self' blob: data:` (desktop screenshot download) is likewise
  part of the document policy (T12, section 5).
- This pass corrected, against the code: the document CSP `connect-src` hardcoded the default port 7777 (`ws://127.0.0.1:7777` etc.), so every WebSocket was blocked on a server run on any other port while the socket to this server's own port stayed privileged only by accident of the default. The policy is now built per-server from `cfg.port` (`securityHeaders(port)`, `loginHeaders`, `replyHelpers` in `src/server.ts`): loopback socket hosts at the bound port only — never a wildcard, never a second default port. The bound-port socket grant does not widen the trust boundary: WS upgrades still require cookie + Host + Origin (`denied()`), and the API already accepts any fetch with a session cookie and a loopback Host from any local process. The test that pinned `:7777` now pins the bound port (`tests/server.test.ts`). This pass also removed a duplicate `metrics` field declaration added at HEAD that broke `tsc` (`src/collector.ts`); the remaining optional declaration and constructor seam are unchanged. No mitigation claim was contradicted beyond the stale `:7777` socket list and the stale `SECURITY_HEADERS`/`CSP`/`LOGIN_HEADERS` constant names, now `securityHeaders`/`loginHeaders`.
- This pass corrected, against the code: redaction as probe/component-only
  (T9, section 4, section 5 -- now also journal/scrape/kill error tails,
  `sortieJSON` browser error messages, log fields, and metrics labels;
  reachable `sortieJSON` stdout passthrough payloads remain unredacted),
  telemetry counters as merely finite-coerced (T3 -- negative uptime/load/OOM
  and psi `avg10` over 100 now read as missing `null`, `src/stats.ts`), and
  the journal `started` stamp as the raw remote string (now the trimmed
  stamp `parseInstantMs` accepted, `src/gauntlet.ts`). No mitigation claim
  was contradicted; these widen or narrow existing ones.
- This pass corrected, against the code: "no rate limiting" as unqualified
  (T4, section 5, `SECURITY.md` -- refused `POST /login` sign-ins are
  throttled to 10 per 60 s, claimed before the body read so concurrent
  guesses cannot slip past, `src/server.ts` `LOGIN_MAX_FAILURES`/
  `LOGIN_WINDOW_MS`; authenticated actions stay unthrottled, T4 unchanged),
  T3's residual negative-counter claim as covering `ctxt`/`mem`/`net`/`disk`/
  `tcp`/`fs` (negative CPU/`ctxt`/OOM/net/disk/fs/TCP-retransmit readings, torn
  netdev lines and out-of-range pids now read as missing or are dropped,
  meminfo/sockstat are digit-only by regex, and a mid-line `@@end` is data not
  framing -- `src/stats.ts` `parseSample`/`cpuTimes`, `src/frames.ts`; the
  residual is now narrowed to the `pids` walk only),
  T9's redaction scope (nameless bare credential prefixes now masked,
  `SECRET_BARE`/`REDACT_HINT` in `src/redact.ts`, fuzz-pinned in
  `tests/fuzz-redact.test.ts`),
  the view-only hold cap (4096 bytes, not a round 4 KiB --
  `VIEW_ONLY_MAX_MESSAGE_BYTES` in `src/desktop.ts`),
  the splice inventory as `SESSION_ID`-only (T7, boundary 3, section 5 -- now
  also integer `pid`+`started` (`src/server.ts`), `COMMIT_ID`
  (`src/launch.ts`), positive-integer `intervalS` (`src/stats.ts`/`src/config.ts`),
  and the regex-validated Tailscale `sock` (`src/probes.ts`)), and the stale
  `SECURITY_HEADERS`/`LOGIN_HEADERS` constant names (now `cspFor(port)`/
  `securityHeaders(port)`/`loginHeaders(port)` functions in `src/server.ts`,
  re-scoped to the bound port). The `192-bit token` comment in `src/server.ts`
  also corrected to 256-bit (`TOKEN_BYTES = 32`). It also recorded mitigations
  that shipped without a model row: last-match cookie reading against planted
  cookies (`cookieOf`, `src/server.ts`), deny-by-default `denied()` at the
  unmatched-path fall-through (§5), and the 30 s keepOnClose orphan reap (§5)
  — a mitigation recorded without a new threat row.
- This pass reconciled the model to HEAD after 0.10.0 (the `ea36cb0`/`1c7bc09`/`cfcbeaa`/`bf4f517`/`938d8fb` commits): the optional launch budgets (`SORTIE_MANAGER_MAX_MACHINES`/`SORTIE_MANAGER_MAX_TTL_SECONDS`, `src/config.ts` `KNOWN_KEYS`/`launchLimits`, `src/launch-budget.ts`, `reserveLaunch` in `src/server.ts`, `workloadTTL` in `src/launch.ts`) now appear in §1 inputs, T4, §5 gaps, §6 and §8 — T4 stated no cumulative quota with no mention of the configured saved-session/TTL caps, which understate the control when set and overstate it when unset (§8 now scopes both); the builder invariants (`termArgv` SESSION_ID gate for every kind, `detachedArgv` empty-argv refusal, `launchCopies` count re-check, `src/launch.ts`/`src/copies.ts`) now appear in T7 and §5, where the routes alone were credited; `Cross-Origin-Opener-Policy: same-origin` and the denying `Permissions-Policy` in `securityHeaders(port)`/`loginHeaders(port)` (`src/server.ts`, already claimed in `SECURITY.md`) now appear in T12 and §5, and `/metrics` is described as carrying denying `Permissions-Policy` without CSP/COOP rather than only the last three headers; the desktop-stall control is credited to `src/desktopws.ts` (`wsDesktopSend`/`DESKTOP_STALL_MS`), not `src/server.ts`; dropped-error surfacing (isolated/logged telemetry-history observer, named provisioning-copy cause, logged optional Nomad reads — `src/collector.ts`, `src/provisioning.ts`, `src/nomad.ts`) is recorded in §5; and the single-listener statement is qualified for the optional managed Nomad server (§8). `SECURITY.md` was reconciled to match (same header list, desktop module, limiter exception, listener qualification). No mitigation claim was contradicted beyond these stale omissions and locations; no new threat rows.
- This pass corrected, against the code: T3's residual as covering `started`
  (a row whose `started` is not a non-negative safe integer is now dropped at
  parse, and fractional/negative count/size readings and per-process CPU past
  100% per core read as missing or are capped, `src/stats.ts`), "login refused
  rid-only" in boundary 1, §5, §6, and `SECURITY.md` (refusals now log rid plus
  reason, successes log `login accepted`, `src/server.ts`), and stream/denial
  logging as absent (every `denied()` refusal now logs rid/route/reason, stream
  refusals and failures log rid plus id/kind/outcome, and every skipped custom
  profile logs its reason, `src/server.ts`, `src/profiles.ts`). It also recorded
  mitigations shipped without a model row: terminal-send pause on a full send
  buffer (§5/T5) and the pinned `sourcemap: "none"` page build (boundary 5, §5).
- This pass reconciled the model to HEAD through `86f0de5`: the OTLP-token scrub is now credited to every `startServer` (plus `main`), not `main` alone (§2, `src/server.ts`); the `x-request-id` credential guard (supplied rid containing either credential as a substring — padded `x<token>` included — replaced with a minted id) and the empty-rid suppression (`ridField`, `src/requestctx.ts`) are recorded in §5; `artifacts` is its own SSH-probe kind (`src/registry.ts`, T11/§5); the launch-budget count-failure cause (`launch budget count failed`, `src/launch-budget.ts`) is recorded in §5; the journal/scrape caches and token readings are hard-capped at `MAX_FLEET_IDS` 512 (§1/T5/§5, `src/server.ts`); profile trash/prune/durability failures and Nomad body-cancel on read error/abort are recorded in §5 (`src/profiles.ts`, `src/nomad.ts`); the reachable `--backup-history` CLI (exit 1/2, no serve/spawn) is an entry point in §1; and the closed error-path pivots (`sortie command failed`, `telemetry stream resume failed`, compression-failure route, unparseable Paseo probe) are recorded in §5. `SECURITY.md` needed no correction that pass: it already scopes its log claim to request/route/status/duration and names no scrub locus or probe-kind list to contradict. No new threat rows; no app code changed that pass.
- This pass reconciled the model to HEAD through `5c61e13` (`445f7b2`..`5c61e13`): the OTLP scrub locus corrected — `childEnv` on every non-terminal spawn and `sessionEnv` on terminals are the mechanism (`src/childenv.ts`, `src/server.ts`, `src/sortie.ts`, `src/collector.ts`, `src/paseo.ts`; boundary 2, secrets flow, §5), the exact-spelling parent-env delete defence-in-depth only; OTLP per-request walk caps (64/64/1,024, excess dropped, T5/§8, `src/agent-telemetry.ts`); negative `df` sizes and non-finite Nomad indexes read as missing and torn `top` pid rows dropped (T3/§5, `src/stats.ts`, `src/nomad.ts`); profile-delete refusal on trash-move failure (T10/§5, `src/profiles.ts`); preset export/import through the same `parsePresets` gate with corrupt backups refused (§1, `web/presets.ts`); rejected streaming `exited` settling into logged exit cleanup plus named launch-budget/provisioning failures (T5/§5/T11, `src/collector.ts`, `src/server.ts`, `src/paseo.ts`, `src/launch-budget.ts`, `src/provisioning.ts`); named CLI usage lines and clean sbom exit 1 (§1 CLI, `src/server.ts`, `scripts/sbom.ts`); hermetic `uv` browser-harness resolve (boundary 5, `Makefile`, `tests/browser/run.py`). `SECURITY.md` corrected this pass (spawn-env strip named, negative-`df` guard stated). No new threat rows.
- This pass reconciled the model to HEAD through `b641837`: the `x-request-id` guard now matches either credential as a substring for both (a padded session token `x<token>` previously bypassed the exact-match check and was echoed and stored raw in the log ring, `src/server.ts` fetch handler, `tests/server.test.ts`); `paseo` is its own bounded SSH-probe kind and `port` its own sortie-command kind, and a flagged launch (`--backend=…` before `run`/`up`) counts under its command via the first non-flag argv element (`src/registry.ts`, `src/sortie.ts` `metricKind`, `src/server.ts` `readPaseo`, `src/paseo.ts`), recorded in T11/§5. `SECURITY.md` corrected: its opening claim required the session token for all of `/api/*`, contradicting the cookie-free ingest exception — `POST /api/otlp/v1/traces` checks Host and its dedicated bearer only, never the session cookie (`src/server.ts`), so the claim now names that exception. No new threat rows; documentation only.

## 8. Optional integrations and telemetry

### Nomad

Authenticated GET and same-origin POST on `/api/nomad` select a job ID from the private catalog. POST can register, update or stop that job; a POST `Idempotency-Key` deduplicates a retry of one logical submit/stop for 10 minutes (bounded ledger, key reuse with a different job/action is 409; a reply that accepted nothing frees the key so the retry re-runs), and unkeyed overlapping calls for one job/action coalesce, so a lost response or double-click cannot submit or stop twice. Reserve catalog IDs for this manager and keep the file outside writable profile directories. Catalog editors can schedule code on cluster clients after a manager restart. For unmanaged catalogs the optional inline ACL token travels over HTTP to the configured loopback port. Protect that listener from takeover and scope the token to the catalog jobs and the job, node, allocation and task-log reads the panel needs. The catalog reader refuses any top-level key outside `port`/`managed`/`token`/`jobs`/`tlsDir`/`tokenFile` — a misspelt `tlsdir`/`managd` must not silently downgrade the configured transport or mode — and refuses a catalog carrying an inline `token` unless the file is mode `0600` (no group/other bits), the same private-file bar the `tokenFile`, the TLS client key and the history DB already meet, so a world-readable `jobs.json` cannot hand the ACL token to every local user behind a working panel (`src/nomad.ts`).

Nomad calls share an eight-second deadline, reject redirects, cancel the response body stream on a read error or timeout abort before rethrowing (`src/nomad.ts`), and cap decoded JSON responses at 2 MiB. The Nomad dialog arms its poll interval and visibility listener once at mount and disarms them on close (`web/nomad.ts`), so reopening cannot stack permanent 5-second ticks. Status returns up to 32 allocations and samples their statistics with four concurrent requests. A worker's Nomad metadata supplies a session hint, checked against the Nomad sessions in the fleet. Log reads require an allocation and task on the catalog job, allow stdout or stderr, and return up to 16 KiB without following the stream. The manager redacts recognized credential patterns and the configured ACL token before returning task output. Treat task logs as sensitive.

With `managed: true`, POST can start or reuse the local server through the fixed `sortie nomad start` command and the normal bounded Sortie subprocess. Status and log reads leave the server asleep. Managed mode requires port 4646 and rejects inline tokens. With `tlsDir`, the manager pins the server certificate and presents a client certificate. Only this mode accepts a scoped ACL token via `tokenFile`. Keep the client key and token private and restart the manager after rotation. See [Nomad setup](nomad.md). Use a single-user host and restrict plaintext Nomad RPC to trusted workers. Anonymous Prometheus scrapes make no Nomad calls.

### Paseo

`GET /api/sessions/:id/paseo` and same-origin POST require a running Paseo session in the fleet. GET collects the daemon version and loopback agent counts in one SSH call. The remote script validates the release build and port before querying counts. Concurrent identical profile reads share an in-flight probe, and completed reads are discarded. The response omits agent records. POST accepts a local port in 1–65535. The remote port comes from a validated native Paseo process listening on remote loopback. The manager runs `sortie port` with those numeric ports and the validated session ID. The forward binds local loopback and any local process can reach the daemon through it. Use a trusted manager host.

The manager caps forwards at 16 with one per session and a 20-second startup deadline. POST start is idempotent per session+local port: a retry for the port already live (or pending) joins/replays that one forward instead of spawning a second `sortie port`, and a different port while a forward stands is refused. Same-origin DELETE stops a forward. A successful session release or graceful manager shutdown also stops it.

### Session files and terminal

`GET /api/sessions/:id/artifacts` requires the browser session cookie and an allowed Host. The validated session ID selects the SSH target. The artifact path travels as data on stdin, and the remote reader uses directory-relative opens with `O_NOFOLLOW` for every component. It serves regular, singly linked files within the session artifacts directory. The process and output limits apply to listings, redacted text previews and downloads. Downloads carry raw bytes as uncached octet-stream attachments.

The session shell uses the existing authenticated, same-origin terminal WebSocket. The server constructs the command from the validated session ID and starts the login shell in that session directory. The terminal grants the normal remote account's shell access.

### Provisioning

Attached WebSocket launches and detached REST jobs share four manager-wide provisioning slots. A detached submission can contain up to 20 copies. The manager caps waiting copies at 80 and tracks at most 64 jobs, with finished jobs eligible for eviction after 30 minutes. Queue wait and detached execution each have a ten-minute deadline. Cancellation applies to waiting copies. A local timeout or shutdown can leave a machine already created remotely. Idempotency and queue state are process-local.

### OTLP and machine telemetry

`POST /api/otlp/v1/traces` requires an enabled ingest-only bearer secret and a permitted Host. The bearer cannot authorize cockpit reads or controls. Any ingest credential holder can fabricate review counts for any session. The manager accepts decoded JSON bodies up to 512 KiB and retains validated session and span IDs, span classifications and receipt times, up to 8,192 spans for a 30-minute counting window. Per request it walks at most 64 resource spans, 64 scope spans per resource and 1,024 spans; spans past the span cap count as dropped (`sortie_manager_otlp_spans_total{outcome="dropped"}`), so a 512 KiB body of tiny spans cannot flood the store or evict legitimate spans within one request (`src/agent-telemetry.ts`). The Gauntlet endpoint returns counts. The ingestion route has a fixed request-metric and log label without payload values.

Log search retains the latest 1,024 redacted request records in manager memory. Timeline reads use a validated ID with the fixed local `sortie history` command. Both reads require the browser session.

Authenticated `/metrics` adds fleet IDs, backends, profiles and states. Operator-supplied session names and labels remain in the authenticated fleet UI. Cookie-free metrics expose process and request series.

Machine samples travel over the authenticated stats socket. The Linux collector bounds the optional NVIDIA query with a one-second timeout and treats missing or out-of-range utilization as missing. The browser keeps up to 150 chart slots per machine for the last 32 viewed machines in tab memory. Bulk actions retain the same authorization and release idempotency checks. Cancel stops dispatching queued actions, and retry reuses the release key for that target.

## Provisioning queue

The authenticated provisioning API uses the existing Host, Origin and cookie checks. It takes validated launch specs, caps the wait and local process runtime at 10 minutes each, and holds up to 64 tracked jobs. Cancellation removes queued copies. A running provisioning process can still create a machine. A timeout or shutdown kills the local process group, so any remote side effect must be checked in the fleet. The resource overview reuses authenticated stats streams with at most eight concurrent probes per open dialog. Browser fleet presets store launch form choices and local paths for the current origin.

Metric history opens an explicitly configured, private user-owned SQLite file in WAL mode with `synchronous = FULL` (`src/history.ts`), so committed samples survive a crash. Open verifies b-tree structure (`PRAGMA quick_check` at open) and refuses a corrupt file rather than serving from it. Keep its parent directory private for the `-wal`/`-shm` sidecars; a lone `.db` file copy while running is stale, so snapshots go through `MetricHistory.backup()` (`0600`, refuse-overwrite, `quick_check`-verified on the written bytes, file + parent dir fsynced, partial destination unlinked on failure so a torn copy cannot masquerade as a snapshot). The manager can collect history for up to 16 configured sessions with no browser subscriber, records one point per 15-second slot, and prunes samples and alerts older than seven days during use. Workload names and incident details are redacted and bounded, and the store omits process arguments and environment values. History queries require the browser cookie. Cookie-free metrics leave history untouched. No backup runs automatically; an operator snapshots offline with `bun src/server.ts --backup-history <dest>` (refuse-overwrite, fsynced) and copies off-host ([recovery](recovery.md), §8).

## Local launch budgets

When configured (`SORTIE_MANAGER_MAX_MACHINES`, 1..10000; `SORTIE_MANAGER_MAX_TTL_SECONDS`, 1..2592000, `src/config.ts`), the manager serializes admission (`LocalLaunchBudget.reserve`, `src/launch-budget.ts`, at most 16 waiting checks) and counts saved local sortie sessions plus pending reservations before it launches through REST or WebSocket (`reserveLaunch` in `src/server.ts`, applied to `POST /api/launch`, `POST /api/provisioning` and `/ws/launch`). A failed count closes admission (503) and logs its cause (`launch budget count failed`, `src/launch-budget.ts`); a non-count claim (0, negative, fractional, NaN, or above the cap) is refused like a full budget rather than minting headroom on release, and a non-count current count (negative, fractional, NaN/Infinity, or unsafe, from a coercing probe) fails closed with the same 503 instead of admitting past the cap (`reserve`, `src/launch-budget.ts`). A configured TTL is enforced in `launchArgv`/`workloadTTL` (`src/launch.ts`): detached submissions only, never the terminal transport, shell profile or `keep`. This protects one manager process and its local store from exceeding its configured admission budget. External launches can still change the store. A configured workload TTL rejects unsupported launch modes and uses sortie’s local supervisor for ordinary removal. The supervisor must remain operational and the backend must respond for expiry to stop the workload.

Profile dashboards reuse authenticated stats streams and profile probes for visible running sessions, up to four machines at a time. Changing scope cancels browser sampling. Only structured fields feed charts. Remote text is displayed as text.

Topology views group the existing filtered session list locally. Selecting a machine uses the same detail action as the fleet list.

Layout controls store only numerical panel sizes in browser storage. The client clamps restored sizes to the available space. Folding a pane does not stop sessions or change the selected machines.

Expanding a topology group reveals machines already in the visible fleet. It does not change the filter, bulk selection or sampling scope.

Folding a workload table cancels browser sampling for that table and prevents new scans while folded. Sorting an unchanged group reorders existing readings locally.

Workload mini charts retain up to 24 numerical averages per displayed metric in memory. Sorting and drawing use existing samples without additional requests or browser storage.

The render worker filter only hides table rows. It leaves the fleet scope, bulk selections and sample targets unchanged. Frame comparisons use numerical progress fields only.

The k0s probe pairs each displayed peer row with a category from the same structured status record. Browser filters use these categories without parsing display labels or issuing new commands.

Returning to the summary restores focus by an escaped control key. It does not activate the control or issue a machine action.
