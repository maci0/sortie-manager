# Nomad jobs

Catalog-restricted Nomad job submit, stop, status, and task logs. Off until `SORTIE_MANAGER_NOMAD` names a catalog file (not needed for SSH machines).

Two server modes:
- **Managed by sortie (`managed: true`):** `sortie` starts/stops the local server on demand.
- **External (omit `managed`):** Operator-run server exposing HTTP API on loopback over a trusted network path.

## Managed server

Set `SORTIE_NOMAD_IP` to this host's trusted private IPv4 (or let `sortie` use Tailscale). Manager and `sortie` CLI must share the same user, state directory, and `sortie` build.

Launch workers via `sortie run -d nomad`. **Submit job** and **Stop job** run `sortie nomad start` first (waking a sleeping server). Status reads do not wake it ("Nomad is offline. Submit a job or launch a worker to start it.").

Idle shutdown occurs 10 min after the last managed session, live worker, and active job exit (override via `SORTIE_NOMAD_IDLE` before startup).

## External server

Expose the HTTP API on loopback; workers need a private route to RPC. Join a Linux x86_64 worker (root or passwordless sudo):

```sh
printf '%s\n' NOMAD_SERVERS=10.0.0.10:4647 > nomad.env
sortie run -d --env-file=nomad.env nomad
nomad node status
```

RPC here is plaintext—require a trusted network and verify the worker has required drivers. Local dev servers work for testing the dialog, but remote workers cannot reach loopback.

## Catalog

JSON file specifying local API port and allowed Nomad Job objects (only listed jobs can be submitted, stopped, or read). Convert HCL via Nomad CLI + `jq`:

```sh
umask 077
nomad job run -output example.nomad > request.json
jq -e '{port:4646, jobs:[.Job]}' request.json > jobs.json
SORTIE_MANAGER_NOMAD="$PWD/jobs.json" bun run start
```

For managed mode use `jq -e '{managed:true, port:4646, jobs:[.Job]}' request.json > jobs.json`. Restrict RPC to trusted clients. Give each job a unique ID (resubmitting updates the job; stopping stops all its allocations).

| Key | Requirement |
|---|---|
| `port` | Local `127.0.0.1` API port (managed requires `4646`) |
| `jobs` | >=1 Job objects; unique `ID` (1–128 `[A-Za-z0-9_-]`), `default` namespace, `global` region |
| `managed` | `true` for `sortie`-managed server |
| `tlsDir` | Managed only; absolute path to TLS directory |
| `tokenFile` | Managed only (requires `tlsDir`); absolute path to ACL token file |
| `token` | External only; inline ACL token string |

Validated at startup (errors abort naming `SORTIE_MANAGER_NOMAD`; see [recovery](recovery.md#the-server-does-not-start)); restart after edits:
- `SORTIE_MANAGER_NOMAD` must be an absolute path outside the profiles directory.
- Catalog and referenced files must be regular files (no symlinks), <=1 MiB.
- Unknown top-level keys abort startup (prevents typos like `tlsdir` silently downgrading security).
- Catalog with inline `token` requires mode `0600` (keep all catalogs and `request.json` private).

### TLS and ACLs (managed server)

Configure controller and workers per [Secure managed Nomad](https://github.com/maci0/sortie/blob/main/docs/nomad/security.md), start the managed server once so `sortie` persists TLS settings, then add `tlsDir`:

```sh
jq -e --arg tlsDir /absolute/path/to/nomad-tls \
  '{managed:true, port:4646, $tlsDir, jobs:[.Job]}' request.json > jobs.json
```

Connects via HTTPS to `127.0.0.1:4646`:
- Verifies server against `ca.pem` and pins `server.pem` (must cover `127.0.0.1` and `server.global.nomad`).
- Authenticates with `cli.pem` + `cli-key.pem` (`0600`).
- TLS failure fails closed (never falls back to HTTP).

For ACLs, add `tokenFile` (`0600`, single lowercase UUID) with a least-privilege token permitting read/submit/stop of catalog jobs plus reading evaluations, nodes, allocation stats, and task logs (controller keeps management token).

TLS files and token load at startup—restart after rotation. Token is sent only to the configured Nomad API; redirects are disabled. Omit `tokenFile` for TLS without ACLs; omit both for plaintext managed mode.

## Operations

Open **Nomad**, pick a job, click **Submit job** (evaluation ID confirms acceptance, not placement). Status polls every 5 s: newest 32 allocations, wait/placement reasons, Nomad CPU %, resident memory MiB (missing omitted). On timeout, check status before retrying.

**Stop job** stops the job only—worker machines remain until released.

**Logs:** Under **Allocation logs**, pick task and `stdout`/`stderr`, click **Read log** for the trailing 16 KiB (line-aligned, non-following). Credentials and configured ACL token are redacted (still avoid logging secrets).

**Worker mapping:** Allocations link to a machine when Nomad worker metadata `sortie_session_id` matches a `nomad`-profile session in `sortie ls` (set automatically by the `nomad` profile; set manually on custom workers). Unmatched workers display node ID. Machine disk/network charts are host-wide, not per-allocation.

## API

- `GET /api/nomad?job=ID`: job status; add `allocation`, `task`, `stream` for task log (validated against job).
- `POST /api/nomad`: `{"job":"example","action":"run"|"stop"}` (definition always from catalog). `Idempotency-Key` replays first result for 10 min (mismatched payload → 409). Concurrent identical requests coalesce even without a key; sequential requests re-run.

Both require session cookie; `POST` also requires matching Origin.
