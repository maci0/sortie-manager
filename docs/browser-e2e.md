# Chromium walkthrough

From the repository root, run with the pinned Bun, installed project dependencies, `uv`, and an existing Chromium executable.

```sh
CHROMIUM=/path/to/chromium make test-browser
```

If Playwright's matching Chromium is already cached, run `make test-browser` directly. The runner uses Playwright 1.61.0 and prints the unique `.scratch/browser-e2e-*/` directory for each run.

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
