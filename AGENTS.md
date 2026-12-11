# sortie-manager

Browser cockpit for sortie. Bun server (`src/`) over `sortie -o json`; page (`web/`) bundled by Bun's HTML import. `CLAUDE.md` symlinks here; edit `AGENTS.md` only. Ledger: [docs/provenance.md](docs/provenance.md).

## Layout

- `src/server.ts`: entry, auth, REST (`/api/*`), terminal and telemetry WebSockets (`/ws/*`).
- `src/sortie.ts`: runs `sortie -o json`, parses its error line and `schema`.
- `src/stats.ts`: telemetry collector script, `/proc` parser, rates.
- `src/probes.ts`: per-profile probe scripts and cards.
- `src/gauntlet.ts`: gauntlet run journal script, per-machine stats and fleet totals (`/api/gauntlet`).
- `src/metrics.ts`: gauntlet Prometheus scrape over `sortie ssh`, fleet page merge (`/metrics`), live token rate.
- `src/launch.ts`: launch form validation to `sortie run` (or, before 0.17, `sortie up`) argv.
- `src/copies.ts`: launch copies, one argv run N times detached with bounded concurrency (`/api/launch`).
- `src/profiles.ts`: custom profile scripts.
- `web/dashboard.ts`: start page figures (`breakdown`).
- `web/app.ts`: page logic; `web/presets.ts`: launch preset storage and validation; `web/term.ts`: terminal dock; `web/viz/`: renderers (`model.ts` shared, `gpu.ts` three.js, `potato.ts` Canvas 2D).
- `web/alerts.ts`: fleet change diff, Activity strip, toasts, notifications, title count.
- `tests/`: `bun test`; `tests/fixtures/fake-sortie` stands in for sortie.

## Gates

- `bun run check` (tsc, tests) and `bun run validate` (VNU, zero errors and warnings) before every commit.
- A new sortie call goes through `sortieJSON` or a server-built argv; the browser never supplies argv.

## Rules

- The server binds 127.0.0.1 only and checks Host, Origin (for writes and WebSockets) and the session cookie on every `/api` and `/ws` route. `/metrics` checks Host only, so Prometheus can scrape it: keep it read-only counts.
- Values spliced into a remote command are validated first (`SESSION_ID`); everything else is an argv element.
- Missing telemetry is `null` end to end and `n/a` on screen.
- Both renderers implement `TopologyView` and `ScopeView` (`web/viz/model.ts`): a visual change lands in both.
- Remote paths follow sortie's layout (`~/.sortie/<id>/run.log`, `exit-code`, `bin/`, `env`); `src/probes.ts` names them, except `env`, which `src/metrics.ts` and `src/gauntlet.ts` read.
