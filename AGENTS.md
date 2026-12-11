# sortie-manager

Browser cockpit for sortie. The Bun server (`src/`) wraps `sortie -o json` and bundles `web/` via HTML import. `CLAUDE.md` symlinks here; edit `AGENTS.md` only. Ledger: [docs/provenance.md](docs/provenance.md).

## Layout

- `src/server.ts`: entry, auth, REST (`/api/*`), terminal and telemetry WebSockets (`/ws/*`).
- `src/config.ts`: startup config from `SORTIE_MANAGER_*` env vars.
- `src/sortie.ts`: runs `sortie -o json`, parses its error line and `schema`.
- `src/stats.ts`: telemetry collector script, `/proc` parser, rates.
- `src/probes.ts`: per-profile probe scripts and cards.
- `src/gauntlet.ts`: gauntlet run journal script, per-machine stats and fleet totals (`/api/gauntlet`).
- `src/metrics.ts`: gauntlet Prometheus scrape over `sortie ssh`, fleet page merge (`/metrics`), live token rate.
- `src/text.ts`: surrogate-pair-safe tails/heads and UTF-8 byte truncation; use it for any cut of remote or user text.
- `src/launch.ts`: launch form validation to `sortie run` (or, before 0.17, `sortie up`) argv.
- `src/copies.ts`: N detached copies of one argv with bounded concurrency (`/api/launch`).
- `src/desktop.ts`: remote command joining `sortie ssh` stdio to the machine's VNC port (`/ws/desktop`), noVNC module path (`/novnc/`).
- `src/profiles.ts`: custom profile scripts.
- `src/log.ts`: structured stderr log lines, request-id minting, and this process's Prometheus series (`sortie_manager_http_*`, `sortie_manager_ssh_*` on `/metrics`).
- `web/dashboard.ts`: start page figures (`breakdown`).
- `web/app.ts`: page logic; `web/presets.ts`: launch preset storage and validation; `web/term.ts`: dock of terminal and desktop tabs; `web/desktop.ts`: noVNC desktop view; `web/viz/`: renderers (`model.ts` shared, `gpu.ts` three.js, `potato.ts` Canvas 2D).
- `web/alerts.ts`: fleet change diff, Activity strip, toasts, notifications, title count.
- `tests/`: `bun test`; `tests/fixtures/fake-sortie` stands in for sortie.
- `docs/THREAT_MODEL.md`: living threat model (entry points, boundaries, mitigations with file references). Update it when routes or controls change; `SECURITY.md` states only claims the code backs.

## Gates

- `bun run check` (tsc strict, tests, `bash -n` on the shell scripts) and `bun run validate` (VNU, zero errors and warnings) before every commit. `skipLibCheck` stays on: lib.dom and `@webgpu/types` declare the same GPU types.
- Use `sortieJSON` or server-built argv for new sortie calls. Never accept browser-supplied argv.

## Rules

- The server binds 127.0.0.1 only and checks Host, Origin (for writes and WebSockets) and the session cookie on every `/api` and `/ws` route. `/metrics` checks Host only, so Prometheus can scrape it: keep it read-only counts.
- Validate interpolated remote command values first (`SESSION_ID`). Pass all others as argv elements.
- Missing telemetry is `null` end to end and `n/a` on screen.
- Both renderers implement `TopologyView` and `ScopeView` (`web/viz/model.ts`): a visual change lands in both.
- Remote paths follow sortie's layout (`~/.sortie/<id>/run.log`, `exit-code`, `bin/`, `env`); `src/probes.ts` names them, except `env`, which `src/metrics.ts` and `src/gauntlet.ts` read.

## Documentation

Whenever editing documentation or code comments, remove redundancy and unnecessary qualifiers. Combine overlapping rules only when meaning, intent, technical precision, scope and precedence remain exact. Prefer compact, unambiguous wording. Preserve constraints, invariants, requirements, prohibitions, exceptions, verification steps, paths, commands, references, statuses and decisions. Keep machine-readable directives and functional code unchanged. Introduce no assumptions or loss of actionable detail.
