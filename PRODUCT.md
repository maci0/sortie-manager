# Sortie Manager

<!-- impeccable:product-schema 1 -->

Sourced from `README.md`, `SECURITY.md`, `AGENTS.md`, and `docs/`. Unrecorded items are marked open.

## Platform

web

## Users

Operators managing borrowed sortie machines from a browser on the host running the manager.

Open: whether anyone beyond a single local operator is a user.

## Product Purpose

Manage all borrowed [sortie](https://github.com/maci0/sortie) machines on one page: stream kernel telemetry, attach, launch, update, or release.

Open: how success is measured.

## Positioning

Local web frontend to the `sortie` CLI. Reads fleet state via `sortie -o json` and streams Linux telemetry and desktops over one `sortie ssh` connection per watched machine (no ports opened on machines).

## Operating Context

Scan fleet state, compare throughput, filter by project/backend, inspect telemetry, attach terminals/desktops, and manage launches/releases.

Runs beside terminals on Linux or macOS (Windows unsupported); watched machines run Linux. Requires `sortie` on `PATH`; prints a per-start sign-in link.

## Capabilities and Constraints

- Support large fleets, keyboard navigation, narrow screens, and low-power graphics.
- Distinguish missing data from zero; state exact bulk-action scope.
- Bind `127.0.0.1` only. The sign-in token grants fleet-wide shells: never share or log it ([SECURITY.md](SECURITY.md), [threat model](docs/THREAT_MODEL.md)).
- Browser sends launch specs and action kinds; server builds every argv.
- Full and Plain graphics share one palette and layout; Plain uses no GPU or animation.
- Metric history, Nomad, and trace ingestion stay off until configured.
- Terms: machine = one `sortie ls` row; backend = where it runs; profile = what it runs.

## Evidence on Hand

- `make demo`: synthetic 6-machine fleet; `DEMO_FLEET_SIZE=200`: 200 machines in mixed states.
- Screenshots: `docs/full.png`, `docs/potato.png`, `docs/summary.png`, `docs/fleet.png`; [browser walkthrough](docs/browser-e2e.md) in `docs/assets/browser/`.
- No testimonials, customer names, usage figures, or external benchmarks exist here; do not invent any.

## Product Principles

- Missing readings render `n/a`, never zero.
- One unreachable machine must not poison fleet responses.
- Multi-machine actions state full scope, including selected machines hidden by filters.
- Failed actions report what failed and the next step.
- Visual changes land in both graphics modes.

## Accessibility & Inclusion

Keyboard-operable. `tests/a11y.test.ts` guards WCAG 2.2 AA fixes: 4.5:1 text contrast, 3:1 control borders, reduced motion, and forced colors.

Open: whether full WCAG 2.2 AA conformance is required.
