# Flight deck (experimental egui + WASM cockpit)

`flight/` is a Rust + `egui` + `fastframe-ui` + `wgpu` WASM cockpit at `/flight` alongside `/`.

- **Core (`flight/src/core.rs`):** Every action is an `Op` committed by `Core::apply` with zero allocations and <20 ns budget at 512 machines (`flight/tests/budget.rs`, live **Speed & Budget Lab**).
- **Airspace (`scene.rs`, `gpu.rs`, `scene.wgsl`):** Single `wgpu` 3D scene (WebGPU 4× MSAA + 3-level HDR bloom; WebGL2 single-sample + 1-level bloom). Static UI clicks blit cached scene texture in 1 draw call (<1 ms click-to-present, `p50 = 0.60 ms` in Chromium). Darts fly at `tok/s` altitude with 6h monotone-cubic trails; presets `Airspace`/`Front`/`Side`/`Top` morph 3D/bar/line/top-down. Pointer: hover names, click selects, drag orbits, `Shift`/right-drag pans, wheel zooms, double-click resets.
- **Data (`data.rs`, `net.rs`):** Uses `/api/{meta,sessions,gauntlet,provisioning,doctor,recover,profiles,logs,history,nomad,prune}`, `/api/sessions/:id/{probe,artifacts,timeline,usage,paseo,rename,kill,release}`, machine actions, `/ws/stats`. Missing stays `None` → `n/a`.
- **Dialogs & layout (`dialogs.rs`, `app.rs`):** All panel open/close via `Core::apply` (`Panel` bitmask, <10 ns, zero-alloc): Launch (shared `localStorage` presets, Clone, custom scripts, copies, TTL, rendezvous, hold, labels, args), Resources (`R`), Queue, Preflight/Recover, Profiles, Artifacts, Timeline, Logs, History, Nomad, Activity, Rename, Kill, Force Release, Prune, bulk Pause/Resume/Recover, Desktop link, Paseo forwards, Grok usage, URL hash sync, shortcuts (`L`/`T`/`R`), Command Palette (`Ctrl+K`). Width breakpoints (`ONE_PANEL = 900 px`, `PHONE = 560 px`): top bar drops renderer → fleet rate → views → counters → product name (<=560 px drops product before counters); <900 px swaps list/detail with dock below; <=560 px full-width panels, **Refresh fleet**/**Classic UI** in **Tools**.
- **Terminal (`term.rs`):** `vt100` over `/ws/term` (`attach`, `shell`, `session-shell`, `logs`, `dmesg`).

## Build & test

```sh
bun scripts/flight.ts --quick              # fast dev WASM -> flight/dist/
bun scripts/flight.ts                      # release LTO (+ wasm-opt)
cd flight && cargo test -- --nocapture     # unit tests + 20 ns budget gate
```

Open `http://127.0.0.1:<port>/flight` in an authenticated browser session.
