# Machine telemetry

Select a machine to stream telemetry. The live scope shows CPU busy and I/O wait, memory used, disk read/write, network receive/send and the busiest GPU. The GPU row adds video memory and the hottest reported temperature. Where both tools are available, GPU readings use NVIDIA’s `nvidia-smi` with a five-second `timeout`. On Linux, the collector reads active DRM cards that expose `gpu_busy_percent` directly through sysfs, including AMD utilization, VRAM and temperature where available. It skips suspended cards. Unsupported hardware, failed reads and unmeasured values show as `n/a`. A machine that never reported a GPU has no GPU chart; the averages below the charts still say `GPU n/a`.

Time runs evenly, with the newest sample at the right, beside the scale. A chart spans 30, 60 or 150 samples, the least that holds all there are. CPU, memory and GPU end at 100%; network and disk at the next power of two above the highest sample shown, from 64 KiB/s and 1 MiB/s up. A missing sample is a gap, and a sample alone between two gaps is a square.

On unified-memory GPUs such as NVIDIA GB10, `nvidia-smi` can report `[N/A]` for both VRAM fields. The GPU row still shows measured utilization and temperature alongside `VRAM n/a`. The VRAM chart and persistent history leave a gap when no GPU reports a valid memory pair. System RAM and per-process GPU memory are never used to estimate VRAM.

The detail pane shows sample averages over the last 150 chart slots and the duration covered by adjacent samples. Reboots, disconnects and time spent watching another machine break the trace and contribute no duration. Each tab keeps the last 32 viewed machines in memory. Collection runs while a machine has a subscriber, and reloading the page clears the tab's history.

The selected machine raises toasts for full filesystems, memory pressure, new OOM kills and telemetry disconnects. One disconnect toast covers an outage until a fresh sample arrives; there is none before the first sample. An SSH loss is retried by the collector. If the WebSocket itself closes, press **Back to summary**, then open the machine again.

Enable [persistent metric history](metric-history.md) to compare sessions, inspect sampled workloads, or route alerts while the browser is closed.

## Snapshot cost

Resource scans request `summary=1` and close after two samples. On a fresh stream without history, both frames read kernel counters for rates. Only the second queries the root filesystem and available GPUs. Host inventory, per-core counters and process scans wait for a detail subscriber. A viewer still connected after that gets the regular detailed loop, including process CPU after two more readings. Existing streams continue unchanged.

Recurring profile scans request `summary=watch`. After two samples the remote shell waits for input without polling. The next scan starts a fresh rate window, and opening details switches the same SSH connection to continuous sampling. The manager retains up to 32 idle connections for 45 seconds and closes them sooner if an active stream needs a slot. Closing a one-time resource scan leaves no new idle connection.

Run `bun tests/bench-collector.ts` on Linux to compare median shell CPU time and stdout bytes over 11 pairs of two-frame reads. The benchmark removes idle sleeps and excludes SSH transport and browser work.
