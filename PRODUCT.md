# Sortie Manager

<!-- impeccable:product-schema 1 -->

Facts below come from this repository's README, `SECURITY.md`, `AGENTS.md` and `docs/`. Points nobody has recorded are listed as open.

## Platform

web

## Users

Operators managing borrowed sortie machines, from a browser on the computer that runs the manager.

Open: whether anyone other than a single local operator is a user.

## Product Purpose

Manage every borrowed [sortie](https://github.com/maci0/sortie) machine from one page: watch its kernel live, attach, launch, update or release it.

Open: how success is measured.

## Positioning

A local front end to the `sortie` CLI. The server reads fleet state with `sortie -o json` and streams Linux telemetry over one `sortie ssh` connection per watched machine. Desktops travel over `sortie ssh` too, so no port is opened on the machine.

## Operating Context

Scan fleet state, compare throughput and find a machine by project or backend. Inspect its telemetry, attach a terminal or desktop, and manage launches and releases.

The manager runs beside terminals on Linux or macOS; Windows is not supported. Watched machines run Linux. It needs `sortie` on `PATH` and prints a sign-in link that changes on every start.

## Capabilities and Constraints

- Support large fleets, keyboard operation, narrow screens and low-power graphics.
- Keep missing data distinct from zero and show the scope of bulk actions.
- The server binds 127.0.0.1 only. The sign-in token opens shells on the whole fleet: never share it or copy it into a log or document ([SECURITY.md](SECURITY.md), [threat model](docs/THREAT_MODEL.md)).
- The browser sends launch specs and action kinds. The server builds every argument list.
- Two graphics modes, Full and Plain, share one palette and layout. Plain uses no GPU and no animation.
- Metric history, Nomad and trace ingestion are off until configured.
- Terms: a machine is one `sortie ls` row, a backend is where it runs, a profile is what it runs.

## Evidence on Hand

- `make demo` runs a synthetic six-machine fleet; `DEMO_FLEET_SIZE=200` runs 200 machines in mixed states.
- `docs/full.png`, `docs/potato.png`, `docs/summary.png` and `docs/fleet.png` show that fleet. `docs/assets/browser/` holds the [browser walkthrough](docs/browser-e2e.md).
- The repository holds no testimonials, customer names, usage figures or benchmarks against other tools. Do not invent any.

## Product Principles

- A missing reading says `n/a`. It is never shown as zero.
- One unreachable machine must not spoil the answer for the rest of the fleet.
- An action that reaches several machines names its scope, including selected machines a filter hides.
- A failed action says what failed and what to do next.
- A visual change lands in both graphics modes.

## Accessibility & Inclusion

Support keyboard operation. `tests/a11y.test.ts` guards fixes made against WCAG 2.2 AA: text at 4.5:1 contrast, control lines at 3:1, reduced motion and forced colors.

Open: whether full WCAG 2.2 AA conformance is a requirement.
