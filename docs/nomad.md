# Nomad jobs

The manager can submit and stop the jobs of a catalog file on a Nomad server, show where they were placed, and read their logs. It is off until `SORTIE_MANAGER_NOMAD` names a catalog. Machines that you launch over SSH do not need it.

There are two kinds of server:

- **Managed by sortie.** `sortie` starts the server on this computer when it is needed. Set `managed` to true in the catalog.
- **External.** You run the server. Its HTTP API must answer on this computer's loopback address, and that network path must be trusted. Leave `managed` out.

## A managed server

Set `SORTIE_NOMAD_IP` to the trusted private IPv4 address of this computer, or let `sortie` use the Tailscale interface. The manager and the `sortie` command line must run as the same user, with the same state directory and the same build of `sortie`.

Launch a worker with `sortie run -d nomad`. **Submit job** and **Stop job** first run `sortie nomad start`, so they wake a sleeping server. Looking at the status does not wake it: the dialog then says "Nomad is offline. Submit a job or launch a worker to start it."

The server goes to sleep ten minutes after the last managed session, live worker and unfinished job are gone. Set `SORTIE_NOMAD_IDLE` before the server starts to change that time.

## An external server

Run the server yourself, with its HTTP API on loopback. Workers need a private route to its RPC port. A Linux x86_64 machine with root or passwordless sudo joins like this, with your server's private address:

```sh
printf '%s\n' NOMAD_SERVERS=10.0.0.10:4647 > nomad.env
sortie run -d --env-file=nomad.env nomad
nomad node status
```

RPC in this example is plaintext, so the network must be trusted. Check that the worker has the driver that your job needs. A development server on your computer is enough to try the dialog, but remote workers cannot reach it over loopback.

## The catalog

The catalog is a JSON file with the port of the local API and a list of Nomad Job objects. Only these jobs can be submitted, stopped or read. This converts an existing HCL job with the Nomad CLI and jq, for an external server:

```sh
umask 077
nomad job run -output example.nomad > request.json
jq -e '{port:4646, jobs:[.Job]}' request.json > jobs.json
SORTIE_MANAGER_NOMAD="$PWD/jobs.json" bun run start
```

For a managed server, write the catalog with `jq -e '{managed:true, port:4646, jobs:[.Job]}' request.json > jobs.json`. Keep the RPC port open to trusted clients only.

Give the job an ID of its own. Submitting an ID that already exists updates that job, and stopping it stops all its allocations.

| Key | Value |
|---|---|
| `port` | Port of the API on `127.0.0.1`. A managed server needs 4646 |
| `jobs` | One or more Job objects. Each needs its own `ID` of 1 to 128 letters, digits, underscores or hyphens, and must be in the default namespace and the global region |
| `managed` | `true` for a server that `sortie` starts |
| `tlsDir` | Managed only. Absolute path of the directory with the TLS files |
| `tokenFile` | Managed only, together with `tlsDir`. Absolute path of the file with the ACL token |
| `token` | External only. An ACL token, as text in the catalog |

The server checks the catalog when it starts, and stops with a message that names `SORTIE_MANAGER_NOMAD` if something does not fit ([recovery](recovery.md#the-server-does-not-start)). Restart it after an edit.

- `SORTIE_MANAGER_NOMAD` is an absolute path. Choose one outside the profiles directory.
- The catalog is a regular file, not a symlink, and at most 1 MiB. So are the files that it names.
- Any other top-level key is refused, so a misspelled `tlsdir` or `managed` can never mean a plaintext or external server.
- A catalog with a `token` must have mode `0600`. Keep the other catalogs and `request.json` private too.

### TLS and access tokens for a managed server

First set up the `sortie` controller and its workers as in [Secure managed Nomad](https://github.com/maci0/sortie/blob/main/docs/nomad/security.md). Start the managed server once with the controller's TLS settings, so that `sortie` saves them for later starts. Then add the controller's Nomad TLS directory to the catalog:

```sh
jq -e --arg tlsDir /absolute/path/to/nomad-tls \
  '{managed:true, port:4646, $tlsDir, jobs:[.Job]}' request.json > jobs.json
```

The manager then connects with HTTPS to `127.0.0.1:4646`:

- It checks the server against `ca.pem`, and accepts only the certificate in `server.pem`. That certificate must name both `127.0.0.1` and `server.global.nomad`.
- It identifies itself with `cli.pem` and `cli-key.pem`. The key needs mode `0600`.
- If TLS fails, the request fails. It never falls back to HTTP.

If the server uses ACLs, add `tokenFile`: a file with mode `0600` that holds one lowercase token UUID. Create a token for this purpose only. Its policy must allow it to read, submit and stop the jobs of the catalog, and to read their evaluations, nodes, allocation statistics and task logs. The controller keeps its management token for starting and stopping the server.

The manager reads the TLS files and the token when it starts, so restart it after you replace them. It sends the token to the configured Nomad API only, and follows no redirects, with HTTPS or HTTP.

Leave `tokenFile` out for TLS without ACLs. Leave both out for a managed server without TLS.

## Submit, watch and stop

Press **Nomad** in the bar at the top, choose a job and press **Submit job**. The evaluation ID says that Nomad accepted the job, not that it runs: it can still wait for a place. The dialog reads the status every five seconds. It shows the newest 32 allocations, why a job waits, and why the scheduler could not place it. CPU is the percentage that Nomad reports, RSS is the resident memory in MiB. A missing reading is left out.

If a request ran into its time limit, look at the status before you repeat it.

**Stop job** stops the job. The machine stays and can take other work. Release it when you no longer need it.

**Logs.** Open **Allocation logs**, choose an allocation's task and `stdout` or `stderr`, and press **Read log**. You get the last 16 KiB, from the beginning of a line. The log does not follow new output. Known forms of credentials and the configured ACL token are replaced by `[redacted]`. Do not rely on that: keep secrets out of what a job prints.

**Which machine.** An allocation shows its session if the worker's Nomad metadata has the session ID as `sortie_session_id`, and `sortie ls` lists that ID as a session with the profile `nomad`. The `nomad` profile sets that value. On a client that you start in another way, set it to the ID of the session that started it. Workers without the value, and workers that `sortie` does not list, show the node ID.

The disk and network charts of a machine are for the whole machine. Nothing here says which allocation used the disk.

## The API

`GET /api/nomad?job=ID` returns the status of a job. With `allocation`, `task` and `stream` it returns a log; the allocation and the task must belong to the job.

`POST /api/nomad` takes `{"job":"example","action":"run"}`, or the action `stop`. The job's definition always comes from the catalog. With an `Idempotency-Key`, a repeated request gets the first answer for 10 minutes and does nothing again. The same key with another job or action gets 409. Requests for the same action on the same job that overlap run once, also without a key. A later request runs again.

Both need the session cookie, and `POST` also the page's own origin.
