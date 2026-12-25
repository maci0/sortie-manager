# Launch budgets

Two settings limit what the manager may launch. Without them, only the [limits of the queue](fleet-provisioning.md#limits) apply. They take effect at the next start of the manager.

| Variable | Value | Effect |
| --- | --- | --- |
| `SORTIE_MANAGER_MAX_MACHINES` | 1 to 10,000 | A launch is refused if it would bring the saved sessions and the copies under way above this number |
| `SORTIE_MANAGER_MAX_TTL_SECONDS` | 1 to 2,592,000 (30 days) | Every launch gets this lifetime. A launch may ask for a shorter one |

They limit this manager only. The `sortie` command line and other managers launch without asking it.

## Number of machines

The manager counts all sessions that `sortie` has saved on this computer, the stopped ones too, with `sortie -o json info`. It adds the copies that wait or are being set up. Every way to launch goes through this check, one launch after the other. A session that was just saved can count twice for a moment, once as saved and once as under way.

| Answer | Reason |
| --- | --- |
| 429 `Local machine budget is N saved sessions including pending launches` | No room. Remove sessions that you no longer need |
| 429 `Machine budget checks are busy. Try again shortly.` | Too many launches wait for the check |
| 503 `Cannot read the local sortie session count. Launch blocked by the machine budget.` | `sortie info` failed. Nothing is launched without a count |

## Workload lifetime

A machine with a lifetime is removed when its work ends, or when the time is over. Set it in the launch form under **Session**, in **Workload lifetime in seconds**, or as the whole number `spec.ttlSeconds` in `POST /api/provisioning` or `POST /api/launch`. It counts for each copy. A value out of range gets HTTP 400, and nothing starts.

A launch with a lifetime

- needs a `sortie` that has `run --ttl`. The manager reads that from `sortie schema`;
- goes to the queue and starts without a terminal, also for one machine;
- cannot use the `shell` profile or **Keep the VM after the profile exits**.

If `SORTIE_MANAGER_MAX_TTL_SECONDS` is set, every launch has a lifetime, so the manager refuses launches with `shell`, with that box ticked, or in a terminal. Without the variable and without a value in the form, the manager does not pass `--ttl`.

The manager passes `--ttl=<seconds>s` to `sortie run`. The time starts with the launch. A supervisor of `sortie` on this computer asks for the removal, so it must be running and must reach the machine. It is an ordinary removal and never a forced one: it can fail, or `sortie` can refuse it, for example because work has not been pulled yet. Look at the fleet, and at `sortie supervisor status` for what is still open.
