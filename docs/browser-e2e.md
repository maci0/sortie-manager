# Browser tests

`make test-browser` runs the real server + mock `sortie` against headless Chromium (manual-only, not in CI/`make verify`; run after `web/` changes).

## Run

Needs `make verify` prerequisites ([CONTRIBUTING](../CONTRIBUTING.md)), `uv` 0.14.0, and system Python `3.12.3` (others rejected).

```sh
make test-browser                             # pinned Chromium (~150 MB -> .scratch/ms-playwright)
CHROMIUM=/path/to/chromium make test-browser  # custom binary (non-existent aborts; empty = unset)
```

Manual pre-download (keep all pins—newer Playwright mismatches Chromium):

```sh
PYTHONHASHSEED=0 UV_CACHE_DIR=.scratch/uv-cache PLAYWRIGHT_BROWSERS_PATH=.scratch/ms-playwright uvx --no-sources --no-config --isolated --no-managed-python --python 3.12.3 --default-index=https://pypi.org/simple playwright==1.61.0 pyee==13.0.1 greenlet==3.5.6 typing-extensions==4.16.0 install chromium
```

`TEST_FULL_GRAPHICS=1` enables WebGPU/WebGL2 scenario (any other non-empty value aborts; default is **Plain**).

## Output & coverage

Writes screenshots + `server.log` to `.scratch/browser-e2e-*/` (check `failure.png` + `server.log` on failure):
- Sign-in, unauth refusal, 6 mock machines, throughput scrub, reload persistence ([01-fleet.png](assets/browser/01-fleet.png));
- **Resources** load, sort, 320–1440 px ([02-resources.png](assets/browser/02-resources.png));
- `acme/ledger` filter, live memory, **Job timeline**, **Artifacts** preview/download, **Manager logs** ([03-artifact.png](assets/browser/03-artifact.png));
- 2-copy launch queue ([04-provisioning.png](assets/browser/04-provisioning.png));
- Mobile metrics/touch targets (`10-mobile-metrics.png`), keyboard focus (`09-mobile-detail.png`), command palette, render farm, k0s filters, 69-machine fleet, panel resize/fold, 21 profile views (`profile-*.png`, `mobile.png`), race/error/hash/contrast/overflow/print suites (`races` in `tests/browser/run.py`);
- `TEST_FULL_GRAPHICS=1`: **Connections**, resize label fit, selection, `08-connections.png`, WebGL2 context-loss fallback to **Plain**.

Server controls (budgets, cancel, artifacts, Paseo, Nomad) are covered by `bun test`.

## Isolation & pins

Free loopback port, temp `HOME`/profiles/checkout (cleaned on exit; screenshots remain), inherits `PATH` only, deterministic `tests/browser/sortie`, ephemeral Chromium profile. Pins in `tests/browser/run.py`: `playwright==1.61.0`, `pyee==13.0.1`, `greenlet==3.5.6`, `typing-extensions==4.16.0` (no hash lockfile; PyPI wheels only). Runs `uv run --no-project --no-sources --no-config --no-managed-python --python 3.12.3 --default-index=https://pypi.org/simple` with `.scratch/uv-cache` (touches nothing in `$HOME`).
