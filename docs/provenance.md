# Provenance

Append-only. One row per change to a deliverable.

| Date | Change | Why | Evidence | Who | Verified |
| --- | --- | --- | --- | --- | --- |
| 2026-12-11 | Initial sortie-manager: fleet, topology, telemetry, terminals, launch, profile panels, component updates, custom profiles, preflight, prune; full (three.js WebGPU/WebGL2, TSL) and potato (Canvas 2D) graphics | user: a browser manager for sortie with status, attach, spawn, VM kernel telemetry, a profile manager, topology, component updates, hardware-accelerated UI with a fallback and a potato toggle | `sortie schema` and `-o json` outputs read 2026-12-11; `sortie ssh` to a Grok VM measured 4.3 s per connection, hence one stream per machine; gauntlet and microagent `update [--check]` from their CLI docs | user request | `bun test` (20 tests), `tsc --noEmit`, VNU zero errors; run against six live Grok sessions in Chromium: WebGPU absent so WebGL2 used, potato toggle, live telemetry, gauntlet panel, logs and update-check terminals |
