# Fleet operations

## Bulk actions

Select machines in the fleet list and click **Pull work**, **Check updates**, **Update**, or **Release**. Progress tracks completed machines (including failures); summary reports succeeded, skipped/unstarted, and per-machine failures.

**Cancel the rest** stops starting new machines; in-flight requests (including releases) finish.

**Retry failed machines** re-runs the last action on still-eligible failed machines only (re-select others manually); release and update re-prompt for confirmation.

Bulk release applies the same checks as single release. Retries after lost responses reuse the same idempotency key (keys clear on server restart—check fleet before retrying across a restart).

Deleted profiles are recoverable from `.trash/` ([recovery](recovery.md#restore-a-profile)).

## Paseo

On a machine running the built-in **paseo** profile, the **Paseo daemon** card shows daemon version, total agents, and running agents (including background, excluding archived), queried over SSH (counts only). `n/a` indicates an older daemon, no response yet, container launch, or old profile (discovery inspects the Linux profile process).

To connect locally, pick a free **Local Paseo port** and click **Start Paseo forward** (runs `sortie port` over session SSH, loopback-only on both ends). Connect local clients to the displayed address (e.g. `paseo --host 127.0.0.1:6767 ls`).

Requires `sortie port` and SSH TCP forwarding enabled. Any local process on the manager host can access the forwarded port—use only on trusted hosts.

**Stop Paseo forward** closes the tunnel while leaving the daemon running. Forwards also close on machine release, clean manager shutdown, or next fleet poll after external removal/pruning.
