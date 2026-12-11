# sortie-manager

Browser cockpit for sortie. Bun server (`src/`, entry `src/server.ts`) calls sortie via `sortieJSON` (`-o json`) and direct `ssh` spawns, and bundles `web/`. `CLAUDE.md` symlinks here; edit `AGENTS.md` only. Ledger: [docs/provenance.md](docs/provenance.md) (append-only).

## Security

- Binds `127.0.0.1` only (`BIND_HOST`, `src/config.ts`). Never widen.
- `denied()` (`src/server.ts`) gates `/api/*`, `/ws/*` and page assets including `/novnc/`: Host allowlist always, Origin allowlist for non-GET/HEAD `/api` and all `/ws`, session cookie always. Exceptions: `GET /login` checks Host (Origin on POST) and sets the cookie instead of requiring it; cookie-free `GET /metrics` checks Host only and serves only this process's own `sortie_manager_*` series with no SSH fan-out — keep that page to read-only self counts; the fleet page requires the cookie. Paths matching no route 404 without these checks.
- The per-start token is a bearer credential for shells on the whole fleet. Never log it, share it, or expose the port beyond loopback.
- Route or control change: update `docs/THREAT_MODEL.md` in the same change. `SECURITY.md` states only claims the code backs.
- Values spliced into remote shell commands are only `SESSION_ID` (`src/session.ts`, also guarded inside each script builder in `src/probes.ts`, `src/metrics.ts`, `src/gauntlet.ts`, `src/components.ts`), the terminal `show` commit id (`COMMIT_ID`, `src/server.ts`), and the integer `pid` (`POST .../kill`, range-checked in `src/server.ts`). Pass every other value as an argv element. The browser supplies specs and kinds only; the server builds argv (`launchArgv`, `termArgv`). Never accept browser-supplied argv.
- Every spawn uses `GROUP_SPAWN` (`src/spawn.ts`). One-shot spawns (`sortieJSON`, `sshProbe`) collect through bounded `collectOutput` (capped output, timeout kills the group); streaming spawns (collector, terminal, desktop) must cap what they buffer instead. Never spawn or buffer unbounded.

## Gates

- Before every commit: `bun run check` (tsc strict, `bun test`, `bash -n` on `scripts/demo-sortie` and `tests/fixtures/fake-sortie`, plus `shellcheck` on both when installed) and `bun run validate` (VNU on `web/index.html` + `web/style.css`, zero errors/warnings); `make verify` runs both. CI (`.github/workflows/ci.yml`) runs the same `check` and `validate` gate with shellcheck and vnu.jar installed, so a red gate blocks merge. Bun version is pinned (`.bun-version`); `make` refuses others. `validate` exits 2 when `VNU_JAR` is unset: report that instead of claiming a pass, and never weaken a gate to pass it — fix the code.
- `skipLibCheck: true` stays: lib.dom and `@webgpu/types` declare the same GPU types. Never loosen strict flags to pass typecheck.
- `tests/fixtures/fake-sortie` stands in for sortie in tests; `make demo` runs the demo fleet (`scripts/demo-sortie`).

## Layout

- `src/server.ts`: entry, auth (`/login`), REST (`/api/*`), WebSockets (`/ws/stats`, `/ws/term`, `/ws/launch`, `/ws/desktop`), `/metrics`, `/novnc/`.
- `src/config.ts`: startup config from `SORTIE_MANAGER_*` env vars.
- `src/sortie.ts`: `sortieJSON`, error-line parsing, `schema`.
- `src/session.ts`: `SESSION_ID` (sortie session-id shape); `src/frames.ts`: `@@name`/`@@end` framing (`splitFrames`, `Sections`).
- `src/stats.ts`: telemetry collector script (`collectorScript`), `/proc` parser, rates. `src/collector.ts`: persistent per-machine telemetry stream (`Collector`) shared by subscribers, running that script over one `sortie ssh` stream per watched machine. `src/components.ts`: `componentsScript` (gauntlet/microagent update check).
- `src/assets.ts`: serving built page assets (encoded cache via `assetResponse`, content negotiation, ETag, immutable caching) and cache-control constants. `src/idempotency.ts`: bounded dedup ledger (`DedupLedger`) for retried launches and component updates (`validIdempotencyKey`, `idempotencyKey`).
- `src/probes.ts`: per-profile probe scripts and cards.
- `src/gauntlet.ts`: gauntlet journal script, per-machine stats, fleet totals (served at `/api/gauntlet` by `server.ts`).
- `src/metrics.ts`: gauntlet Prometheus scrape over `sortie ssh`, fleet page merge, live token rate.
- `src/launch.ts`: launch form validation to `sortie run` (or, before 0.17, `sortie up`) argv.
- `src/copies.ts`: N detached copies of one argv, bounded concurrency (`/api/launch`).
- `src/desktop.ts`: remote command joining `sortie ssh` stdio to the machine's VNC port (`/ws/desktop`), noVNC module allowlist (`/novnc/`).
- `src/profiles.ts`: custom profile scripts (one `.sh` per profile).
- `src/log.ts`: structured stderr log lines, request-id minting, and this process's Prometheus series (`sortie_manager_http_*`, `sortie_manager_ssh_*` on `/metrics`).
- `src/text.ts`: grapheme-safe tails/heads, UTF-8 byte truncation, lone-surrogate handling; use it for any cut of remote or user text.
- `src/time.ts`: strict instant parsing (`parseInstantMs`); browser twin `web/time.ts` — `web/` never imports `src/`.
- `web/`: `app.ts` page logic, `presets.ts`, `term.ts` tab dock, `desktop.ts` noVNC view. Non-obvious: `alerts.ts` fleet-change diff/toasts/notifications/title count, `dashboard.ts` `breakdown`, `distro.ts` OS marks, `gauntlet.ts` browser copy of `src/gauntlet.ts` `RunStats`/`FleetStats` (keep in step), `viz/` (`model.ts` shared; `gpu.ts`, `potato.ts`).

## Invariants

- Missing telemetry is `null` end to end (`src/stats.ts`) and `n/a` on screen (`web/app.ts`). Never coerce missing to zero.
- A visual change lands in both renderers: `TopologyView` and `ScopeView` (`web/viz/model.ts`) implemented by `gpu.ts` and `potato.ts`.
- Remote paths follow sortie's layout under `~/.sortie/<id>/`: `run.log` and `exit-code` named in `src/probes.ts`, `bin/` in `componentsScript` (`src/components.ts`), `env` read by `src/metrics.ts` and `src/gauntlet.ts`. Grep `~/.sortie/` before assuming.
- Failed probes are answers for the caller, not cache entries: in `src/server.ts`, `journal` and `scrape` evict every failure at once instead of holding it for the TTL, `lsCached` evicts only spawn failures, and `sshProbe` never rejects. One dead machine must not poison a fleet answer.
- Per-server state lives in `startServer` (metrics `Registry`, encoded-asset cache). Do not move shared mutable state back to module scope.

## Documentation

Remove redundancy and unnecessary qualifiers. Preserve constraints, invariants, requirements, prohibitions, exceptions, paths, commands, references and decisions; keep machine-readable directives and functional code unchanged; combine rules only when meaning, scope and precedence stay exact; lose no actionable detail.
