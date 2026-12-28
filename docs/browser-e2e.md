# Browser tests

`make test-browser` launches the real server with a mock `sortie`, drives headless Chromium through sign-in, resources, artifacts, launches, map, and race/error flows. Manual-only—not run by CI or `make verify`. Run it after `web/` changes.

## Run it

Requires `make verify` prerequisites ([CONTRIBUTING](../CONTRIBUTING.md)), `uv` 0.14.0, and system Python `3.12.3` (other versions are rejected).

```sh
make test-browser                                  # Playwright's pinned Chromium
CHROMIUM=/path/to/chromium make test-browser       # custom Chromium binary
```

Without `CHROMIUM`, first run downloads Playwright's Chromium (~150 MB) into `.scratch/ms-playwright` (re-downloads if `chrome` or `headless_shell` is missing). Pre-download manually with the exact pinned packages:

```sh
PYTHONHASHSEED=0 UV_CACHE_DIR=.scratch/uv-cache PLAYWRIGHT_BROWSERS_PATH=.scratch/ms-playwright uvx --no-sources --no-config --isolated --no-managed-python --python 3.12.3 --default-index=https://pypi.org/simple playwright==1.61.0 pyee==13.0.1 greenlet==3.5.6 typing-extensions==4.16.0 install chromium
```

Never omit version pins: newer Playwright installs an incompatible Chromium build.

| Variable | Effect |
| --- | --- |
| `CHROMIUM` | Browser binary path; non-existent path aborts; empty = unset |
| `TEST_FULL_GRAPHICS` | `1` enables WebGPU/WebGL2 scenario; any other value aborts |

## Output and coverage

Prints its output directory `.scratch/browser-e2e-*/` containing screenshots and `server.log` (inspect `failure.png` and `server.log` on failure).

| Scenario | Verified behavior | Screenshot |
| --- | --- | --- |
| Sign in | Unauthenticated API refused; sign-in link loads 6 mock machines; arrow keys scrub throughput chart; reload preserves state | [Fleet](assets/browser/01-fleet.png) |
| **Resources** | All 6 machines populate; clicking **Machine** sorts ascending/descending; all readings visible at 320–1440 px | [Resources](assets/browser/02-resources.png) |
| Filter `acme/ledger` & inspect | Live memory, **started** event in **Job timeline**, **Artifacts** previews `report.txt` and downloads byte-identical, **Manager logs** finds login | [Artifact](assets/browser/03-artifact.png) |
| Launch 2 copies | **Attach when it starts** disabled; queue reports 2 started copies | [Provisioning](assets/browser/04-provisioning.png) |

Additional scenarios:
- Mobile metrics and touch target sizes at 320/390 px (`10-mobile-metrics.png`);
- Keyboard focus across detail/summary, folded sidebar, and 390 px (`09-mobile-detail.png`);
- Command palette: focus returned on Escape, a machine opened, an action asked for on a machine not open, no palette over a question or from inside a terminal;
- Render farm, k0s peer filters, 69-machine fleet, panel resize/fold;
- 21 profile views at 390/1024/1440 px (`profile-*.png`, `mobile.png`);
- Out-of-order/slow responses, duplicate launches, focus/scroll preservation across polls, clicks mid-refresh, URL hash bookmarks, terminal contrast, overflow at 320–1366 px, print layout (`races` in `tests/browser/run.py`).

Default map mode is **Plain**. `TEST_FULL_GRAPHICS=1` requires WebGPU/WebGL2, verifies **Connections** backend, post-resize label fit, mouse/keyboard selection, `08-connections.png`, and simulated WebGL2 context-loss fallback to **Plain**.

Server-side controls (launch budgets, cancellations, artifact limits, Paseo, Nomad) are covered by `bun test`.

## Isolation and pins

Starts the server on a free loopback port with temp `HOME`, profiles dir, and checkout, inheriting only `PATH`. `tests/browser/sortie` serves a deterministic seeded fleet, events, and artifacts; Chromium runs an ephemeral profile. Temp files clean up on exit; screenshots remain.

Pinned in `tests/browser/run.py` header: `playwright==1.61.0`, `pyee==13.0.1`, `greenlet==3.5.6`, `typing-extensions==4.16.0` (transitives explicitly pinned because Playwright's ranges float). No lockfile/hash pin exists: `uv` verifies wheels against PyPI only (unlike `bun install --frozen-lockfile`).

Invoked via `uv run --no-project --no-sources --no-config --no-managed-python --python 3.12.3 --default-index=https://pypi.org/simple` with cache in `.scratch/uv-cache`—ignores user `uv` config, downloads no Python, and touches nothing in `$HOME`.
