# Sortie Manager

<!-- impeccable:product-schema 1 -->

Sourced from `README.md`, `SECURITY.md`, `AGENTS.md`, `docs/`; unrecorded items marked open.

- **Platform:** web.
- **Users:** Local operator managing borrowed [sortie](https://github.com/maci0/sortie) machines on the host running the manager. *(Open: users beyond one local operator.)*
- **Purpose:** One-page cockpit for borrowed sortie machines: kernel telemetry, attach, launch, update, release. *(Open: success metrics.)*
- **Positioning:** Local web frontend to `sortie` CLI; reads state via `sortie -o json`, streams Linux telemetry/desktops over one `sortie ssh` per watched machine (no remote ports).
- **Context:** Scan fleet, compare throughput, filter, inspect telemetry, attach terminals/desktops, manage lifecycle. Server on Linux/macOS (no Windows); watched machines on Linux; requires `sortie` on `PATH`; prints per-start sign-in link.
- **Constraints:** Large fleets, keyboard nav, narrow screens, low-power graphics. Bind `127.0.0.1` only; sign-in token grants fleet-wide shells—never share/log ([SECURITY.md](SECURITY.md), [threat model](docs/THREAT_MODEL.md)). Browser sends specs/kinds; server builds argv. Full/Plain share palette and layout (Plain: no GPU/animation). History, Nomad, traces opt-in. Terms: machine = `sortie ls` row; backend = host/provider; profile = workload.
- **Evidence:** `make demo` (6 machines), `DEMO_FLEET_SIZE=200`; screenshots `docs/{full,potato,summary,fleet}.png`, [walkthrough](docs/browser-e2e.md) in `docs/assets/browser/`. No testimonials/customers/external benchmarks—do not invent.
- **Principles:** Missing = `n/a` (never 0); dead machine never poisons fleet; bulk actions state full scope incl. filter-hidden rows; failures state cause + next step; visual changes land in both renderers.
- **Accessibility:** Keyboard-operable; `tests/a11y.test.ts` guards 4.5:1 text, 3:1 control borders, reduced motion, forced colors. *(Open: full WCAG 2.2 AA conformance.)*
