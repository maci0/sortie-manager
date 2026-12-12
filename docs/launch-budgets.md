# Local launch budgets

Set either environment variable before starting sortie-manager. Leaving both unset preserves the default launch behavior.

| Variable | Value | Enforcement |
| --- | --- | --- |
| `SORTIE_MANAGER_MAX_MACHINES` | Integer from 1 to 10,000 | The manager admits launches only when saved local sessions and reserved copies fit within this ceiling. |
| `SORTIE_MANAGER_MAX_TTL_SECONDS` | Integer from 1 to 2,592,000 | Detached workloads get this lifetime by default. A request may select a shorter lifetime. |

The machine budget uses the local session store count from `sortie -o json info`. All saved sessions count, including stopped ones. The manager serializes admission across both launch APIs and the terminal launch route and reserves slots for queued and provisioning copies. A session that has already been saved while its request is pending may temporarily count both as saved and as reserved. Insufficient capacity returns HTTP 429. A missing or unreadable count returns HTTP 503. This budget covers one manager process and its local sortie store. Direct CLI launches and other manager processes can change that store independently.

## Workload lifetime

Use **Workload lifetime in seconds** in the Launch dialog, or set the integer `spec.ttlSeconds` on `POST /api/provisioning` or `POST /api/launch`. Unsupported or out-of-range requests return HTTP 400 before scheduling. The setting applies to each copy individually. Without an explicit lifetime or a configured default, the manager omits `--ttl`.

TTL needs a Linux or macOS manager and a sortie build that advertises `run --ttl`. It applies to detached runnable profiles. The shell profile, **Keep**, old builds that only offer `up`, and `/ws/launch` are unsupported with TTL. For a single timed machine the UI uses the queue, where the session ID appears once provisioning finishes. TTL values are entered per submission.

The manager passes `--ttl=<seconds>s` before the profile name. Sortie starts the deadline at launch and uses its local supervisor to request ordinary removal on completion or expiry. The deadline depends on the supervisor running and reaching the machine. Ordinary removal can fail or refuse cleanup, for example when work has yet to be pulled. Inspect the fleet and use `sortie supervisor status` to check outstanding monitors. TTL never implies forced removal.

## Resource rates

Open **Resources** to sort by disk read, disk write, network receive or network send. Values come from the existing telemetry rate counters, shown in bytes per second with IEC prefixes. A zero rate means no measured activity. Missing rates show as “n/a” and sort last in either direction.
