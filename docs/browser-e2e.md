# Browser tests

`make test-browser` starts the real manager with a stand-in for `sortie`, opens the page in headless Chromium, and goes through it: sign-in, resources, artifacts, launches, the map, and the behavior of slow or lost answers. It runs only when you start it. CI and `make verify` do not run it, so a change that breaks only the browser can reach `main`. Run it after a change in `web/`.

## Run it

You need what `make verify` needs ([CONTRIBUTING](../CONTRIBUTING.md)), `uv` 0.14.0, and a system Python `3.12.3`. `make test-browser` refuses other versions.

```sh
make test-browser                                  # with Playwright's own Chromium
CHROMIUM=/path/to/chromium make test-browser       # with yours
```

Without `CHROMIUM`, the first run downloads the Chromium that belongs to the pinned Playwright, about 150 MB, into `.scratch/ms-playwright`. It downloads again if `chrome` or `headless_shell` is missing there. To download it beforehand, run the same command by hand:

```sh
PYTHONHASHSEED=0 UV_CACHE_DIR=.scratch/uv-cache PLAYWRIGHT_BROWSERS_PATH=.scratch/ms-playwright uvx --no-sources --no-config --isolated --no-managed-python --python 3.12.3 --default-index=https://pypi.org/simple playwright==1.61.0 pyee==13.0.1 greenlet==3.5.6 typing-extensions==4.16.0 install chromium
```

Do not leave out the versions: a newer Playwright installs a Chromium that the pinned one cannot start.

| Variable | Effect |
| --- | --- |
| `CHROMIUM` | Path of the browser to use. A path that does not exist stops the run. Empty means unset |
| `TEST_FULL_GRAPHICS` | `1` adds the test with WebGPU or WebGL2. Any other value stops the run |

## Read the result

The run prints its own directory, `.scratch/browser-e2e-*/`. It holds the screenshots and `server.log`. If a step fails, look at `failure.png` there, if it exists, and at `server.log`.

| Step | What to look at | Screenshot |
| --- | --- | --- |
| Sign in | Without a session, the API refuses. The sign-in link opens the page with six made-up machines. The arrow keys read the throughput chart, and a refresh keeps the place | [Fleet](assets/browser/01-fleet.png) |
| Open **Resources** | All six machines answer with numbers. Pressing the heading **Machine** sorts by it, and pressing it again turns the order round. Every reading is in view from 320 to 1440 pixels | [Resources](assets/browser/02-resources.png) |
| Filter for `acme/ledger` and open the machine | The page shows live memory, and a **started** event under **Job timeline**. **Artifacts** previews `report.txt` and downloads it unchanged. After that, **Manager logs** finds the sign-in | [Artifact](assets/browser/03-artifact.png) |
| Launch two machines | **Attach when it starts** is disabled. The queue reports two started copies | [Provisioning](assets/browser/04-provisioning.png) |

The run also covers:

- the metrics and the sizes of buttons at 320 and 390 pixels (`10-mobile-metrics.png`);
- keyboard focus in the details and the summary, with a folded sidebar and at 390 pixels (`09-mobile-detail.png`);
- the render farm, the k0s peer filters, a fleet of 69 machines, and resizing and folding of panels;
- 21 profile views at 390, 1024 and 1440 pixels, with made-up telemetry and answers (`profile-*.png`, `mobile.png`);
- answers that come late or in the wrong order, launches sent again, focus and scroll position across refreshes, clicks during a refresh, bookmarks of machines, contrast of terminal colors, long values from 320 to 1366 pixels, and the print layout (`races` in `tests/browser/run.py`).

The map is drawn with **Plain** graphics. With `TEST_FULL_GRAPHICS=1` the run needs WebGPU or WebGL2 and tests **Connections** with it: it names the backend, checks that labels fit after a change of size, selects machines with mouse and keyboard, saves `08-connections.png`, takes a WebGL2 context away once, and goes back to **Plain**.

The server's own rules, such as launch budgets, cancelled copies, the limits of artifacts, Paseo and Nomad, are tested by `bun test`.

## How it is kept apart

Each run starts the manager on a free loopback port, with a temporary home, profiles directory path and checkout, and with `PATH` as the only variable taken from your environment. `tests/browser/sortie` answers in place of `sortie`: the demo fleet from a fixed seed, with fixed events and artifacts. The browser starts with an empty profile. The temporary files are deleted at the end; the screenshots stay.

The versions stand in the header of `tests/browser/run.py`: `playwright==1.61.0`, `pyee==13.0.1`, `greenlet==3.5.6` and `typing-extensions==4.16.0`. All are exact, because Playwright's own ranges would take in releases that nobody here has looked at. Change them there, and on purpose. There is no lockfile for them: `uv` checks the wheels against the index and not against hashes in this repository, so two runs can differ in a way that `bun install --frozen-lockfile` does not allow.

`make test-browser` runs the harness with `uv run --no-project --no-sources --no-config --no-managed-python --python 3.12.3 --default-index=https://pypi.org/simple`. So a `uv` configuration on your computer cannot change where packages come from, `uv` downloads no Python of its own, and its cache is `.scratch/uv-cache`. Nothing is read from or left in your home directory.
