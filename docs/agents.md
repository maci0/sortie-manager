# Agent telemetry

For a gauntlet machine, the section **Run** shows reviews, tokens and throughput from gauntlet's own journal and Prometheus page. If gauntlet and microagent also send their traces to the manager, it shows a line **Traces, last 30 minutes** with three counts for the session:

- review spans, one for each review of gauntlet;
- microagent runs;
- linked microagent runs, which belong to a review that the manager has received. The run must have the same `sortie.session.id` and trace ID as the review, and name the review's span as its parent. Gauntlet passes these on to the review agent in `TRACEPARENT`.

A count without data is `n/a`. A run whose review has not arrived yet counts as a microagent run, and is linked when the review arrives.

## Turn it on

The manager takes traces only if `SORTIE_MANAGER_OTLP_TOKEN` is set when it starts. The token is a random secret of its own, 43 to 128 base64url characters. This prints one, made from 32 random bytes and 43 characters long:

```sh
openssl rand -base64 32 | tr '+/' '-_' | tr -d '=\n'
```

Keep it in the environment of the manager and of each exporter only. Do not put it in a committed file or on a command line.

The token allows sending traces and nothing else. Whoever has it can send counts for any session.

To change the token, start the manager with a new one, then restart each exporter with it. The manager reads the token only when it starts, and an exporter sends the old one until it is restarted.

## Send traces

Set these variables in the environment of the launch, for example in its env file:

| Variable | Value |
|---|---|
| `OTEL_EXPORTER_OTLP_ENDPOINT` | The manager's address with `/api/otlp`. For an exporter on the same computer that is `http://127.0.0.1:7777/api/otlp` |
| `OTEL_EXPORTER_OTLP_PROTOCOL` | `http/json` |
| `OTEL_EXPORTER_OTLP_HEADERS` | `authorization=Bearer%20<ingest-token>`. This is the token from above, never the session cookie of your browser |
| `OTEL_METRICS_EXPORTER` | `none`, unless gauntlet serves Prometheus (see [below](#gauntlet-with-prometheus-and-traces)). The manager takes no OTLP metrics |

If the endpoint is set, `sortie` adds `sortie.session.id`, `sortie.backend` and `sortie.profile` to the run.

The manager listens on loopback only. An exporter on another machine needs a private connection to it, for example an SSH tunnel that you already have. To send metrics somewhere else, put a collector in between that separates them from the traces.

## Gauntlet with Prometheus and traces

The manager reads gauntlet's Prometheus page on the machine if gauntlet serves one and `OTEL_PROMETHEUS_TOKEN` is not set. The manager sends no token, so with one gauntlet answers 401.

**Several sessions on one SSH server** share gauntlet's state directory and its default port for metrics, 9464. The page shows each session the journal of its own run. Only the first gauntlet gets the port. The others print a warning and run without metrics. Give each session its own `OTEL_EXPORTER_PROMETHEUS_PORT` in its env file. A port that serves the run of another session counts as down: `sortie_manager_scrape_up` is 0, and there is no live rate of tokens.

**A gauntlet that keeps the exporters of its agents apart** needs nothing more: it serves Prometheus itself with `OTEL_METRICS_EXPORTER=prometheus`, and microagent still sends its traces. If both metrics exporters are chosen, microagent keeps OTLP.

**An older gauntlet** passes the Prometheus setting on to microagent, which can then exit before its first review. Give gauntlet this wrapper, made executable, and leave the Prometheus port in gauntlet's own environment:

```sh
#!/bin/sh
unset OTEL_EXPORTER_PROMETHEUS_PORT
export OTEL_METRICS_EXPORTER=none
exec microagent "$@"
```

Start gauntlet with `--agents microagent --bin microagent=/absolute/path/to/wrapper`.

## Limits

- The counts cover the last 30 minutes and at most 8,192 spans of all sessions together. They are in memory only, and a restart clears them.
- One request may have 512 KiB, 64 resources, 64 scopes for each resource, and 1,024 spans.
- In one minute the manager takes 8,192 new spans. Later ones are dropped, so that a flood cannot push out what is stored. A span that is sent again does not count twice.
- Only traces are taken, as JSON at `POST /api/otlp/v1/traces`. The request must name the manager's own host. Requests from pages of other sites are refused.

`sortie_manager_otlp_spans_total` on `/metrics` says what happened to the spans. `outcome="dropped"` counts those over a limit, without a valid session or ID, or from another program. `outcome="ignored"` counts the other spans of gauntlet and microagent, such as tool calls. If a request loses spans, the log has a line `OTLP spans dropped`.

## The API

`GET /api/gauntlet?ids=...` has a map `traces` from session ID to `reviews`, `microagentRuns` and `linkedRuns`. A missing count is `null`.

## Test with the real programs

`bun tests/native-telemetry.ts` needs Linux, gauntlet, microagent and curl. It runs three real reviews against a model server on loopback and a stand-in for `sortie`, with a clock that puts 60 seconds between two reads of the metrics. It checks the totals of the journal, the output tokens per second, the linked traces, a failed read of the metrics, and that several readers share one stream.

With `--direct` it runs microagent without the wrapper, for a gauntlet that keeps the exporters apart. It also checks that a retry keeps the temperature when the model insists on reasoning.
