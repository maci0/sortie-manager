# Fleet resources and the launch queue

## Resources & presets

- **Resources:** Filtered fleet CPU, GPU (if any reports), memory, root FS, disk R/W, net RX/TX. Alerts: red >=90% disk, amber >=10% mem pressure. Sortable headers; binary-prefix B/s (`0` measured, `n/a` missing/last). Samples running/finished 8 at a time (timeout `2*interval + 10 s`); closing cancels; **Refresh samples** re-runs.
- **Presets:** **Save as preset** stores form fields, copy count (default 1), and attach choice (default attach) in origin `localStorage` ([restore](recovery.md#restore-presets)); selecting fills without launching.

## Launch queue

Multi-copy, detached (without **Attach when it starts**), and [TTL](launch-budgets.md#workload-lifetime) launches run via **Queue** (per-copy state + session ID). Launch form stays open until accepted (retaining inputs, field errors); closing shifts status below machine list. Closed header **Queue** badges pending copies + unseen failures until opened; toasts name checkout + reason (pre-load failures badge only).

**Cancel queued copies** drops waiting copies only (starting copies may still provision). Identical in-flight launches join existing job unless cancelled. On shutdown, `sortie` rolls back in-flight launches (<=2 min after exit); `SIGKILL`/setup timeout can orphan VMs—verify fleet before retry.

## Limits

Manager-wide unless noted (provisioning only; excess → HTTP 429; in-memory, resets on restart): **20** copies/launch, **4** concurrent setups (queue + terminal; terminal needs immediate slot), **80** waiting copies, **10 min** wait cap (auto-cancel), **65 min** setup kill (past `sortie`'s 60 min / 15 min `shell` rollback), **64** retained jobs (<=30 min after finish).

## API

- `POST /api/provisioning`: `{spec, count}` → 202 `{id, joined?}` (`Idempotency-Key` + same payload replays; different → 409).
- `GET /api/provisioning`: `{jobs}` (checkout basename `from`, copy states, session IDs, errors).
- `DELETE /api/provisioning/:id`: cancels waiting copies.
- `POST /api/launch`: same queue, awaits all copies, returns per-copy results.
