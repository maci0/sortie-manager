# sortie-manager

Browser cockpit for sortie. Bun server (`src/`, entry `src/server.ts`) calls sortie via `sortieJSON` (`-o json`) and direct `ssh` spawns, and bundles `web/` with `Bun.build` (entry `web/index.html`, code splitting). `CLAUDE.md` symlinks here; edit `AGENTS.md` only. Ledger: [docs/provenance.md](docs/provenance.md) (append-only).

## Security

- Binds `127.0.0.1` only (`BIND_HOST`, `src/config.ts`). Never widen.
- Every route checks `Host`; non-GET `/api` and all `/ws` also check `Origin`; the session cookie gates `/api/*`, `/ws/*` and page assets including `/novnc/`. Sole exception: cookie-free `GET /metrics` (Host check only) serves only this process's own `sortie_manager_*` series with no SSH fan-out; the fleet page requires the session cookie — keep the cookie-free page to read-only self counts.
- The per-start token is a bearer credential for shells on the whole fleet. Never log it, share it, or expose the port beyond loopback.
- Route or control change: update `docs/THREAT_MODEL.md` in the same change. `SECURITY.md` states only claims the code backs.
- Validate values spliced into remote shell commands first (`SESSION_ID` in `src/session.ts`, `COMMIT_ID` for terminal `show` mode in `src/server.ts`). Pass every other value as an argv element. The browser supplies specs and kinds only; the server builds argv (`launchArgv`, `termArgv`). Never accept browser-supplied argv.
- Every spawn uses `GROUP_SPAWN` and bounded collection from `src/spawn.ts` (`collectOutput`, `killGroup`): capped output, timeouts kill the process group. Never spawn unbounded.

## Gates

- Before every commit: `bun run check` (tsc strict, `bun test`, `bash -n` on `scripts/demo-sortie` and `tests/fixtures/fake-sortie`) and `bun run validate` (VNU on `web/index.html` + `web/style.css`, zero errors/warnings). `validate` exits 2 when `VNU_JAR` is unset: report that instead of claiming a pass, and never weaken a gate to pass it — fix the code.
- `skipLibCheck: true` stays: lib.dom and `@webgpu/types` declare the same GPU types. Never loosen strict flags to pass typecheck.
- `tests/fixtures/fake-sortie` stands in for sortie in tests; `make demo` runs the demo fleet (`scripts/demo-sortie`).

## Layout

- `src/server.ts`: entry, auth, REST (`/api/*`), WebSockets (`/ws/stats`, `/ws/term`, `/ws/launch`, `/ws/desktop`), `/metrics`, `/novnc/`.
- `src/config.ts`: startup config from `SORTIE_MANAGER_*` env vars.
- `src/sortie.ts`: `sortieJSON`, error-line parsing, `schema`.
- `src/session.ts`: `SESSION_ID` (sortie session-id shape); `src/frames.ts`: `@@name`/`@@end` framing (`splitFrames`, `Sections`).
- `src/spawn.ts`: `GROUP_SPAWN`, bounded output collection, process-group kill.
- `src/stats.ts`: telemetry collector script (`collectorScript`), `/proc` parser, rates. `src/collector.ts`: persistent per-machine telemetry stream (`Collector`) shared by subscribers, running that script over one `sortie ssh` stream per watched machine, plus `componentsScript` (gauntlet/microagent update check).
- `src/assets.ts`: serving built page assets (encoded cache via `assetResponse`, content negotiation, ETag, immutable caching) and cache-control constants. `src/idempotency.ts`: bounded dedup ledger (`DedupLedger`) for retried launches and component updates (`validIdempotencyKey`, `idempotencyKey`).
- `src/probes.ts`: per-profile probe scripts and cards.
- `src/gauntlet.ts`: gauntlet journal script, per-machine stats, fleet totals (served at `/api/gauntlet` by `server.ts`).
- `src/metrics.ts`: gauntlet Prometheus scrape over `sortie ssh`, fleet page merge, live token rate.
- `src/launch.ts`: launch form validation to `sortie run` (or, before 0.17, `sortie up`) argv.
- `src/copies.ts`: N detached copies of one argv, bounded concurrency (`/api/launch`).
- `src/desktop.ts`: remote command joining `sortie ssh` stdio to the machine's VNC port (`/ws/desktop`), noVNC module allowlist (`/novnc/`).
- `src/profiles.ts`: custom profile scripts.
- `src/log.ts`: structured stderr log lines, request-id minting, and this process's Prometheus series (`sortie_manager_http_*`, `sortie_manager_ssh_*` on `/metrics`).
- `src/text.ts`: grapheme-safe tails/heads, UTF-8 byte truncation, lone-surrogate handling; use it for any cut of remote or user text.
- `src/time.ts`: strict instant parsing (`parseInstantMs`); browser twin `web/time.ts` — `web/` never imports `src/`.
- `web/app.ts`: page logic. `web/presets.ts`: launch presets. `web/term.ts`: terminal/desktop tab dock. `web/desktop.ts`: noVNC view. `web/alerts.ts`: fleet-change diff, toasts, notifications, title count. `web/dashboard.ts`: start-page `breakdown`. `web/distro.ts`: OS marks. `web/gauntlet.ts`: `/api/gauntlet` wire shapes the page reads (browser copy of `src/gauntlet.ts` `RunStats`/`FleetStats`). `web/viz/`: `model.ts` shared, `gpu.ts` three.js, `potato.ts` Canvas 2D.

## Invariants

- Missing telemetry is `null` end to end (`src/stats.ts`) and `n/a` on screen (`web/app.ts`). Never coerce missing to zero.
- A visual change lands in both renderers: `TopologyView` and `ScopeView` (`web/viz/model.ts`) implemented by `gpu.ts` and `potato.ts`.
- Remote paths follow sortie's layout under `~/.sortie/<id>/`: `run.log` and `exit-code` named in `src/probes.ts`, `bin/` in `componentsScript` (`src/collector.ts`), `env` read by `src/metrics.ts` and `src/gauntlet.ts`. Grep `~/.sortie/` before assuming.
- Failed probes are answers for the caller, not cache entries: `journal`, `scrape` and `lsCached` in `src/server.ts` evict failures instead of holding them for the TTL, and `sshProbe` never rejects. One dead machine must not poison a fleet answer.
- Per-server state lives in `startServer` (metrics `Registry`, encoded-asset cache); the module-level `registry` export only mirrors the latest server for tests. Do not move shared mutable state back to module scope.

## Documentation

Remove redundancy and unnecessary qualifiers. Preserve constraints, invariants, requirements, prohibitions, exceptions, paths, commands, references and decisions; keep machine-readable directives and functional code unchanged; combine rules only when meaning, scope and precedence stay exact; lose no actionable detail.
