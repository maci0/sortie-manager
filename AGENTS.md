# sortie-manager

Browser cockpit for sortie. Bun server (`src/`, entry `src/server.ts`) calls sortie via `sortieJSON` (`-o json`) and direct `ssh` spawns, and bundles `web/`. `CLAUDE.md` symlinks here; edit `AGENTS.md` only. Ledger: [docs/provenance.md](docs/provenance.md) (append-only).

## Security

- Binds `127.0.0.1` only (`BIND_HOST`, `src/config.ts`). Never widen.
- `denied()` (`src/server.ts`) gates `/api/*`, `/ws/*` and page assets including `/novnc/`: Host allowlist always, Origin allowlist for non-GET/HEAD `/api` and all `/ws`, session cookie always. Exceptions: `GET /login` checks Host (Origin on POST) and sets the cookie instead of requiring it; cookie-free `GET /metrics` checks Host only and serves only this process's `Registry` (`src/registry.ts`) series with no SSH fan-out — keep that page to read-only self counts; the fleet page (`fleetMetrics`) requires the cookie. Unmatched paths 404 without these checks.
- Per-start token (`/login#<token>`): bearer credential for shells on the whole fleet. Never log it, share it, or expose the port beyond loopback.
- Route or control change: update `docs/THREAT_MODEL.md` in the same change. `SECURITY.md` states only claims the code backs.
- Remote shell splices — only these values, each guarded in its builder: `SESSION_ID` (`src/session.ts`; `probeScript`/`scriptRunLog` in `src/probes.ts`, `scrapeScript` in `src/metrics.ts`, `journalScript` in `src/gauntlet.ts`, `componentsScript` in `src/components.ts`), terminal `show` commit id (`COMMIT_ID`, `src/launch.ts`, guarded in `termArgv` there), `pid` (`POST .../kill`, integer 2..4194304 (`PID_MAX`), range-checked in `src/server.ts`). Pass every other value as an argv element. Browser supplies specs and kinds only; server builds argv (`launchArgv`, `termArgv`); never accept browser-supplied argv.
- Every spawn uses `GROUP_SPAWN` (`src/spawn.ts`). One-shot spawns (`sortieJSON`, `sshProbe`) collect through bounded `collectOutput` (capped output, timeout kills the group). Streaming spawns (collector, terminal, desktop) must cap what they buffer instead, and at most 256 may be live at once (refused past the cap, `STREAMING_MAX` in `src/server.ts`). Never spawn or buffer unbounded.

## Gates

- Before every commit: `bun run check` (tsc strict, `bun test`, `bash -n` on `scripts/demo-sortie` and `tests/fixtures/fake-sortie`, plus `shellcheck` on both when installed) and `bun run validate` (VNU on `web/index.html` + `web/style.css`, zero errors/warnings); `make verify` runs both. CI (`.github/workflows/ci.yml`) runs the same `check` and `validate` gate with shellcheck and vnu.jar installed, so a red gate blocks merge. Bun version is pinned (`.bun-version`); `make` refuses others. `validate` exits 2 when `VNU_JAR` is unset, missing, or java is absent: report that instead of claiming a pass, and never weaken a gate to pass it — fix the code.
- `skipLibCheck: true` stays: lib.dom and `@webgpu/types` declare the same GPU types. Never loosen strict flags to pass typecheck.
- `tests/fixtures/fake-sortie` stands in for sortie in tests; `make demo` runs the demo fleet (`scripts/demo-sortie`).

## Layout

