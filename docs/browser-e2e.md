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

The runner starts the real manager on an ephemeral loopback port and gives it a temporary home, profile directory path and checkout. The fixture executable reuses the seeded demo fleet and supplies fixed lifecycle and artifact responses. It handles sortie calls locally, including launch and telemetry. Each run starts a fresh browser context and removes the temporary fixture state during cleanup.

Screenshots document the walkthrough with the potato renderer. Assertions check browser behavior and visible state. If a scenario fails, inspect `failure.png` when available and `server.log` in the printed directory.

`make test-browser` runs separately from `make verify`. The Bun suites cover server-side behavior such as launch budget enforcement, queue cancellation, artifact scoping, Paseo and Nomad.
