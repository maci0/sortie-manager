# Chromium walkthrough

Prerequisites: the pinned Bun and installed project dependencies (as for `make verify`), plus `uv` 0.13.15 on `PATH` (`make test-browser` refuses any other version, the way `check-bun` refuses a non-pinned Bun), and a system Python `>=3.10` (the inline `requires-python` floor in `tests/browser/run.py`; `--python-preference only-system --no-managed-python` keeps `uv` from downloading a managed interpreter into its cache, so the interpreter version is the declared system one, never a floating download). `uv run --no-project --no-sources --no-config --no-managed-python --python-preference only-system --default-index=https://pypi.org/simple` (`make test-browser`) reads the inline script metadata pinned at the top of `tests/browser/run.py` (`playwright==1.61.0`, exact) and resolves it into `uv`'s cache on first run; `--no-sources`/`--no-config` keep ambient `tool.uv.sources`/`uv.toml`/`$HOME` config from redirecting the resolve, and the default index is pinned to PyPI; no separate Python environment, `requirements.txt`, or lockfile is committed for this harness. That pin is a version pin only — `uv` verifies the wheel against the index at resolve time, not against a hash committed here, so the harness is not reproducible to the byte the way `bun install --frozen-lockfile` is. Bump the pin in `run.py` deliberately.

```sh
CHROMIUM=/path/to/chromium make test-browser
```

Env the runner reads: `CHROMIUM` (path to the executable; a set-but-nonexistent path aborts naming it — unset it to use Playwright's bundled Chromium) and `TEST_FULL_GRAPHICS=1` (below). `PATH` and `HOME` are inherited by the fixture server subprocess.

If Playwright's matching Chromium is already cached (`~/.cache/ms-playwright`, populated by `uvx --no-config --no-managed-python --python-preference only-system --default-index=https://pypi.org/simple playwright==1.61.0 install chromium` (the pinned driver above, resolved with the same no-config/pinned-index/system-interpreter hermeticity as `make test-browser` so ambient uv config cannot redirect it and no managed interpreter floats, and with uv 0.13.15 as `make test-browser` requires; an unpinned `uvx playwright` floats to latest and installs a Chromium it cannot launch) or a prior run), run `make test-browser` directly with neither env set. This suite runs only locally and on demand — CI (`.github/workflows/ci.yml`) runs `make check`, `make validate` and `make sbom`, never `test-browser`, so a browser-only regression merges green until someone runs it locally. Each run prints the unique `.scratch/browser-e2e-*/` directory holding screenshots and `server.log`.

| Step | What to inspect | Screenshot |
| --- | --- | --- |
| Sign in | The API rejects an unauthenticated request. The browser consumes the fragment sign-in link and shows six synthetic machines. | [Fleet](assets/browser/01-fleet.png) |
| Open Resources | All six WebSocket probes complete, the table shows numeric samples, and toggling **Ascending** reverses the machine order. | [Resources](assets/browser/02-resources.png) |
| Filter for `acme/ledger` and open the machine | The detail shows live memory and a **started** event under **Job timeline**. **Artifacts** previews `report.txt` and downloads its original bytes. After closing Artifacts, **Manager logs** finds the accepted sign-in entry. | [Artifact](assets/browser/03-artifact.png) |
| Open Launch and submit two copies | The **Attach when it starts** control is disabled. The provisioning queue reports two started copies. | [Provisioning](assets/browser/04-provisioning.png) |

The walkthrough checks machine metrics and button sizing at 320 and 390 pixels (`10-mobile-metrics.png`). It checks keyboard focus across machine details and the summary, including a folded sidebar and a 390-pixel viewport (`09-mobile-detail.png`). It also exercises the render farm, k0s peer filters, a 69-machine fleet, panel resizing and folding. The final pass checks 21 profile views at 390 and 1440 pixels with simulated telemetry and profile responses. Inspect `profile-*.png` and `mobile.png` in the run directory.

Each run starts the real manager on an ephemeral loopback port with a temporary home, profile directory path and checkout. The fixture executable handles sortie calls locally, including launch and telemetry, reuses the seeded demo fleet and supplies fixed lifecycle and artifact responses. Each run uses a fresh browser context and removes temporary fixture state on cleanup.

The default walkthrough uses Plain graphics. Run `TEST_FULL_GRAPHICS=1 CHROMIUM=/path/to/chromium make test-browser` to require WebGPU or WebGL2 for the Connections scenario. The runner reports the backend, checks label fit after resizing, selects machines by mouse and keyboard, saves `08-connections.png` and switches back to Plain. Assertions check browser behavior and visible state. If a scenario fails, inspect `failure.png` when available and `server.log` in the printed directory.

`make test-browser` runs separately from `make verify`. The Bun suites cover server-side behavior such as launch budget enforcement, queue cancellation, artifact scoping, Paseo and Nomad.
