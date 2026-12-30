# Launch budgets

Startup env vars bounding this manager instance (direct `sortie` CLI/other managers unaffected; beyond [queue limits](fleet-provisioning.md#limits)):

| Variable | Range | Effect |
| --- | --- | --- |
| `SORTIE_MANAGER_MAX_MACHINES` | 1–10,000 | Caps local saved sessions (incl. stopped, via `sortie -o json info`) + queued/starting copies |
| `SORTIE_MANAGER_MAX_TTL_SECONDS` | 1–2,592,000 (30d) | Default/max TTL per launch (shorter allowed) |

## Machine cap

Serialized across launch paths (freshly saved session may briefly double-count):
- `429 Local machine budget is N saved sessions including pending launches` — cap reached (release/prune).
- `429 Machine budget checks are busy. Try again shortly.` — check queue full.
- `503 Cannot read the local sortie session count. Launch blocked by the machine budget.` — `sortie info` failed (fail-closed).

## Workload lifetime

Set via **Session → Workload lifetime in seconds** or integer `spec.ttlSeconds` on `POST /api/{provisioning,launch}` (per copy; out-of-range → 400). Passes `--ttl=<seconds>s` to `sortie run` (clock starts at launch; omitted when neither env nor form sets TTL).

TTL launches require `run --ttl` in `sortie schema`, always queue (no terminal attach even for 1 copy), and forbid `shell` profile and **Keep the VM after the profile exits** (when `MAX_TTL_SECONDS` is set, applies to every launch). Non-forced removal depends on local `sortie` supervisor (may fail/refuse e.g. unpulled work; check `sortie supervisor status`).
