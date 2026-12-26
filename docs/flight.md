# Flight deck (experimental egui + WebAssembly cockpit)

`flight/` is an experimental Rust + `egui` + `fastframe-ui` + `wgpu` WebAssembly cockpit served at `/flight` alongside the classic UI at `/`.

## Architecture

- **Interaction core (`flight/src/core.rs`)**: Every user action is an `Op` committed by `Core::apply` with zero allocations and a <50 ns latency budget at the 512-machine cap (enforced by `flight/tests/budget.rs` and measurable live in-browser via the **Speed & Budget Lab** panel).
- **Airspace scene (`flight/src/scene.rs`, `flight/src/gpu.rs`, `flight/src/scene.wgsl`)**: Single 3D scene rendered via `wgpu` (WebGPU preferred, WebGL2 fallback) with HDR bloom when float render targets are available. Machines fly as darts at altitude proportional to token rate (`tok/s`) with 6-hour monotone-cubic trails. Four camera presets (`Airspace`, `Front`, `Side`, `Top`) morph the same scene into a 3D airspace, bar chart, line chart, and top-down map.
- **Data & telemetry (`flight/src/data.rs`, `flight/src/net.rs`)**: Consumes `/api/meta`, `/api/sessions`, `/api/gauntlet`, `/api/sessions/:id/probe`, machine actions, and `/ws/stats`. Missing readings stay `None` end-to-end and render as `n/a`.
- **Terminal dock (`flight/src/term.rs`)**: `vt100` terminal emulator wired to `/ws/term` (`attach`, `shell`, `session-shell`, `logs`).

## Build & test

```sh
# Fast incremental WASM build into flight/dist/
bun scripts/flight.ts --quick

# Release LTO build (+ wasm-opt when available)
bun scripts/flight.ts

# Native unit tests + 50 ns interaction budget gate
cd flight && cargo test -- --nocapture
```

After building, open `http://127.0.0.1:<port>/flight` in an authenticated browser session.
