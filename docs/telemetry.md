# Machine telemetry

Select a machine to open its telemetry stream. The live scope shows CPU busy and I/O wait, memory used, disk read/write, network receive/send and the busiest GPU. The GPU row also shows video memory and the hottest reported temperature. GPU readings use NVIDIA's `nvidia-smi` with a one-second `timeout` where both are available. Unsupported hardware, failed reads and unmeasured values appear as `n/a`.

On unified-memory GPUs such as NVIDIA GB10, `nvidia-smi` can report `[N/A]` for both VRAM fields. The GPU row still shows measured utilization and temperature alongside `VRAM n/a`. The VRAM chart and persistent history leave a gap when no GPU reports a valid memory pair. System RAM and per-process GPU memory are never used to estimate VRAM.

The detail pane shows sample averages over the last 150 chart slots and the duration covered by adjacent samples. Reboots, disconnects and time spent watching another machine break the trace and contribute no duration. Each tab keeps the last 32 viewed machines in memory. Collection runs while a machine has a subscriber, and reloading the page clears the tab's history.

The selected machine raises toasts for full filesystems, memory pressure, new OOM kills and telemetry disconnects. One disconnect toast covers an outage until a fresh sample arrives. An SSH loss is retried by the collector. If the WebSocket itself closes, select the machine again to reopen it.

Enable [persistent metric history](metric-history.md) to compare sessions, inspect sampled workloads, or route alerts while the browser is closed.
