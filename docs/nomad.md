# Nomad jobs

Catalog-restricted Nomad job submit/stop/status/logs. Off until `SORTIE_MANAGER_NOMAD` is set (unneeded for SSH machines).

## Modes

- **Managed (`managed: true`):** Set `SORTIE_NOMAD_IP` (trusted private IPv4) or use Tailscale; manager and `sortie` share user/state/build. Launch workers: `sortie run -d nomad`. **Submit/Stop** run `sortie nomad start` first; status reads do not wake offline server. Idle shutdown 10 min after last session/worker/job (`SORTIE_NOMAD_IDLE`).
- **External (omit `managed`):** Loopback HTTP API; workers need private RPC route (plaintext; trusted network only; remote workers cannot reach a loopback dev server). Join Linux x86_64 worker (root/passwordless sudo): `printf '%s\n' NOMAD_SERVERS=10.0.0.10:4647 > nomad.env && sortie run -d --env-file=nomad.env nomad`.

## Catalog

Private JSON listing allowed jobs (HCL → JSON via `umask 077 && nomad job run -output example.nomad > request.json && jq -e '{port:4646, jobs:[.Job]}' request.json > jobs.json`, adding `managed:true` for managed):

| Key | Requirement |
| --- | --- |
| `port` | `127.0.0.1` API port (managed requires `4646`) |
| `jobs` | >=1 Jobs; unique `ID` (1–128 `[A-Za-z0-9_-]`), `default` namespace, `global` region |
| `managed` | `true` for `sortie`-managed server |
| `tlsDir` | Managed only; absolute path to TLS dir |
| `tokenFile` | Managed only (requires `tlsDir`); absolute path to ACL token file |
| `token` | External only; inline ACL token string |

Startup validation aborts naming `SORTIE_MANAGER_NOMAD` ([recovery](recovery.md#startup-failures)); restart after edits: absolute path outside profiles dir, regular files (no symlinks) <=1 MiB, no unknown top-level keys, `0600` required for catalog with inline `token`.

**Managed TLS & ACLs:** Configure per [Secure managed Nomad](https://github.com/maci0/sortie/blob/main/docs/nomad/security.md), start once to persist TLS, then add `tlsDir`: `jq -e --arg tlsDir /abs/nomad-tls '{managed:true, port:4646, $tlsDir, jobs:[.Job]}' request.json > jobs.json`. Connects HTTPS `127.0.0.1:4646`: verifies `ca.pem`, pins `server.pem` (covers `127.0.0.1` + `server.global.nomad`), authenticates `cli.pem` + `cli-key.pem` (`0600`), fails closed. Optional `tokenFile` (`0600`, lowercase UUID, least-privilege submit/stop/read catalog jobs + evals/nodes/alloc stats/logs). Loaded at startup (restart on rotation); no redirects.

## Operations & API

- **Submit job** (resubmitting updates the job) returns evaluation ID (acceptance, not placement); status polls every 5 s (newest 32 allocs, wait/placement reasons, Nomad CPU %, resident MiB). On timeout, check status before retrying. **Stop job** stops all allocations of that job while leaving worker machines running.
- **Allocation logs:** Trailing 16 KiB line-aligned `stdout`/`stderr` (non-following); credentials + ACL token redacted.
- **Worker mapping:** Matches worker metadata `sortie_session_id` to `nomad`-profile session in `sortie ls` (else shows node ID). Disk/net charts are host-wide.
- **API (cookie; `POST` also Origin):** `GET /api/nomad?job=ID[&allocation=...&task=...&stream=...]` (validated against job); `POST /api/nomad` `{"job":"...","action":"run"|"stop"}` (catalog definition; `Idempotency-Key` replays 10 min, mismatch → 409; concurrent identical requests coalesce).