- `src/server.ts`: entry, auth (`/login`), REST (`/api/*`), WebSockets (`/ws/stats`, `/ws/term`, `/ws/launch`, `/ws/desktop`), `/metrics`, `/novnc/`.
- `src/config.ts`: startup config from `SORTIE_MANAGER_*` env vars.
- `src/sortie.ts`: `sortieJSON`, error-line parsing, schema (`parseSchema`), wire types (`SortieResult`).
- `src/session.ts`: `SESSION_ID` (sortie session-id shape); `src/frames.ts`: `@@name`/`@@end` framing (`splitFrames`, `Sections`); `src/spawn.ts`: `GROUP_SPAWN`, `collectOutput`, `killGroup`, `bounded()` (shared capped-concurrency primitive).
- `src/stats.ts`: telemetry collector script (`collectorScript`), `/proc` + `df` parsing (`parseInfo`, `parseSample`, `toMetrics`), rates. `src/collector.ts`: persistent per-machine telemetry stream (`Collector`) shared by subscribers, running that script over one `sortie ssh` stream per watched machine. `src/components.ts`: `componentsScript` (gauntlet/microagent update check).
- `src/assets.ts`: serving built page assets (encoded cache via `assetResponse`, content negotiation, ETag, immutable caching for hashed chunks, revalidating cache for unhashed URLs) and cache-control constants (`IMMUTABLE_CC`, `REVALIDATE_CC`). `src/page.ts`: building the page (`buildPage`, content-hash chunk renaming, pinned fonts; `BuiltPage`). `src/idempotency.ts`: bounded dedup ledger (`DedupLedger`) for retried launches and component updates (`validIdempotencyKey`, `idempotencyKey`).
- `src/probes.ts`: per-profile probe scripts (`probeScript`) and cards (`parseProbe`).
- `src/gauntlet.ts`: gauntlet journal script (`journalScript`), per-machine stats, fleet totals (served at `GET /api/gauntlet` by `server.ts`).
- `src/metrics.ts`: gauntlet Prometheus scrape (`scrapeScript`) over `sortie ssh`, fleet page merge, live token rate (`ratePerS`).
- `src/launch.ts`: launch form validation to `sortie run` argv, or `sortie up` argv when `sortie schema` reports the pre-0.17 form; terminal argv (`termArgv`, `COMMIT_ID`).
- `src/copies.ts`: N detached copies of one argv (`POST /api/launch`), over `bounded()` from `src/spawn.ts`.
- `src/desktop.ts`: remote command joining `sortie ssh` stdio to the machine's VNC port (`/ws/desktop`), noVNC module allowlist (`NOVNC_MODULE`, `/novnc/`).
- `src/profiles.ts`: custom profile scripts (one `.sh` per profile), read/write/delete in the profiles dir.
- `src/log.ts`: structured stderr log lines, request-id minting, request-context binding. `src/route.ts`: bounded route labels (`routeOf`) for metrics/logs. `src/redact.ts`: credential-shape redaction (`redact`) for remote/log/label text — leaf module, so low-level sinks (`log.ts`, `metrics.ts`) never import the probe domain. `src/registry.ts`: this process's Prometheus series (`sortie_manager_http_*`, `sortie_manager_ssh_*`, `sortie_manager_sortie_*`, `sortie_manager_streams_*`, uptime) on `/metrics`.
- `src/text.ts`: grapheme-safe tails/heads (`tailChars`, `headChars`), line tails, UTF-8 byte truncation, lone-surrogate handling; use it for any cut of remote or user text.
- `src/time.ts`: strict instant parsing (`parseInstantMs`); browser twin `web/time.ts` (also `ServerClock`) — `web/` never imports `src/`.
- `web/`: `app.ts` page logic, `presets.ts`, `term.ts` tab dock, `desktop.ts` noVNC view. Non-obvious: `alerts.ts` fleet-change diff/toasts/notifications/title count and health `troubles`, `dashboard.ts` `breakdown`, `distro.ts` OS marks, `gauntlet.ts` browser copy of `src/gauntlet.ts` `RunStats`/`FleetStats` (keep in step), `viz/` (`model.ts` shared; `gpu.ts`, `potato.ts`).

## Invariants

- Missing telemetry is `null` end to end (`src/stats.ts`: `parseSample`/`toMetrics`) and `n/a` on screen (`web/app.ts`, `const na`). Never coerce missing to zero.
- A visual change lands in both renderers: `TopologyView` and `ScopeView` (`web/viz/model.ts`) implemented by `gpu.ts` (`createGpuTopology`/`createGpuScope`) and `potato.ts` (`PotatoTopology`/`PotatoScope`).
- Remote paths follow sortie's layout under `~/.sortie/<id>/`: `run.log` and `exit-code` in `scriptRunLog` (`src/probes.ts`), `bin/` in `componentsScript` (`src/components.ts`), `env` read by `src/metrics.ts` and `src/gauntlet.ts`. Grep `~/.sortie/` before assuming.
- Failed probes are answers for the caller, not cache entries: in `src/server.ts`, `journal` and `scrape` evict every failure at once instead of holding it for the TTL, `lsCached` evicts only spawn failures, and `sshProbe` never rejects. One dead machine must not poison a fleet answer.
- Per-server state lives in `startServer` (metrics `Registry`, encoded-asset cache, dedup ledgers, collector map). Do not move shared mutable state back to module scope.

## Documentation

Remove redundancy and unnecessary qualifiers. Preserve constraints, invariants, requirements, prohibitions, exceptions, paths, commands, references and decisions; keep machine-readable directives and functional code unchanged; combine rules only when meaning, scope and precedence stay exact; lose no actionable detail.
