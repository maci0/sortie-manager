# Fleet resources and provisioning

In **Resources**, compare CPU and GPU utilization, memory and root filesystem usage. Choose a column and direction to sort the fleet. Missing readings show as `n/a` and sort last. The open dialog samples up to eight machines that are running or finished concurrently over existing stats streams. Each probe waits up to two sampling intervals plus 10 seconds. Closing stops the scan. **Refresh samples** starts another.

In **Launch**, **Save as preset** keeps a named launch configuration, including machine count and whether to attach to a single machine. Choosing one under **Preset** fills the form. Review it and submit to launch. Presets are stored in the current browser and manager origin. Older presets load with one machine and attachment enabled.

Detached submissions appear in **Provisioning queue**. The queue lists the status of each copy and its session ID when available. **Cancel queued copies** removes the copies that are still waiting. Submitting a launch again while an identical one (same form, same count) is still in progress joins that one instead of starting more machines, unless some of its copies were cancelled. A copy already provisioning can finish and create a machine. Use the fleet controls to release a machine after checking it. When the manager is stopped, sortie rolls back the launches in progress; it goes on for up to two minutes after the manager has gone. A manager that is killed (`SIGKILL`), or a timeout, can leave a remotely provisioned machine behind. Check the fleet before resubmitting an uncertain launch.

## Limits

| Limit | Scope |
| --- | --- |
| 20 copies | One detached submission |
| 4 concurrent provisioning processes | All REST submissions and attached WebSocket launches in one manager |
| 80 waiting copies | One manager |
| 10 minutes waiting | A queued copy is cancelled when its submission reaches the wait limit |
| 65 minutes running | The manager terminates the local provisioning process group at its deadline. sortie ends a launch itself after an hour (15 minutes for `shell`) and then removes the machine; the manager's limit is only for a sortie that hangs |
| 64 tracked jobs | Active jobs and completed jobs retained for up to 30 minutes |

These limits apply to provisioning. A started profile continues under sortie's lifecycle. When a limit prevents admission, the API returns HTTP 429. An attached launch needs an immediate slot, while a detached launch can wait. Queue state and the request replay window live in memory and expire when the manager restarts.

## API

- `POST /api/provisioning` accepts `{spec, count}` and returns HTTP 202 with `{id}`, plus `joined: true` when an identical launch in progress took it. Reusing an `Idempotency-Key` with the same validated spec and count returns the same job while it is retained. A different payload with that key returns HTTP 409.
- `GET /api/provisioning` returns `{jobs}` with each copy's state and, when available, a session ID or error message.
- `DELETE /api/provisioning/:id` cancels that job's queued copies.
- `POST /api/launch` uses the same queue and retains its response contract of waiting for per-copy results.
