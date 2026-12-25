# Machine telemetry

Open a machine to stream its telemetry. The charts show the busy processor and the wait for I/O, the memory in use, network receive and send, disk read and write, and the busiest GPU with its video memory. Below each chart stand the readings that belong to it, with the average of the samples that the tab has. A reading that is not supported, failed or was not measured shows as `n/a`.

## The charts

Time runs evenly, with the newest sample at the right, beside the scale. A chart spans 30, 60 or 150 samples, the least that holds all there are. Processor, memory and GPU end at 100%; network and disk at the next power of two above the highest sample shown, and at 64 KiB/s and 1 MiB/s at least. A missing sample is a gap, and a sample alone between two gaps is a square.

The line above the charts says how much time the averages cover. A reboot, a lost connection and the time in which you watched another machine break the lines and do not count. Each tab keeps the samples of the last 32 machines you opened. Reloading the page clears them. The [metric history](metric-history.md) keeps readings for longer, compares sessions and records alerts with the browser closed.

## GPUs

NVIDIA cards are read with `nvidia-smi`, if the machine also has `timeout`, which ends it after five seconds. Other cards on Linux, such as those of AMD, are read from sysfs if their driver has the file `gpu_busy_percent`, with video memory and temperature where it has them too. A card that is suspended is skipped, since reading it would wake it. The temperature is that of the hottest card. A machine that reports no GPU has no GPU chart.

On a GPU that shares the memory of the machine, such as NVIDIA GB10, `nvidia-smi` can answer `[N/A]` for the video memory. The GPU chart then still shows load and temperature beside `VRAM n/a`, and its line for video memory has a gap, in the metric history too. The page never makes up a value from the memory of the machine or of single processes.

## Notices

The page raises a notice when a filesystem of the open machine is 90% full, when memory pressure reaches 10%, when a process was killed for lack of memory, and when the connection is lost. A lost connection has one notice until samples arrive again, and none before the first sample. The server connects again by itself. If the page says that the stream closed, press **Back to summary** and open the machine again.

## What reading costs the machine

The server collects while somebody watches: a tab with the machine open, or the metric history.

A scan by **Resources** (`summary=1`) ends after two samples. Without a stream or a history of that machine, both samples read only the counters that rates need, and only the second one asks for the root filesystem and the GPUs. The facts about the machine, the counters of single cores and the walk over the processes wait until a tab opens the machine. A viewer that stays connected gets the full loop, with the processor time of processes after two more samples. A stream that already runs goes on as it is.

A table of a workload view (`summary=watch`) leaves its connection open after two samples. The shell on the machine then waits for input and reads nothing. The next round starts new rates on the same connection, and so does opening the machine, which goes on with the full loop. The server keeps up to 32 such connections for 45 seconds, and closes one earlier if another stream needs its place. A scan by **Resources** leaves none behind.

`bun tests/bench-collector.ts` compares the two on Linux: the median processor time of the shell and the bytes it prints, over 11 pairs of reads with two samples each. It leaves out the pauses, SSH and the browser.
