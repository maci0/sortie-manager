# Fleet resources and the launch queue

## Compare the load of the machines

**Resources** lists the machines of the fleet list, as it is filtered, with CPU, GPU, memory, the root filesystem, disk read and write, and network receive and send. The GPU column appears once a machine reports a GPU. A disk turns red at 90%, and memory amber when tasks wait for it 10% of the time: the bounds of the alerts. Press a column's heading to sort by it, and press it again to turn the order round. Rates are in bytes per second, with binary prefixes. Zero is a measured rate. A missing reading shows as `n/a` and is last in both orders.

The dialog reads each running or finished machine once, eight machines at a time, and waits for each up to two sampling intervals and ten seconds. Closing it stops the round. **Refresh samples** starts a new one.

## Presets

**Launch machine** opens the launch form. **Save as preset** keeps the filled form under a name, with the number of machines and whether to attach. Choosing a preset only fills the form: check it, then press **Launch**. Presets are in this browser, for this address of the page ([recovery](recovery.md#restore-presets) says how to keep a copy). A preset without a number of machines means one machine, and one without a choice about attaching means to attach.

## The queue

A launch of several machines, one without **Attach when it starts** and one with a [lifetime](launch-budgets.md#workload-lifetime) go to the queue. **Queue** opens it. It shows the state of each copy, and its session ID when there is one.

The launch form stays open until the server has answered. A refusal stands at the field it is about, and the form keeps what you typed. You can close the form while it waits: the line under the machine list then says how the launch went.

While the dialog is closed, **Queue** in the header counts the copies on their way, then those that did not start, until you open it. A notice names the checkout and the reason. Failures from before the page was opened show on the button only.

**Cancel queued copies** cancels the copies that still wait. A copy that is already being set up can still become a machine. Check it in the fleet, and release it there if you do not want it.

Sending the same launch again (same form, same number) while it is in progress joins the first one and starts nothing more. It starts new machines if copies of the first were cancelled.

**When the manager stops,** `sortie` rolls back the launches in progress. That can take up to two minutes after the manager has gone. If the manager was killed (`SIGKILL`), or a launch ran into its time limit, a machine can be left over. Look at the fleet before you send a launch again whose end you did not see.

## Limits

| Limit | Applies to |
| --- | --- |
| 20 copies | One launch |
| 4 launches being set up at a time | One manager: copies from the queue, and launches in a terminal |
| 80 waiting copies | One manager |
| 10 minutes of waiting | Copies that still wait after that are cancelled |
| 65 minutes of setting up | The manager then ends its `sortie` process. `sortie` itself gives up after an hour (15 minutes for `shell`) and removes the machine, so this limit is for a `sortie` that hangs |
| 64 launches | One manager: those in progress, and the finished ones, which stay for up to 30 minutes |

They are about setting up. A machine that has started goes on under `sortie`. If there is no room, the answer is HTTP 429. A launch in a terminal needs a free place at once; the queue can wait. The queue is in memory, and a restart of the manager empties it.

## The API

- `POST /api/provisioning` takes `{spec, count}` and answers 202 with `{id}`, and with `joined: true` if it joined the same launch in progress. The same `Idempotency-Key` with the same launch returns the same job while it is kept. With another launch it gets 409.
- `GET /api/provisioning` returns `{jobs}`, with the folder name of the checkout (`from`), the state of each copy and its session ID or error message.
- `DELETE /api/provisioning/:id` cancels the waiting copies of a job.
- `POST /api/launch` uses the same queue, waits until all copies are done, and answers with the result of each.
