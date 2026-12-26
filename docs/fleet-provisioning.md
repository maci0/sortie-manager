# Fleet resources and the launch queue

## Resources comparison

**Resources** lists filtered fleet machines with CPU, GPU (shown once any machine reports one), memory, root filesystem, disk R/W, and network RX/TX. Alert styling: red at 90% disk, amber at 10% memory pressure. Column headers toggle sort order; rates use binary-prefix B/s (`0` is measured; `n/a` is missing and always sorts last).

Samples running/finished machines once, 8 at a time, timing out after `2*interval + 10 s`. Closing cancels the scan; **Refresh samples** re-runs it.

## Presets

**Save as preset** in **Launch machine** stores all form fields, copy count (default 1), and attach choice (default attach) in browser `localStorage` for this origin ([backup/restore](recovery.md#restore-presets)). Selecting a preset populates the form without launching.

## Launch queue

Multi-copy launches, detached launches (without **Attach when it starts**), and launches with a [TTL](launch-budgets.md#workload-lifetime) run via the **Queue** dialog, showing per-copy state and session ID.

The launch form stays open until accepted (retaining inputs and showing field-level errors on refusal). Closing while pending shifts status reporting to the line under the machine list.

While closed, the header **Queue** button badges pending copies and unseen failures until opened; toasts name checkout and failure reason (pre-load failures badge the button only).

**Cancel queued copies** cancels waiting copies only; already-starting copies may still provision (check fleet and release if unwanted).

Submitting an identical launch (same spec and count) while in progress joins the existing job unless copies of it were cancelled.

**On server shutdown**, `sortie` rolls back in-flight launches (up to 2 min after server exit). `SIGKILL` or setup timeout may leave an orphan machine—verify the fleet before retrying an interrupted launch.

## Limits

| Limit | Scope |
| --- | --- |
| 20 copies | Per launch |
| 4 concurrent setups | Manager-wide (queue copies + terminal launches) |
| 80 waiting copies | Manager-wide |
| 10 min wait | Auto-cancels copies still waiting |
| 65 min setup | Kills hung `sortie` (just past `sortie`'s 60 min / 15 min `shell` rollback timeout) |
| 64 retained jobs | Manager-wide (finished jobs kept up to 30 min) |

Limits apply to provisioning only (started machines continue under `sortie`). Excess requests return HTTP 429. Terminal launches require an immediate slot; queue copies wait. Queue state is in-memory and resets on restart.

## API

- `POST /api/provisioning`: `{spec, count}` → 202 `{id, joined?}`. Same `Idempotency-Key` + same payload replays the retained job; different payload → 409.
- `GET /api/provisioning`: `{jobs}` with checkout basename (`from`), per-copy states, session IDs, and errors.
- `DELETE /api/provisioning/:id`: cancels waiting copies.
- `POST /api/launch`: uses the same queue, awaits all copies, returns per-copy results.
