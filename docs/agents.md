# Agent telemetry

On gauntlet machines, **Traces, last 30 minutes** adds three per-session counts alongside journal/Prometheus stats: **review spans**, **microagent runs**, and **linked microagent runs** (matched by `sortie.session.id`, trace ID, parent span ID via `TRACEPARENT`; early microagent runs link once review arrives). Missing = `n/a`.

## Enable & rotate

Set `SORTIE_MANAGER_OTLP_TOKEN` at startup (43–128 base64url chars; ingest-only, bearer can submit counts for any session). Generate 43 chars:

```sh
openssl rand -base64 32 | tr '+/' '-_' | tr -d '=\n'
```

Keep in env only (never committed/CLI args). Rotate by restarting manager with new token, then restarting exporters.

## Send traces

Set in launch env (e.g. env file; `sortie` attaches `sortie.session.id`, `sortie.backend`, `sortie.profile`):
- `OTEL_EXPORTER_OTLP_ENDPOINT`: `<manager-url>/api/otlp` (local `http://127.0.0.1:7777/api/otlp`)
- `OTEL_EXPORTER_OTLP_PROTOCOL`: `http/json`
- `OTEL_EXPORTER_OTLP_HEADERS`: `authorization=Bearer%20<ingest-token>` (never session cookie)
- `OTEL_METRICS_EXPORTER`: `none` unless exposing Prometheus below (no OTLP metrics accepted)

Manager binds loopback only—remote exporters need a private tunnel (e.g. SSH). Split external metrics via a collector.

## Gauntlet with Prometheus

Manager scrapes gauntlet Prometheus when enabled and `OTEL_PROMETHEUS_TOKEN` unset (token → 401). Multi-session SSH hosts share default port 9464 (only first binds); set distinct `OTEL_EXPORTER_PROMETHEUS_PORT` per session env (foreign session's port → `sortie_manager_scrape_up=0`, no live rate).

Exporter-isolating gauntlet works directly with `OTEL_METRICS_EXPORTER=prometheus`. Older gauntlet forwards Prometheus vars to microagent—wrap microagent (`--agents microagent --bin microagent=/abs/wrapper`):

```sh
#!/bin/sh
unset OTEL_EXPORTER_PROMETHEUS_PORT
export OTEL_METRICS_EXPORTER=none
exec microagent "$@"
```

## Limits, API & live test

- **Limits:** 30 min window, 8,192 spans in memory (reset on restart); per request 512 KiB, 64 resources, 64 scopes/resource, 1,024 spans; per minute 8,192 accepted new spans (excess drops, never evicts; deduped). JSON only at `POST /api/otlp/v1/traces` (Host check, cross-site refused). `sortie_manager_otlp_spans_total` tracks `dropped`/`ignored`; drops log `OTLP spans dropped`.
- **API:** `GET /api/gauntlet?ids=...` returns `traces[id] = { reviews, microagentRuns, linkedRuns }` (missing `null`).
- **Live test:** `bun tests/native-telemetry.ts` (Linux + gauntlet + microagent + curl; 3 reviews, 60 s clock gap); `--direct` skips wrapper and verifies temperature preservation.
