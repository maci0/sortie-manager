# Agent telemetry

On gauntlet machines, **Run** shows reviews, tokens, and throughput from gauntlet's journal and Prometheus endpoint. When gauntlet and microagent also export traces to the manager, **Traces, last 30 minutes** adds three per-session counts:

- **review spans** (one per gauntlet review);
- **microagent runs**;
- **linked microagent runs** matching a received review by `sortie.session.id`, trace ID, and parent span ID (propagated by gauntlet via `TRACEPARENT`).

Missing counts show `n/a`. Microagent runs arriving before their review count immediately and link once the review arrives.

## Turn it on

Trace ingestion is enabled only when `SORTIE_MANAGER_OTLP_TOKEN` is set at startup (43–128 base64url chars). Generate a 43-char secret from 32 random bytes:

```sh
openssl rand -base64 32 | tr '+/' '-_' | tr -d '=\n'
```

Keep it only in manager and exporter environments—never in committed files or CLI args. It authorizes trace ingestion only (any holder can submit counts for any session).

To rotate, restart the manager with the new token, then restart every exporter (both read the token only at startup).

## Send traces

Set in the launch environment (e.g. env file):

| Variable | Value |
|---|---|
| `OTEL_EXPORTER_OTLP_ENDPOINT` | Manager base URL + `/api/otlp` (local: `http://127.0.0.1:7777/api/otlp`) |
| `OTEL_EXPORTER_OTLP_PROTOCOL` | `http/json` |
| `OTEL_EXPORTER_OTLP_HEADERS` | `authorization=Bearer%20<ingest-token>` (never the browser session cookie) |
| `OTEL_METRICS_EXPORTER` | `none`, unless gauntlet exposes Prometheus ([below](#gauntlet-with-prometheus-and-traces)); manager accepts no OTLP metrics |

When the endpoint is set, `sortie` attaches `sortie.session.id`, `sortie.backend`, and `sortie.profile`.

Because the manager binds loopback only, remote exporters need a private tunnel (e.g. existing SSH tunnel). To export metrics elsewhere, route through a collector that splits metrics from traces.

## Gauntlet with Prometheus and traces

The manager scrapes gauntlet's Prometheus page when enabled and `OTEL_PROMETHEUS_TOKEN` is unset (manager sends no token, so a token causes 401).

**Multiple sessions on one SSH host** share gauntlet's state directory and default port 9464. Each session sees only its own journal, but only the first claims port 9464 (others warn and run without metrics). Set distinct `OTEL_EXPORTER_PROMETHEUS_PORT` values per session env file; a port serving another session counts as down (`sortie_manager_scrape_up` = 0, no live token rate).

**Gauntlet isolating agent exporters** works directly: set `OTEL_METRICS_EXPORTER=prometheus` for gauntlet while microagent exports traces (if both metrics exporters are set, microagent keeps OTLP).

**Older gauntlet** forwards Prometheus settings to microagent (causing early exit). Wrap microagent with an executable script while keeping Prometheus port on gauntlet:

```sh
#!/bin/sh
unset OTEL_EXPORTER_PROMETHEUS_PORT
export OTEL_METRICS_EXPORTER=none
exec microagent "$@"
```

Launch gauntlet with `--agents microagent --bin microagent=/absolute/path/to/wrapper`.

## Limits

- Window: 30 minutes, max 8,192 spans across all sessions, in-memory only (cleared on restart).
- Per request: 512 KiB, 64 resources, 64 scopes/resource, 1,024 spans.
- Per minute: 8,192 accepted new spans; excess spans drop rather than evicting stored spans. Duplicates are deduplicated.
- Accepts JSON traces only at `POST /api/otlp/v1/traces` with allowed `Host`; cross-site browser requests are refused.

`sortie_manager_otlp_spans_total` on `/metrics` tracks outcomes: `dropped` (over limit, invalid session/ID, other service), `ignored` (non-review/non-run gauntlet/microagent spans like tool calls). Dropped spans log `OTLP spans dropped`.

## API

`GET /api/gauntlet?ids=...` includes `traces[sessionId] = { reviews, microagentRuns, linkedRuns }` (missing counts `null`).

## Live integration test

`bun tests/native-telemetry.ts` (requires Linux, gauntlet, microagent, curl) runs 3 reviews against a loopback mock model and fake `sortie` with a 60 s simulated clock gap, verifying journal totals, output tok/s, linked traces, failed scrapes, and shared streams.

`--direct` runs microagent without the wrapper (for exporter-isolating gauntlet) and verifies temperature preservation on reasoning-forced retries.
