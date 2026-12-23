# Schedule jobs from sortie-manager

Leave `SORTIE_MANAGER_NOMAD` unset for standard SSH. For an on-demand server, set `SORTIE_NOMAD_IP` to the trusted private IPv4 address on the manager host or use its Tailscale interface. Launch `sortie run -d nomad`. Manager and CLI must share user, state directory and Sortie build. Set `managed` to true in the catalog below. Submit and stop ensure local availability via `sortie nomad start`. Status leaves sleeping servers alone. The server defaults to sleeping ten minutes after all managed sessions, live workers and unfinished jobs clear. Override with `SORTIE_NOMAD_IDLE` before startup.

For an external cluster, omit `managed` and run a Nomad server separately with its HTTP API on trusted loopback. Clients need a private route to the server RPC port. On Linux x86_64 with root or passwordless sudo, join a worker with Sortie.

```sh
printf '%s\n' NOMAD_SERVERS=10.0.0.10:4647 > nomad.env
sortie run -d --env-file=nomad.env nomad
nomad node status
```

Replace the address with your private server address. This example uses plaintext RPC on a trusted network. Check that the worker has the driver your job requires. A local development server can test the dashboard but cannot serve remote workers over loopback.

## Prepare the catalog

Use an absolute path outside the profiles directory. This example converts an existing HCL job with the Nomad CLI and jq. Use a dedicated ID. Submitting an existing ID updates that job and stopping it affects all its allocations.

```sh
umask 077
nomad job run -output example.nomad > request.json
jq -e '{port:4646, jobs:[.Job]}' request.json > jobs.json
SORTIE_MANAGER_NOMAD="$PWD/jobs.json" bun run start
```

For Sortie-managed startup use `jq -e '{managed:true, port:4646, jobs:[.Job]}' request.json > jobs.json`. Managed mode requires port 4646. Keep RPC restricted to trusted clients.

The JSON file contains the local API port and an array of Nomad Job objects. Each needs a unique ID of 1–128 letters, digits, underscores or hyphens. Use the default namespace and global region. Keep the file under 1 MiB. External plaintext catalogs can still use the existing top-level `token` string. Keep both JSON files private. Restart the manager after edits. Only these top-level keys load — `port`, `managed`, `token`, `jobs`, `tlsDir`, `tokenFile`; any other key (a `tlsdir` typo included) stops startup naming the catalog invalid, so a misspelled TLS or managed flag can never silently mean plaintext/external. A catalog carrying an inline `token` must be mode `0600` (no group/other bits) or startup refuses it: the token lives in that file, so a world-readable `jobs.json` hands it to every local user. The catalog path itself must be a regular file, not a symlink: it is opened `O_NOFOLLOW` like the credential files it names, so a restored link refuses at startup.

### Managed TLS and ACLs

Configure Sortie's controller and workers first using [Secure managed Nomad](https://github.com/maci0/sortie/blob/main/docs/nomad/security.md). Start the managed server once with the controller's TLS settings so Sortie saves them for future starts. Add an absolute `tlsDir` to the managed catalog and point it to the controller's Nomad TLS directory:

```sh
jq -e --arg tlsDir /absolute/path/to/nomad-tls \
  '{managed:true, port:4646, $tlsDir, jobs:[.Job]}' request.json > jobs.json
```

With `tlsDir`, the manager connects over HTTPS to `127.0.0.1:4646`. It checks the server against `ca.pem` and the exact certificate in `server.pem`, which must name both `127.0.0.1` and `server.global.nomad` in its SANs. It presents `cli.pem` and `cli-key.pem` for mutual TLS. Keep the CLI private key private with mode 0600. A TLS failure aborts the request. Catalog requests refuse redirects in both HTTPS and HTTP modes.

If ACLs are enabled, add a top-level `tokenFile` pointing to an absolute path to a mode-0600 file containing one lowercase Nomad token UUID. Use a separate policy-scoped catalog token with access to read, submit and stop the catalog jobs and read their evaluations, nodes, allocation stats and task logs. Sortie's controller keeps using its management token for server lifecycle operations. The manager reads the catalog token at startup and sends it only to the configured Nomad API. Restart the manager after rotating the TLS files or scoped token.

For TLS without ACLs, omit `tokenFile`. For a plaintext managed server, omit both `tlsDir` and `tokenFile`. Managed catalogs never accept an inline token.

## Run and monitor

Open **Nomad**, choose a job and click **Submit job**. The evaluation ID confirms acceptance. Placement may still be pending. The dialog refreshes every five seconds and shows the latest 32 allocations, pending reasons and scheduler placement failures. CPU is Nomad's reported percentage and RSS is resident memory in MiB. Missing readings are omitted. Check status before retrying a timed-out request.

A worker can publish the Sortie session ID as Nomad client metadata `sortie_session_id`. The manager matches the allocation's node UUID to that metadata and shows the session only when its ID appears as a Nomad session in `sortie ls`. Tag each client with the session that started it. Untagged and external workers still show their node IDs.

Under **Allocation logs**, choose a task and stdout or stderr, then click **Read log**. The manager reads up to the first 16 KiB of the stream without following it, discards the partial final line if the read hits the cap and redacts recognized credential patterns and the configured ACL token. Treat job output as sensitive and keep raw secrets out of it.

**Stop job** keeps the VM available. Release idle machines separately with Sortie.

The API uses authenticated `GET /api/nomad?job=ID` and same-origin authenticated `POST /api/nomad` with JSON such as `{"job":"example","action":"run"}` or action `stop`. A `POST` may carry an `Idempotency-Key`: a retry of one logical submit/stop under the same key within 10 minutes replays the first evaluation instead of submitting or stopping again, and reusing a key with a different job/action returns 409. Unkeyed overlapping submits/stops of one job coalesce to one run; a later deliberate call runs again. For logs, add `allocation`, `task` and `stream` to the authenticated GET. The allocation and task must belong to the catalog job. Only the server's catalog supplies job definitions. The existing machine view continues to show host disk and network I/O. Disk bandwidth is not attributed to individual allocations.
