# Fleet operations

Select machines in the fleet and choose **Pull work**, **Check updates**, **Update**, or **Release**. The progress bar counts finished requests, including failures. **Cancel queued targets** stops dispatching work. Requests already sent can finish, including releases. The final status lists the number skipped and identifies failed targets.

**Retry failed targets** uses the failures from the last bulk action that are still eligible. Successful and skipped targets are excluded. To run a skipped target, select it for a new action. Release and update retries ask for confirmation again. Bulk release uses the normal release checks and carries the same idempotency key across retries. Inspect the fleet after losing a release response, especially if the manager restarted.

## Paseo

Select a running machine with the built-in **paseo** profile. The profile card shows the live release version when the manager can inspect the daemon through SSH. It reads the executable path and the daemon's loopback listen setting from the native Linux profile process. Container launches and older profiles without that process layout may show an unavailable version.

Enter an available local TCP port and choose **Start Paseo forward**. The manager runs `sortie port` over the session's SSH connection. Both ends bind to loopback. The manager displays the address on the host where it runs. Pass that address to a Paseo client on that host, for example `paseo --host 127.0.0.1:6767 ls`. This requires a sortie build with `port` and an SSH server that permits direct TCP forwarding.

The forward allows local processes on the manager host to contact the daemon. Use it on a trusted host. **Stop Paseo forward** closes the forward while the remote daemon keeps running. A successful release or graceful manager shutdown also closes it.
