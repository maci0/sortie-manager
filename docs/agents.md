# Agent telemetry

The Gauntlet panel uses existing journal and Prometheus collectors for reviews, tokens and throughput. Recent OTLP counts per Sortie session cover Gauntlet review spans, microagent root spans and roots linked to reviews. Links require matching `sortie.session.id` and trace ID, with the root’s parent span ID identifying the review. Gauntlet passes that context to the review agent via `TRACEPARENT`.

Set `SORTIE_MANAGER_OTLP_TOKEN` to a dedicated random base64url secret of 43–128 characters before starting the manager. Without it, ingestion is disabled. The token only authorizes trace submission. Keep the manager bound to loopback. Remote exporters need a private connection to that listener, such as an existing SSH tunnel. Any holder of the ingest token can submit trace counts for any session.

Generate one without it landing in shell history, for example with `openssl rand -base64 32 | tr '+/' '-_' | tr -d '=\n'` (32 random bytes, 43 base64url characters; keep the output only in the manager's environment and in each exporter's `OTEL_EXPORTER_OTLP_HEADERS`, never in a committed file or on a command line). To rotate: generate a new token, restart the manager with it, and restart or reconfigure every exporter that sends the old bearer; there is no hot-reload, so exporters keep the old token until they restart.

Set `OTEL_EXPORTER_OTLP_ENDPOINT` to the manager's `/api/otlp` base URL, for example `http://127.0.0.1:7777/api/otlp` for a local exporter, and set `OTEL_EXPORTER_OTLP_PROTOCOL=http/json`. Set `OTEL_EXPORTER_OTLP_HEADERS` to `authorization=Bearer%20<ingest-token>` in the launch environment. Use the ingest token here and keep the browser session cookie on the manager host. Sortie appends `sortie.session.id`, `sortie.backend`, and `sortie.profile` when the run sets the OTLP endpoint.

Exporters send traces to `POST /api/otlp/v1/traces`. The route checks the manager Host allowlist, refuses browser requests from other sites and accepts JSON bodies up to 512 KiB. It supports traces only. Disable OTLP metrics on exporters pointed directly at this endpoint using `OTEL_METRICS_EXPORTER=none`, or use an existing collector to route traces and metrics separately. Gauntlet's Prometheus scrape is available when its Prometheus exporter is enabled and `OTEL_PROMETHEUS_TOKEN` is unset: the manager sends no scrape token, so gauntlet answers 401.

Sessions on one SSH server share gauntlet's state directory and its default metrics port. The panel reads the journal of each session's own run. Only the first gauntlet gets port 9464; the others warn and run without metrics. Give each session its own `OTEL_EXPORTER_PROMETHEUS_PORT` in its env file. A port that serves another session's run counts as down: `sortie_manager_scrape_up` is 0 and there is no live tok/s.

`GET /api/gauntlet?ids=...` includes a `traces` map keyed by session ID, with `reviews`, `microagentRuns`, and `linkedRuns` fields. Missing counts appear as `null` in JSON and `n/a` in the panel. A microagent root whose review has yet to arrive counts toward microagent runs and links when its parent arrives. Counts cover spans received during the last 30 minutes, up to 8,192 spans across all sessions. One request may carry at most 1,024 spans (64 resource spans, 64 scope spans per resource); spans past the cap count as dropped on `sortie_manager_otlp_spans_total{outcome="dropped"}`. Other gauntlet and microagent spans, such as tool calls, count as `ignored` there, and an export that drops spans logs `OTLP spans dropped`. At most 8,192 spans are accepted per minute across requests; new spans past that minute budget count dropped instead of evicting stored spans (re-deliveries still dedup), and the budget resets each minute. The manager keeps them in memory until expiry or restart.

## Running both exporters

With child exporter isolation, Gauntlet keeps `OTEL_METRICS_EXPORTER=prometheus` in the parent and leaves tracing enabled for microagent. If both metrics exporters are selected, the child retains OTLP. Run `bun tests/native-telemetry.ts --direct` with the updated binaries on PATH to check direct dispatch and verify that a provider requiring reasoning preserves temperature on retry.

Older builds pass the Prometheus setting to microagent, which can exit before its first review. Keep the Prometheus port in Gauntlet's session environment. Pass `--agents microagent --bin microagent=/absolute/path/to/wrapper` to Gauntlet with this executable wrapper so the child keeps trace export enabled.

```sh
#!/bin/sh
unset OTEL_EXPORTER_PROMETHEUS_PORT
export OTEL_METRICS_EXPORTER=none
exec microagent "$@"
```

On Linux with Gauntlet, microagent and curl installed, run `bun tests/native-telemetry.ts`. Three real reviews use a loopback completion fixture and a local Sortie stand-in. A controlled clock spaces scrapes 60 seconds apart. The test checks journal totals, output tok/s, linked traces, scrape loss and a shared OS stream.
