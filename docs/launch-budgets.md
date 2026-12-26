# Launch budgets

Two startup env vars bound launches beyond the [queue limits](fleet-provisioning.md#limits):

| Variable | Range | Effect |
| --- | --- | --- |
| `SORTIE_MANAGER_MAX_MACHINES` | 1–10,000 | Refuses launches pushing saved sessions + pending copies over ceiling |
| `SORTIE_MANAGER_MAX_TTL_SECONDS` | 1–2,592,000 (30 days) | Sets default/maximum TTL for every launch (shorter allowed) |

Scope: this manager instance only (direct `sortie` CLI or other managers are unaffected).

## Machine cap

Counts all local `sortie` saved sessions (including stopped) via `sortie -o json info` plus queued/starting copies. Checks serialize across all launch paths; a freshly saved session may double-count briefly.

| Response | Cause |
| --- | --- |
| 429 `Local machine budget is N saved sessions including pending launches` | Cap reached; release/prune unused sessions |
| 429 `Machine budget checks are busy. Try again shortly.` | Check queue full |
| 503 `Cannot read the local sortie session count. Launch blocked by the machine budget.` | `sortie info` failed (fail-closed) |

## Workload lifetime

Removes machines when work ends or TTL expires. Set via **Session → Workload lifetime in seconds** or integer `spec.ttlSeconds` in `POST /api/provisioning` / `POST /api/launch` (applies per copy; out-of-range → HTTP 400).

Launches with a TTL:
- require `run --ttl` in `sortie schema`;
- always use the queue (no terminal attach, even for 1 copy);
- cannot use `shell` profile or **Keep the VM after the profile exits**.

When `SORTIE_MANAGER_MAX_TTL_SECONDS` is set, every launch gets a TTL—so `shell`, keep-VM, and terminal launches are refused. When neither env var nor form sets a TTL, `--ttl` is omitted.

Passes `--ttl=<seconds>s` to `sortie run` (clock starts at launch). Removal relies on the local `sortie` supervisor reaching the machine and performing a normal (non-forced) removal, which may fail or refuse (e.g. unpulled work); check the fleet and `sortie supervisor status`.
