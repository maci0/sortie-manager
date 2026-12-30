# Fleet operations

## Bulk actions

Select machines → **Pull work**, **Check updates**, **Update**, or **Release**. Progress counts completed machines (incl. failures); summary reports succeeded, skipped/unstarted, and per-machine failures. **Cancel the rest** stops new starts (in-flight finishes). **Retry failed machines** re-runs on still-eligible failed machines (release/update re-confirm). Bulk release uses single-release checks; retries reuse idempotency keys (cleared on restart—verify fleet first). Deleted profiles recover from `.trash/` ([recovery](recovery.md#restore-a-profile)).

## Paseo

Built-in **paseo** profile shows **Paseo daemon** card: version, total/running agents (incl. background, excl. archived; counts only over SSH). `n/a` = older daemon, pending, container, or old profile (inspects Linux profile process).

**Start Paseo forward** runs `sortie port` over SSH (loopback both ends) on chosen **Local Paseo port** (e.g. `paseo --host 127.0.0.1:6767 ls`). Requires `sortie port` and SSH TCP forwarding; any local host process can reach forwarded port (trusted hosts only). **Stop Paseo forward** closes tunnel (daemon keeps running); also closes on release, clean shutdown, or next poll after external removal/prune.
