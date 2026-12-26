# Machine telemetry

Opening a machine streams live CPU (busy + I/O wait), memory, network RX/TX, disk R/W, and busiest GPU + VRAM. Each chart shows underlying readings and tab-session averages. Unsupported, failed, or unmeasured readings display `n/a`.

## Charts

Evenly spaced samples, newest on the right beside the scale; window auto-sizes to 30, 60, or 150 samples (smallest fitting count). Scales: CPU/memory/GPU cap at 100%; network/disk snap to next power of 2 (floor 64 KiB/s and 1 MiB/s). Missing samples draw gaps; isolated samples draw squares.

Header shows averaging span. Reboots, disconnects, and time spent viewing other machines break lines and exclude from averages. Each tab caches up to 32 machines in memory (cleared on reload). For longer retention, cross-machine comparison, and headless alerts, enable [metric history](metric-history.md).

## GPUs

- **NVIDIA:** `nvidia-smi` wrapped in 5 s `timeout` (both required).
- **Other Linux GPUs (e.g. AMD):** Sysfs `gpu_busy_percent` (+ VRAM and temp when present). Suspended GPUs are skipped to avoid waking them.
- Reports hottest GPU temperature; machines without GPUs omit the GPU chart.
- Shared-memory GPUs (e.g. NVIDIA GB10) returning `[N/A]` for VRAM still plot load and temp with `VRAM n/a` and a VRAM gap (also in history)—never synthesized from system or process memory.

## Notices

Alerts fire for >=90% filesystem usage, >=10% memory pressure, OOM kills, and disconnects (once per disconnect after first sample; server auto-reconnects). If the stream closes permanently, click **Back to summary** and reopen the machine.

## Collection overhead

Streams run only while watched (open tab or metric history).

- **Resources scan (`summary=1`):** Stops after 2 samples; when unstreamed, reads only rate counters plus root FS and GPU on sample 2 (omits host info, per-core counters, and process walk). Existing streams continue untouched; a staying viewer upgrades to full loop (per-process CPU after 2 more samples).
- **Workload table (`summary=watch`):** Keeps connection idle after 2 samples so subsequent polls or opening the machine resume on the same SSH connection. Retains up to 32 idle connections for 45 s (evicted if stream slots are needed). **Resources** scans leave none idle.

`bun tests/bench-collector.ts` benchmarks shell CPU and output bytes on Linux across 11 two-sample pairs (excluding pauses, SSH, and browser).
