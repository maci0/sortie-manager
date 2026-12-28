# Flight deck (experimental egui + WebAssembly cockpit)

`flight/` is an experimental Rust + `egui` + `fastframe-ui` + `wgpu` WebAssembly cockpit served at `/flight` alongside the classic UI at `/`.

## Architecture

- **Interaction core (`flight/src/core.rs`)**: Every user action is an `Op` committed by `Core::apply` with zero allocations and a <20 ns latency budget at the 512-machine cap (enforced by `flight/tests/budget.rs` and measurable live in-browser via the **Speed & Budget Lab** panel).
- **Airspace scene (`flight/src/scene.rs`, `flight/src/gpu.rs`, `flight/src/scene.wgsl`)**: Single 3D scene rendered via `wgpu` (WebGPU preferred with 4× MSAA and 3-level HDR bloom, WebGL2 fallback with single-sample and 1-level bloom). Static UI frames skip buffer uploads and offscreen 3D/bloom passes to blit the cached scene texture in one draw call, keeping click-to-present frame submission under 1 ms (`p50 = 0.60 ms` in Chromium). Machines fly as darts at altitude proportional to token rate (`tok/s`) with 6-hour monotone-cubic trails. Four camera presets (`Airspace`, `Front`, `Side`, `Top`) morph the same scene into a 3D airspace, bar chart, line chart, and top-down map.
- **Data & telemetry (`flight/src/data.rs`, `flight/src/net.rs`)**: Consumes `/api/meta`, `/api/sessions`, `/api/gauntlet`, `/api/sessions/:id/probe`, `/api/provisioning`, `/api/doctor`, `/api/recover`, `/api/profiles`, `/api/logs`, `/api/history`, `/api/nomad`, `/api/sessions/:id/{artifacts,timeline,usage,paseo,rename,kill,release}`, `/api/prune`, machine actions, and `/ws/stats`. Missing readings stay `None` end-to-end and render as `n/a`.
- **Dialogs & fleet tools (`flight/src/dialogs.rs`, `flight/src/app.rs`)**: Every dialog and panel open/close routes through `Core::apply` (`Panel` bitmask, `< 10 ns`, zero allocations). Includes Launch (with saved `localStorage` presets shared with classic UI, Clone from selected machine, custom scripts, copies, TTL, rendezvous, hold mode, labels, args), Fleet Resources & Summary (`R`), Provisioning queue with live polling and cancel, Preflight & Recover scan, Custom Profile script editor, Session Artifacts (list, preview, download), Session Timeline, Server Logs search, Metric History chart, Nomad job catalog, Activity feed (poll diffs), Rename, Process Kill, Force Release (`--force`), Prune, bulk Pause/Resume/Recover, Desktop link, Paseo loopback forwarding (`paseo` sessions), Grok usage, URL hash sync, keyboard shortcuts (`L`, `T`, `R`), and Command Palette (`Ctrl+K`).
- **Pointer on the airspace**: Hover names a machine, click selects it, drag turns the camera, `Shift`+drag or right-drag pans, the wheel zooms, double-click returns to the preset.
- **Width (`ONE_PANEL` = 900 px, `PHONE` = 560 px in `flight/src/app.rs`)**: The top bar leaves out what does not fit: first the renderer name, then the fleet rate, the views, the state counters and the product name (at 560 px and less the product name before the counters). Below 900 px the machine panel stands in place of the fleet list and the dock lies under both. At 560 px and less an open panel takes the full width, and **Refresh fleet** and **Classic UI** move into **Tools**; the dock opens from a machine's **Terminal** button or the command palette.
- **Terminal dock (`flight/src/term.rs`)**: `vt100` terminal emulator wired to `/ws/term` (`attach`, `shell`, `session-shell`, `logs`, `dmesg`).

## Build & test

```sh
# Fast incremental WASM build into flight/dist/
bun scripts/flight.ts --quick

# Release LTO build (+ wasm-opt when available)
bun scripts/flight.ts

# Native unit tests + 20 ns interaction budget gate
cd flight && cargo test -- --nocapture
```

After building, open `http://127.0.0.1:<port>/flight` in an authenticated browser session.
